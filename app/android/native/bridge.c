// JNI bridge for app.theone.android: registers BloodView and OneBridge,
// manages owner-scoped non-blocking activity/worker lifecycles (zero pthread_join on UI thread),
// spawns detached Bionic pthreads pinned to their OwnerSlot for HTTP/WS jobs,
// provides owner-fenced POSIX atomic file I/O for SQLite, logs to logcat, and wakes BloodView.
#include <errno.h>
#include <fcntl.h>
#include <jni.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <android/log.h>

#define ONE_LOG_TAG "the-one-app"
#define ONE_EV_WAKE 1
#define ONE_MAX_SLOTS 32

extern int32_t blood_android_register_view(uint64_t java_vm);
extern int32_t blood_last_trap_code(void);
extern const char *blood_last_trap_msg(void);
extern uint64_t one_android_configure(
    uint64_t owner_id,
    const uint8_t *data_dir, uint64_t data_dir_len,
    const uint8_t *server_url, uint64_t server_url_len,
    const uint8_t *person, uint64_t person_len,
    bool person_explicit,
    const uint8_t *device, uint64_t device_len,
    bool demo,
    bool is_phone
);
extern void one_android_drop_hub(uint64_t hub_id);
extern void one_android_worker_run(uint64_t owner_id);
extern void one_android_run_job(uint64_t job_id);

typedef struct OwnerSlot {
    uint64_t owner_id;
    _Atomic uint64_t hub_id;
    _Atomic bool stopped;
    int refs; // Protected exclusively by g_lock.
    pthread_mutex_t cmd_lock;
    pthread_cond_t cmd_cond;
    bool cmd_pending;
} OwnerSlot;

typedef struct JobLaunch {
    OwnerSlot *slot;
    uint64_t job_id;
} JobLaunch;

static JavaVM *g_vm = NULL;
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_file_lock = PTHREAD_MUTEX_INITIALIZER;
static uint64_t g_next_owner = 0;
static OwnerSlot *g_active = NULL;
static OwnerSlot *g_slots[ONE_MAX_SLOTS];
static jobject g_view = NULL;
static jmethodID g_post_event = NULL;

// Call right after a Blood export returns, on the same thread. An export that trapped returns 0 like one that is done.
static void log_trap(const char *what) {
    if (blood_last_trap_code() == 0) return;
    const char *msg = blood_last_trap_msg();
    __android_log_print(ANDROID_LOG_ERROR, ONE_LOG_TAG, "%s crashed: %s", what, msg ? msg : "unknown trap");
}

static OwnerSlot *slot_new(void) {
    OwnerSlot *s = calloc(1, sizeof(*s));
    if (!s) return NULL;
    pthread_condattr_t attr;
    if (pthread_condattr_init(&attr) != 0) goto fail;
    // A wall clock that is set back would stretch the waits in `one_android_wait_cmd`.
    bool ok = pthread_condattr_setclock(&attr, CLOCK_MONOTONIC) == 0 && pthread_cond_init(&s->cmd_cond, &attr) == 0;
    pthread_condattr_destroy(&attr);
    if (!ok) goto fail;
    if (pthread_mutex_init(&s->cmd_lock, NULL) != 0) {
        pthread_cond_destroy(&s->cmd_cond);
        goto fail;
    }
    atomic_init(&s->hub_id, 0);
    atomic_init(&s->stopped, false);
    s->refs = 1;
    return s;
fail:
    free(s);
    return NULL;
}

static void slot_free(OwnerSlot *s) {
    pthread_cond_destroy(&s->cmd_cond);
    pthread_mutex_destroy(&s->cmd_lock);
    free(s);
}

static OwnerSlot *slot_find_locked(uint64_t owner_id) {
    if (owner_id == 0) return NULL;
    for (int i = 0; i < ONE_MAX_SLOTS; i++) {
        if (g_slots[i] && g_slots[i]->owner_id == owner_id) return g_slots[i];
    }
    return NULL;
}

static OwnerSlot *slot_pin(uint64_t owner_id) {
    pthread_mutex_lock(&g_lock);
    OwnerSlot *s = slot_find_locked(owner_id);
    if (s && s->refs > 0) {
        s->refs += 1;
    } else {
        s = NULL;
    }
    pthread_mutex_unlock(&g_lock);
    return s;
}

static void slot_release(OwnerSlot *s) {
    if (!s) return;
    bool should_free = false;
    pthread_mutex_lock(&g_lock);
    s->refs -= 1;
    if (s->refs == 0) {
        for (int i = 0; i < ONE_MAX_SLOTS; i++) {
            if (g_slots[i] == s) {
                g_slots[i] = NULL;
                break;
            }
        }
        should_free = true;
    }
    pthread_mutex_unlock(&g_lock);

    if (should_free) {
        uint64_t hub = atomic_exchange_explicit(&s->hub_id, 0, memory_order_acq_rel);
        if (hub != 0) one_android_drop_hub(hub);
        slot_free(s);
    }
}

static void slot_signal_cmd(OwnerSlot *s) {
    if (!s) return;
    pthread_mutex_lock(&s->cmd_lock);
    s->cmd_pending = true;
    pthread_cond_broadcast(&s->cmd_cond);
    pthread_mutex_unlock(&s->cmd_lock);
}

static void slot_stop(OwnerSlot *s) {
    if (!s) return;
    atomic_store_explicit(&s->stopped, true, memory_order_release);
    slot_signal_cmd(s);
}

// --- Functions exported to Blood via `extern service Bridge` ---

uint64_t one_android_active_owner(void) {
    pthread_mutex_lock(&g_lock);
    uint64_t id = g_active ? g_active->owner_id : 0;
    pthread_mutex_unlock(&g_lock);
    return id;
}

uint64_t one_android_hub_for(uint64_t owner_id) {
    pthread_mutex_lock(&g_lock);
    OwnerSlot *s = owner_id == 0 ? g_active : slot_find_locked(owner_id);
    uint64_t hub = s ? atomic_load_explicit(&s->hub_id, memory_order_acquire) : 0;
    pthread_mutex_unlock(&g_lock);
    return hub;
}

bool one_android_is_stopped(uint64_t owner_id) {
    pthread_mutex_lock(&g_lock);
    OwnerSlot *s = slot_find_locked(owner_id);
    bool stopped = !s || atomic_load_explicit(&s->stopped, memory_order_acquire);
    pthread_mutex_unlock(&g_lock);
    return stopped;
}

void one_android_signal_cmd(uint64_t owner_id) {
    OwnerSlot *s = slot_pin(owner_id);
    if (!s) return;
    slot_signal_cmd(s);
    slot_release(s);
}

void one_android_wait_cmd(uint64_t owner_id, uint32_t timeout_ms) {
    OwnerSlot *s = slot_pin(owner_id);
    if (!s) return;
    pthread_mutex_lock(&s->cmd_lock);
    if (!s->cmd_pending && !atomic_load_explicit(&s->stopped, memory_order_acquire) && timeout_ms > 0) {
        struct timespec ts;
        clock_gettime(CLOCK_MONOTONIC, &ts);
        uint64_t add_ns = (uint64_t)timeout_ms * 1000000ULL;
        ts.tv_sec += (time_t)(add_ns / 1000000000ULL);
        ts.tv_nsec += (long)(add_ns % 1000000000ULL);
        if (ts.tv_nsec >= 1000000000L) {
            ts.tv_sec += 1;
            ts.tv_nsec -= 1000000000L;
        }
        (void)pthread_cond_timedwait(&s->cmd_cond, &s->cmd_lock, &ts);
    }
    s->cmd_pending = false;
    pthread_mutex_unlock(&s->cmd_lock);
    slot_release(s);
}

void one_android_log(int32_t level, const uint8_t *msg, uint64_t len) {
    int prio = ANDROID_LOG_INFO;
    if (level >= 2) prio = ANDROID_LOG_ERROR;
    else if (level == 1) prio = ANDROID_LOG_WARN;
    if (!msg || len == 0) return;
    int n = len > 4096 ? 4096 : (int)len;
    __android_log_print(prio, ONE_LOG_TAG, "%.*s", n, (const char *)msg);
}

void one_android_wake(uint64_t owner_id) {
    pthread_mutex_lock(&g_lock);
    JavaVM *vm = g_vm;
    jobject view = (g_active && g_active->owner_id == owner_id) ? g_view : NULL;
    jmethodID post_event = view ? g_post_event : NULL;
    if (!vm || !view || !post_event) {
        pthread_mutex_unlock(&g_lock);
        return;
    }
    JNIEnv *env = NULL;
    bool attached = false;
    jint rc = (*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6);
    if (rc == JNI_EDETACHED) {
        if ((*vm)->AttachCurrentThread(vm, &env, NULL) == JNI_OK) {
            attached = true;
        } else {
            env = NULL;
        }
    }
    if (env) {
        (void)(*env)->CallBooleanMethod(env, view, post_event, (jint)ONE_EV_WAKE, (jbyteArray)NULL);
        if ((*env)->ExceptionCheck(env)) {
            (*env)->ExceptionClear(env);
        }
    }
    if (attached) {
        (*vm)->DetachCurrentThread(vm);
    }
    pthread_mutex_unlock(&g_lock);
}

static void *job_entry(void *arg) {
    JobLaunch *launch = (JobLaunch *)arg;
    OwnerSlot *slot = launch->slot;
    uint64_t job_id = launch->job_id;
    free(launch);
    one_android_run_job(job_id);
    log_trap("job");
    slot_release(slot);
    return NULL;
}

bool one_android_spawn_job(uint64_t owner_id, uint64_t job_id) {
    OwnerSlot *slot = slot_pin(owner_id);
    if (!slot) return false;
    JobLaunch *launch = malloc(sizeof(*launch));
    if (!launch) {
        slot_release(slot);
        return false;
    }
    launch->slot = slot;
    launch->job_id = job_id;

    pthread_attr_t attr;
    if (pthread_attr_init(&attr) != 0) {
        free(launch);
        slot_release(slot);
        return false;
    }
    (void)pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_t t;
    int rc = pthread_create(&t, &attr, job_entry, launch);
    pthread_attr_destroy(&attr);
    if (rc != 0) {
        __android_log_print(ANDROID_LOG_ERROR, ONE_LOG_TAG, "failed to spawn detached job thread: %d", rc);
        free(launch);
        slot_release(slot);
        return false;
    }
    return true;
}

// --- POSIX atomic file I/O for SQLite OpenBytes / export_bytes persistence ---

static char *copy_path_cstr(const uint8_t *path, uint64_t len) {
    if (!path || len == 0 || len > 4096) return NULL;
    char *s = malloc((size_t)len + 1);
    if (!s) return NULL;
    memcpy(s, path, (size_t)len);
    s[len] = '\0';
    return s;
}

uint64_t one_android_read_file(const uint8_t *path, uint64_t path_len, uint8_t *out, uint64_t out_cap) {
    char *cpath = copy_path_cstr(path, path_len);
    if (!cpath) return 0;
    pthread_mutex_lock(&g_file_lock);
    int fd = open(cpath, O_RDONLY | O_CLOEXEC);
    free(cpath);
    if (fd < 0) {
        pthread_mutex_unlock(&g_file_lock);
        return 0;
    }
    struct stat st;
    if (fstat(fd, &st) != 0 || st.st_size <= 0) {
        close(fd);
        pthread_mutex_unlock(&g_file_lock);
        return 0;
    }
    uint64_t size = (uint64_t)st.st_size;
    if (!out || out_cap < size) {
        close(fd);
        pthread_mutex_unlock(&g_file_lock);
        return size;
    }
    uint64_t got = 0;
    while (got < size) {
        ssize_t n = read(fd, out + got, (size_t)(size - got));
        if (n < 0) {
            if (errno == EINTR) continue;
            close(fd);
            pthread_mutex_unlock(&g_file_lock);
            return 0;
        }
        if (n == 0) break;
        got += (uint64_t)n;
    }
    close(fd);
    pthread_mutex_unlock(&g_file_lock);
    return got;
}

int64_t one_android_file_size(const uint8_t *path, uint64_t path_len) {
    char *cpath = copy_path_cstr(path, path_len);
    if (!cpath) return -2;
    struct stat st;
    int64_t size = -2;
    if (stat(cpath, &st) != 0) size = errno == ENOENT ? -1 : -2;
    else if (S_ISREG(st.st_mode)) size = (int64_t)st.st_size;
    free(cpath);
    return size;
}

// False when another owner took over, as nothing was written.
bool one_android_write_file_atomic(
    uint64_t owner_id,
    const uint8_t *path, uint64_t path_len,
    const uint8_t *data, uint64_t data_len
) {
    char *cpath = copy_path_cstr(path, path_len);
    if (!cpath) return false;

    pthread_mutex_lock(&g_file_lock);
    pthread_mutex_lock(&g_lock);
    bool is_current = owner_id != 0 && owner_id == g_next_owner;
    pthread_mutex_unlock(&g_lock);
    if (!is_current) {
        pthread_mutex_unlock(&g_file_lock);
        free(cpath);
        return false;
    }

    size_t tmp_cap = (size_t)path_len + 32;
    char *tmp = malloc(tmp_cap);
    if (!tmp) {
        pthread_mutex_unlock(&g_file_lock);
        free(cpath);
        return false;
    }
    snprintf(tmp, tmp_cap, "%s.%llu.tmp", cpath, (unsigned long long)owner_id);

    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (fd < 0) {
        __android_log_print(ANDROID_LOG_WARN, ONE_LOG_TAG, "open(%s) failed: errno=%d", tmp, errno);
        free(tmp);
        free(cpath);
        pthread_mutex_unlock(&g_file_lock);
        return false;
    }
    uint64_t written = 0;
    while (written < data_len) {
        ssize_t n = write(fd, data + written, (size_t)(data_len - written));
        if (n < 0) {
            if (errno == EINTR) continue;
            __android_log_print(ANDROID_LOG_WARN, ONE_LOG_TAG, "write(%s) failed: errno=%d", tmp, errno);
            close(fd);
            unlink(tmp);
            free(tmp);
            free(cpath);
            pthread_mutex_unlock(&g_file_lock);
            return false;
        }
        written += (uint64_t)n;
    }
    if (fsync(fd) != 0) {
        __android_log_print(ANDROID_LOG_WARN, ONE_LOG_TAG, "fsync(%s) failed: errno=%d", tmp, errno);
        close(fd);
        unlink(tmp);
        free(tmp);
        free(cpath);
        pthread_mutex_unlock(&g_file_lock);
        return false;
    }
    close(fd);

    bool ok = rename(tmp, cpath) == 0;
    if (!ok) {
        __android_log_print(ANDROID_LOG_WARN, ONE_LOG_TAG, "rename(%s -> %s) failed: errno=%d", tmp, cpath, errno);
        unlink(tmp);
    }
    free(tmp);
    free(cpath);
    pthread_mutex_unlock(&g_file_lock);
    return ok;
}

// --- JNI entrypoints called from OneBridge.kt (never block UI thread!) ---

typedef struct {
    jbyteArray arr;
    jbyte *ptr;
    jsize len;
} JBytes;

// Returns false when there is no memory for it. `out` is then empty, as Blood traps on NULL with a length.
static bool jbytes_pin(JNIEnv *env, jbyteArray arr, JBytes *out) {
    *out = (JBytes){ NULL, NULL, 0 };
    if (!arr) return true;
    jsize len = (*env)->GetArrayLength(env, arr);
    if (len <= 0) return true;
    jbyte *ptr = (*env)->GetByteArrayElements(env, arr, NULL);
    if (!ptr) {
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        return false;
    }
    *out = (JBytes){ arr, ptr, len };
    return true;
}

static void jbytes_unpin(JNIEnv *env, JBytes b) {
    if (b.arr && b.ptr) {
        (*env)->ReleaseByteArrayElements(env, b.arr, b.ptr, JNI_ABORT);
    }
}

static void *worker_entry(void *arg) {
    OwnerSlot *s = (OwnerSlot *)arg;
    one_android_worker_run(s->owner_id);
    log_trap("worker");
    slot_release(s);
    return NULL;
}

// Stops the active owner without waiting for its threads, and lets go of its view. Only if it is `owner_id`, unless that is 0.
static void retire_active(JNIEnv *env, uint64_t owner_id) {
    pthread_mutex_lock(&g_lock);
    OwnerSlot *s = g_active;
    if (owner_id != 0 && (!s || s->owner_id != owner_id)) {
        pthread_mutex_unlock(&g_lock);
        return;
    }
    jobject view = g_view;
    g_active = NULL;
    g_view = NULL;
    g_post_event = NULL;
    pthread_mutex_unlock(&g_lock);
    if (s) {
        slot_stop(s);
        slot_release(s);
    }
    if (view) (*env)->DeleteGlobalRef(env, view);
}

// Makes a new owner the active one. Returns NULL without memory, or while old jobs hold every slot.
static OwnerSlot *activate_owner(void) {
    OwnerSlot *slot = slot_new();
    if (!slot) return NULL;
    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < ONE_MAX_SLOTS; i++) {
        if (g_slots[i]) continue;
        g_slots[i] = slot;
        slot->owner_id = ++g_next_owner;
        g_active = slot;
        pthread_mutex_unlock(&g_lock);
        return slot;
    }
    pthread_mutex_unlock(&g_lock);
    slot_free(slot);
    return NULL;
}

// Returns 0 when it fails. No owner is active then.
static jlong jni_configure(
    JNIEnv *env, jclass cls,
    jbyteArray data_dir, jbyteArray server_url,
    jbyteArray person, jboolean person_explicit,
    jbyteArray device,
    jboolean demo,
    jboolean is_phone
) {
    (void)cls;
    retire_active(env, 0);

    JBytes d, s, p, dev;
    bool pinned = jbytes_pin(env, data_dir, &d);
    pinned = jbytes_pin(env, server_url, &s) && pinned;
    pinned = jbytes_pin(env, person, &p) && pinned;
    pinned = jbytes_pin(env, device, &dev) && pinned;
    OwnerSlot *slot = pinned ? activate_owner() : NULL;
    uint64_t owner_id = 0;
    if (slot) {
        uint64_t hub = one_android_configure(
            slot->owner_id,
            (const uint8_t *)d.ptr, (uint64_t)d.len,
            (const uint8_t *)s.ptr, (uint64_t)s.len,
            (const uint8_t *)p.ptr, (uint64_t)p.len,
            person_explicit == JNI_TRUE,
            (const uint8_t *)dev.ptr, (uint64_t)dev.len,
            demo == JNI_TRUE,
            is_phone == JNI_TRUE
        );
        log_trap("configure");
        if (hub != 0) {
            atomic_store_explicit(&slot->hub_id, hub, memory_order_release);
            owner_id = slot->owner_id;
        } else {
            __android_log_print(ANDROID_LOG_ERROR, ONE_LOG_TAG, "can't configure: Blood returned no hub");
            retire_active(env, slot->owner_id);
        }
    } else {
        __android_log_print(ANDROID_LOG_ERROR, ONE_LOG_TAG, "can't configure: %s",
                            pinned ? "no memory, or old jobs hold every owner slot" : "no memory for its arguments");
    }
    jbytes_unpin(env, dev);
    jbytes_unpin(env, p);
    jbytes_unpin(env, s);
    jbytes_unpin(env, d);
    return (jlong)owner_id;
}

static void jni_start_worker(JNIEnv *env, jclass cls, jlong owner_id, jobject view) {
    (void)cls;
    pthread_mutex_lock(&g_lock);
    if (!g_active || g_active->owner_id != (uint64_t)owner_id) {
        pthread_mutex_unlock(&g_lock);
        return;
    }
    OwnerSlot *s = g_active;
    jobject old_view = g_view;
    g_view = NULL;
    g_post_event = NULL;
    if (view) {
        jclass view_cls = (*env)->GetObjectClass(env, view);
        if (view_cls) {
            g_post_event = (*env)->GetMethodID(env, view_cls, "postEvent", "(I[B)Z");
            (*env)->DeleteLocalRef(env, view_cls);
        }
        if ((*env)->ExceptionCheck(env)) {
            (*env)->ExceptionClear(env);
            g_post_event = NULL;
        }
        g_view = (*env)->NewGlobalRef(env, view);
    }
    s->refs += 1;
    pthread_mutex_unlock(&g_lock);

    if (old_view) {
        (*env)->DeleteGlobalRef(env, old_view);
    }

    pthread_attr_t attr;
    pthread_attr_init(&attr);
    (void)pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_t t;
    if (pthread_create(&t, &attr, worker_entry, s) != 0) {
        __android_log_print(ANDROID_LOG_ERROR, ONE_LOG_TAG, "failed to spawn worker thread");
        slot_release(s);
    }
    pthread_attr_destroy(&attr);
}

static void jni_stop_worker(JNIEnv *env, jclass cls, jlong owner_id) {
    (void)cls;
    if (owner_id != 0) retire_active(env, (uint64_t)owner_id);
}

int32_t one_android_register(uint64_t java_vm) {
    JavaVM *vm = (JavaVM *)(uintptr_t)java_vm;
    g_vm = vm;
    int32_t ver = blood_android_register_view(java_vm);
    if (ver < 0) return ver;

    JNIEnv *env = NULL;
    if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) != JNI_OK) return JNI_ERR;
    jclass cls = (*env)->FindClass(env, "app/theone/android/OneBridge");
    if (!cls) {
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        return JNI_ERR;
    }
    const JNINativeMethod methods[] = {
        {"nativeConfigure", "([B[B[BZ[BZZ)J", jni_configure},
        {"nativeStartWorker", "(JLorg/bloodlang/ui/BloodView;)V", jni_start_worker},
        {"nativeStopWorker", "(J)V", jni_stop_worker},
    };
    if ((*env)->RegisterNatives(env, cls, methods, sizeof(methods) / sizeof(methods[0])) != JNI_OK) {
        return JNI_ERR;
    }
    return ver;
}

// --- Android ClipboardManager implementation for `blood_ui_clipboard_write` ---

uint64_t blood_ui_clipboard_write(uint64_t host, const uint8_t *text, uint64_t len) {
    if (host == 0) return 0;

    pthread_mutex_lock(&g_lock);
    JavaVM *vm = g_vm;
    jobject global_view = g_view;
    if (!vm || !global_view) {
        pthread_mutex_unlock(&g_lock);
        return 0;
    }
    JNIEnv *env = NULL;
    bool attached = false;
    jint rc = (*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6);
    if (rc == JNI_EDETACHED) {
        if ((*vm)->AttachCurrentThread(vm, &env, NULL) == JNI_OK) {
            attached = true;
        } else {
            env = NULL;
        }
    }
    jobject view = env ? (*env)->NewLocalRef(env, global_view) : NULL;
    pthread_mutex_unlock(&g_lock);

    if (!env || !view) {
        if (attached && vm) (*vm)->DetachCurrentThread(vm);
        return 0;
    }

    uint64_t ok = 0;
    jclass view_cls = NULL;
    jobject ctx = NULL;
    jclass ctx_cls = NULL;
    jstring svc_name = NULL;
    jobject cm = NULL;
    jclass cm_cls = NULL;
    jclass str_cls = NULL;
    jbyteArray bytes = NULL;
    jstring charset = NULL;
    jstring jtext = NULL;
    jstring label = NULL;
    jclass clip_cls = NULL;
    jobject clip = NULL;

    // Cap payload to 4 MiB and decode exact UTF-8 via `new String(byte[], "UTF-8")` (safe for 4-byte emoji & NULs).
    uint64_t clamped = (!text || len == 0) ? 0 : (len > (4ULL * 1024ULL * 1024ULL) ? (4ULL * 1024ULL * 1024ULL) : len);

    view_cls = (*env)->GetObjectClass(env, view);
    if (!view_cls) goto cleanup;
    jmethodID get_ctx = (*env)->GetMethodID(env, view_cls, "getContext", "()Landroid/content/Context;");
    if (!get_ctx || (*env)->ExceptionCheck(env)) goto cleanup;
    ctx = (*env)->CallObjectMethod(env, view, get_ctx);
    if (!ctx || (*env)->ExceptionCheck(env)) goto cleanup;

    ctx_cls = (*env)->GetObjectClass(env, ctx);
    if (!ctx_cls) goto cleanup;
    jmethodID get_svc = (*env)->GetMethodID(env, ctx_cls, "getSystemService", "(Ljava/lang/String;)Ljava/lang/Object;");
    if (!get_svc || (*env)->ExceptionCheck(env)) goto cleanup;
    svc_name = (*env)->NewStringUTF(env, "clipboard");
    if (!svc_name || (*env)->ExceptionCheck(env)) goto cleanup;
    cm = (*env)->CallObjectMethod(env, ctx, get_svc, svc_name);
    if (!cm || (*env)->ExceptionCheck(env)) goto cleanup;

    if (clamped == 0) {
        jtext = (*env)->NewStringUTF(env, "");
    } else {
        bytes = (*env)->NewByteArray(env, (jsize)clamped);
        if (!bytes || (*env)->ExceptionCheck(env)) goto cleanup;
        (*env)->SetByteArrayRegion(env, bytes, 0, (jsize)clamped, (const jbyte *)text);
        if ((*env)->ExceptionCheck(env)) goto cleanup;
        str_cls = (*env)->FindClass(env, "java/lang/String");
        if (!str_cls || (*env)->ExceptionCheck(env)) goto cleanup;
        jmethodID str_ctor = (*env)->GetMethodID(env, str_cls, "<init>", "([BLjava/lang/String;)V");
        if (!str_ctor || (*env)->ExceptionCheck(env)) goto cleanup;
        charset = (*env)->NewStringUTF(env, "UTF-8");
        if (!charset || (*env)->ExceptionCheck(env)) goto cleanup;
        jtext = (jstring)(*env)->NewObject(env, str_cls, str_ctor, bytes, charset);
    }
    if (!jtext || (*env)->ExceptionCheck(env)) goto cleanup;

    clip_cls = (*env)->FindClass(env, "android/content/ClipData");
    if (!clip_cls || (*env)->ExceptionCheck(env)) goto cleanup;
    jmethodID new_plain = (*env)->GetStaticMethodID(
        env, clip_cls, "newPlainText",
        "(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Landroid/content/ClipData;"
    );
    if (!new_plain || (*env)->ExceptionCheck(env)) goto cleanup;
    label = (*env)->NewStringUTF(env, "text");
    if (!label || (*env)->ExceptionCheck(env)) goto cleanup;
    clip = (*env)->CallStaticObjectMethod(env, clip_cls, new_plain, label, jtext);
    if (!clip || (*env)->ExceptionCheck(env)) goto cleanup;

    cm_cls = (*env)->GetObjectClass(env, cm);
    if (!cm_cls) goto cleanup;
    jmethodID set_clip = (*env)->GetMethodID(env, cm_cls, "setPrimaryClip", "(Landroid/content/ClipData;)V");
    if (!set_clip || (*env)->ExceptionCheck(env)) goto cleanup;
    (*env)->CallVoidMethod(env, cm, set_clip, clip);
    if (!(*env)->ExceptionCheck(env)) {
        ok = 1;
    }

cleanup:
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        ok = 0;
    }
    if (clip) (*env)->DeleteLocalRef(env, clip);
    if (clip_cls) (*env)->DeleteLocalRef(env, clip_cls);
    if (label) (*env)->DeleteLocalRef(env, label);
    if (jtext) (*env)->DeleteLocalRef(env, jtext);
    if (charset) (*env)->DeleteLocalRef(env, charset);
    if (bytes) (*env)->DeleteLocalRef(env, bytes);
    if (str_cls) (*env)->DeleteLocalRef(env, str_cls);
    if (cm_cls) (*env)->DeleteLocalRef(env, cm_cls);
    if (cm) (*env)->DeleteLocalRef(env, cm);
    if (svc_name) (*env)->DeleteLocalRef(env, svc_name);
    if (ctx_cls) (*env)->DeleteLocalRef(env, ctx_cls);
    if (ctx) (*env)->DeleteLocalRef(env, ctx);
    if (view_cls) (*env)->DeleteLocalRef(env, view_cls);
    if (view) (*env)->DeleteLocalRef(env, view);
    if (attached) (*vm)->DetachCurrentThread(vm);
    return ok;
}
