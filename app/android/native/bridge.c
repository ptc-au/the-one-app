// JNI bridge for app.theone.android: registers BloodView and OneBridge,
// manages owner-scoped activity/worker lifecycles, logs to logcat, and wakes BloodView.
#include <jni.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <time.h>
#include <android/log.h>

#define ONE_LOG_TAG "the-one-app"
#define ONE_EV_WAKE 1

extern int32_t blood_android_register_view(uint64_t java_vm);
extern void one_android_configure(
    const uint8_t *data_dir, uint64_t data_dir_len,
    const uint8_t *server_url, uint64_t server_url_len,
    const uint8_t *person, uint64_t person_len,
    const uint8_t *device, uint64_t device_len,
    bool demo
);
extern void one_android_worker_run(void);
extern void one_android_worker_stop(void);

static JavaVM *g_vm = NULL;
static _Atomic uint64_t g_hub = 0;
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_cmd_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cmd_cond = PTHREAD_COND_INITIALIZER;
static bool g_cmd_pending = false;
static uint64_t g_owner = 0;
static jobject g_view = NULL;
static jmethodID g_post_event = NULL;
static pthread_t g_worker_thread;
static bool g_worker_running = false;

uint64_t one_android_hub(void) {
    return atomic_load_explicit(&g_hub, memory_order_acquire);
}

void one_android_set_hub(uint64_t h) {
    atomic_store_explicit(&g_hub, h, memory_order_release);
}

void one_android_signal_cmd(void) {
    pthread_mutex_lock(&g_cmd_lock);
    g_cmd_pending = true;
    pthread_cond_signal(&g_cmd_cond);
    pthread_mutex_unlock(&g_cmd_lock);
}

void one_android_wait_cmd(uint32_t timeout_ms) {
    pthread_mutex_lock(&g_cmd_lock);
    if (!g_cmd_pending && timeout_ms > 0) {
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        uint64_t add_ns = (uint64_t)timeout_ms * 1000000ULL;
        ts.tv_sec += (time_t)(add_ns / 1000000000ULL);
        ts.tv_nsec += (long)(add_ns % 1000000000ULL);
        if (ts.tv_nsec >= 1000000000L) {
            ts.tv_sec += 1;
            ts.tv_nsec -= 1000000000L;
        }
        (void)pthread_cond_timedwait(&g_cmd_cond, &g_cmd_lock, &ts);
    }
    g_cmd_pending = false;
    pthread_mutex_unlock(&g_cmd_lock);
}

void one_android_log(int32_t level, const uint8_t *msg, uint64_t len) {
    int prio = ANDROID_LOG_INFO;
    if (level >= 2) prio = ANDROID_LOG_ERROR;
    else if (level == 1) prio = ANDROID_LOG_WARN;
    if (!msg || len == 0) return;
    int n = len > 4096 ? 4096 : (int)len;
    __android_log_print(prio, ONE_LOG_TAG, "%.*s", n, (const char *)msg);
}

typedef struct {
    jbyteArray arr;
    jbyte *ptr;
    jsize len;
} JBytes;

static JBytes jbytes_pin(JNIEnv *env, jbyteArray arr) {
    if (!arr) return (JBytes){ NULL, NULL, 0 };
    jsize len = (*env)->GetArrayLength(env, arr);
    jbyte *ptr = len > 0 ? (*env)->GetByteArrayElements(env, arr, NULL) : NULL;
    return (JBytes){ arr, ptr, len };
}

static void jbytes_unpin(JNIEnv *env, JBytes b) {
    if (b.arr && b.ptr) {
        (*env)->ReleaseByteArrayElements(env, b.arr, b.ptr, JNI_ABORT);
    }
}

static void *worker_entry(void *arg) {
    (void)arg;
    one_android_worker_run();
    return NULL;
}

// Stops and joins the currently running worker if any, and clears g_view.
// Caller must NOT hold g_lock.
static void stop_current_worker_locked_swap(JNIEnv *env, uint64_t expected_owner, bool any_owner) {
    pthread_mutex_lock(&g_lock);
    if (!any_owner && expected_owner != g_owner) {
        pthread_mutex_unlock(&g_lock);
        return;
    }
    jobject old_view = g_view;
    g_view = NULL;
    g_post_event = NULL;
    bool was_running = g_worker_running;
    pthread_t thread = g_worker_thread;
    g_worker_running = false;
    pthread_mutex_unlock(&g_lock);

    if (was_running) {
        one_android_worker_stop();
        pthread_join(thread, NULL);
    }
    if (old_view && env) {
        (*env)->DeleteGlobalRef(env, old_view);
    }
}

static jlong jni_configure(
    JNIEnv *env, jclass cls,
    jbyteArray data_dir, jbyteArray server_url,
    jbyteArray person, jbyteArray device,
    jboolean demo
) {
    (void)cls;
    // Always stop and join any previous activity's worker before replacing the hub.
    stop_current_worker_locked_swap(env, 0, true);

    pthread_mutex_lock(&g_lock);
    uint64_t owner = ++g_owner;
    pthread_mutex_unlock(&g_lock);

    JBytes d = jbytes_pin(env, data_dir);
    JBytes s = jbytes_pin(env, server_url);
    JBytes p = jbytes_pin(env, person);
    JBytes dev = jbytes_pin(env, device);
    one_android_configure(
        (const uint8_t *)d.ptr, (uint64_t)d.len,
        (const uint8_t *)s.ptr, (uint64_t)s.len,
        (const uint8_t *)p.ptr, (uint64_t)p.len,
        (const uint8_t *)dev.ptr, (uint64_t)dev.len,
        demo == JNI_TRUE
    );
    jbytes_unpin(env, dev);
    jbytes_unpin(env, p);
    jbytes_unpin(env, s);
    jbytes_unpin(env, d);
    return (jlong)owner;
}

static void jni_start_worker(JNIEnv *env, jclass cls, jlong owner_id, jobject view) {
    (void)cls;
    pthread_mutex_lock(&g_lock);
    if ((uint64_t)owner_id != g_owner) {
        pthread_mutex_unlock(&g_lock);
        return;
    }
    if (g_view) {
        (*env)->DeleteGlobalRef(env, g_view);
        g_view = NULL;
        g_post_event = NULL;
    }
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
    if (!g_worker_running) {
        if (pthread_create(&g_worker_thread, NULL, worker_entry, NULL) == 0) {
            g_worker_running = true;
        } else {
            __android_log_print(ANDROID_LOG_ERROR, ONE_LOG_TAG, "failed to spawn worker thread");
        }
    }
    pthread_mutex_unlock(&g_lock);
}

static void jni_stop_worker(JNIEnv *env, jclass cls, jlong owner_id) {
    (void)cls;
    stop_current_worker_locked_swap(env, (uint64_t)owner_id, false);
}

void one_android_wake(void) {
    pthread_mutex_lock(&g_lock);
    JavaVM *vm = g_vm;
    jobject view = g_view;
    jmethodID post_event = g_post_event;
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
        {"nativeConfigure", "([B[B[B[BZ)J", jni_configure},
        {"nativeStartWorker", "(JLorg/bloodlang/ui/BloodView;)V", jni_start_worker},
        {"nativeStopWorker", "(J)V", jni_stop_worker},
    };
    if ((*env)->RegisterNatives(env, cls, methods, sizeof(methods) / sizeof(methods[0])) != JNI_OK) {
        return JNI_ERR;
    }
    return ver;
}
