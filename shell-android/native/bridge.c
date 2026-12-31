// What Kotlin calls (`Native.kt`), on the main thread. Blood's own Android host keeps the window, the fonts and the pictures;
// only the way in is ours, as its `BloodView` has no place for what the phone asks and answers.
#define blood_ui_present_frame blood_host_present_frame
#define blood_ui_a11y_update blood_host_a11y_update
#include "../../pkg/ui/android/host/native_activity.c"
#undef blood_ui_present_frame
#undef blood_ui_a11y_update
#include "../../clients/ios/Sources/OnePQ.h"

extern bool one_android_fonts(uint64_t handle);
extern uint64_t one_android_icon(const uint8_t *symbol, uint64_t length, uint8_t *out, uint64_t cap);
extern bool one_android_show(uint64_t handle, const uint8_t *marks, uint64_t length);

static jbyteArray made(JNIEnv *env, const uint8_t *bytes, size_t length) {
    jbyteArray out = (*env)->NewByteArray(env, (jsize)length);
    if (out && length) (*env)->SetByteArrayRegion(env, out, 0, (jsize)length, (const jbyte *)bytes);
    return out;
}

typedef struct { jbyteArray from; jbyte *at; jsize length; } Bytes;
static Bytes bytes_of(JNIEnv *env, jbyteArray from) {
    if (!from) return (Bytes){0};
    return (Bytes){ from, (*env)->GetByteArrayElements(env, from, NULL), (*env)->GetArrayLength(env, from) };
}
static void done_with(JNIEnv *env, Bytes b) { if (b.from) (*env)->ReleaseByteArrayElements(env, b.from, b.at, JNI_ABORT); }

/// While an event is on, Blood presents after every step. Only the last of those is worth showing, which `one_show` does.
static bool g_in_event = false, g_drew = false;

BLOOD_ANDROID_EXPORT uint64_t blood_ui_present_frame(uint64_t host, const QuadInst *quads, uint64_t quads_len, const TriInst *tris, uint64_t tris_len,
    const IconRun *icons, uint64_t icons_len, const TextRun *runs, uint64_t runs_len, const uint8_t *text, uint64_t text_len, const StrokeInst *strokes, uint64_t strokes_len,
    const ImageInst *images, uint64_t images_len, const ClipRect *clips, uint64_t clips_len, uint64_t flags, uint64_t sidebar) {
    if (g_in_event) { g_drew = true; return 1; }
    return blood_host_present_frame(host, quads, quads_len, tris, tris_len, icons, icons_len, runs, runs_len, text, text_len, strokes, strokes_len, images, images_len, clips, clips_len, flags, sidebar);
}

/// What TalkBack can read of the last frame: how many, the nodes as Blood has them, and the bytes that their words are in.
static uint8_t *g_nodes = NULL;
static size_t g_nodes_len = 0;

BLOOD_ANDROID_EXPORT uint64_t blood_ui_a11y_update(uint64_t host, const A11yNode *nodes, uint64_t count, const uint64_t *removed, uint64_t removed_len,
    const uint8_t *text, uint64_t text_len, uint64_t focus, uint64_t focus_changed) {
    (void)host; (void)removed; (void)removed_len; (void)focus; (void)focus_changed;
    // A lone text field without a size only says what is typed, for a host that lets Blood draw its fields.
    if (count == 1 && nodes[0].role == UI_A11Y_ROLE_TEXT_FIELD && nodes[0].w == 0.0f && nodes[0].h == 0.0f) return 1;
    size_t size = 8 + count * sizeof *nodes + text_len;
    uint8_t *all = realloc(g_nodes, size);
    if (!all) return 0;
    memcpy(all, &count, 8);
    if (count) memcpy(all + 8, nodes, count * sizeof *nodes);
    if (text_len) memcpy(all + 8 + count * sizeof *nodes, text, text_len);
    g_nodes = all;
    g_nodes_len = size;
    return 1;
}

static jbyteArray one_nodes(JNIEnv *env, jclass cls) { (void)cls; return g_nodes ? made(env, g_nodes, g_nodes_len) : NULL; }

/// Lets Blood find the window of `s` for the length of one call.
typedef struct { BloodAndroidHost *s; uint32_t slot; } Loan;
static Loan lend(jlong token) {
    BloodAndroidHost *s = blood_android_host_from_token((uint64_t)token);
    uint32_t slot;
    if (!s || !blood_android_borrow_insert(s->handle, s, pthread_self(), &slot)) return (Loan){0};
    blood_android_pin(s);
    s->event_in_flight = true;
    return (Loan){ s, slot };
}
static void give_back(Loan l) {
    if (!l.s) return;
    l.s->event_in_flight = false;
    blood_android_borrow_remove(l.slot, l.s->handle, l.s);
    view_check_trap();
    (void)blood_android_unpin(l.s);
}

static jboolean one_fonts(JNIEnv *env, jclass cls, jlong token) {
    (void)env; (void)cls;
    Loan l = lend(token);
    bool good = l.s && one_android_fonts(l.s->handle);
    give_back(l);
    return good;
}

/// Answers with the `REQ_` bits, and in the bit after those whether anything was drawn.
static jlong one_event(JNIEnv *env, jclass cls, jlong token, jint kind, jint mods, jint a, jint b, jlong now, jboolean still, jbyteArray text) {
    (void)cls;
    Loan l = lend(token);
    if (!l.s) return 0;
    Bytes said = bytes_of(env, text);
    g_in_event = true;
    g_drew = false;
    uint32_t wants = blood_android_event(l.s->handle, kind, mods, a, b, (uint64_t)now, still, (const uint8_t *)said.at, (size_t)said.length);
    g_in_event = false;
    done_with(env, said);
    give_back(l);
    return (jlong)wants | (g_drew ? 1ll << 32 : 0);
}

/// Presents the last frame. False when there is no surface, or it must be shown again.
static jboolean one_show(JNIEnv *env, jclass cls, jlong token, jbyteArray marks) {
    (void)cls;
    Loan l = lend(token);
    if (!l.s) return JNI_FALSE;
    Bytes names = bytes_of(env, marks);
    l.s->retry = false;
    l.s->view_presented = false;
    bool good = l.s->has_renderer && one_android_show(l.s->handle, (const uint8_t *)names.at, (uint64_t)names.length) && l.s->view_presented && !l.s->retry;
    done_with(env, names);
    give_back(l);
    return good;
}

/// Puts a picture of `w` by `h` pixels on the graphics card, in the place of `id` unless that is 0, and answers with its number.
static jint one_image(JNIEnv *env, jclass cls, jlong token, jint id, jobject pixels, jint w, jint h) {
    (void)cls;
    BloodAndroidHost *s = blood_android_host_from_token((uint64_t)token);
    if (!s) return 0;
    return (jint)android_image_put(&s->images, (uint64_t)id, (*env)->GetDirectBufferAddress(env, pixels), (uint64_t)(*env)->GetDirectBufferCapacity(env, pixels), (uint64_t)w, (uint64_t)h);
}
static void one_unload(JNIEnv *env, jclass cls, jlong token, jint id) {
    (void)env; (void)cls;
    BloodAndroidHost *s = blood_android_host_from_token((uint64_t)token);
    if (s) (void)android_image_release(&s->images, (uint64_t)id);
}

// --- What the phone answers ---

static uint64_t handle_of(jlong token) {
    BloodAndroidHost *s = blood_android_host_from_token((uint64_t)token);
    return s ? s->handle : 0;
}

extern bool blood_ios_set_world(uint64_t, const uint8_t *, uint64_t);
extern uint64_t blood_ios_take_action(uint64_t, uint8_t *, uint64_t), blood_ios_take_url(uint64_t, uint8_t *, uint64_t);
extern uint64_t blood_ios_field(uint64_t, uint8_t *, uint64_t), blood_ios_draft(uint64_t, uint8_t *, uint64_t);
extern uint64_t blood_ios_reads(uint64_t, uint8_t *, uint64_t), blood_ios_thumb(uint64_t, uint8_t *, uint64_t);
extern bool blood_ios_busy(uint64_t), blood_ios_deep(uint64_t), blood_ios_slides(uint64_t), blood_ios_lowers(uint64_t), blood_ios_edits(uint64_t);
extern bool blood_ios_holds(uint64_t, int32_t, int32_t), blood_ios_coasts(uint64_t, int32_t, int32_t);
extern uint32_t blood_ios_turn(uint64_t), blood_ios_sheets(uint64_t);
extern bool blood_ios_safe(const uint8_t *, uint64_t);
extern uint64_t blood_ios_alerts(const uint8_t *, uint64_t, const uint8_t *, uint64_t, uint8_t *, uint64_t);

/// The same order as `Native.Words` and `Native.Asks`.
static uint64_t (*const kWords[])(uint64_t, uint8_t *, uint64_t) = { blood_ios_take_action, blood_ios_take_url, blood_ios_field, blood_ios_draft, blood_ios_reads, blood_ios_thumb, blood_android_snapshot };
static bool (*const kAsks[])(uint64_t) = { blood_ios_busy, blood_ios_deep, blood_ios_slides, blood_ios_lowers, blood_ios_edits };

static jboolean one_tell(JNIEnv *env, jclass cls, jlong token, jbyteArray json) {
    (void)cls;
    Bytes b = bytes_of(env, json);
    bool taken = blood_ios_set_world(handle_of(token), (const uint8_t *)b.at, (uint64_t)b.length);
    done_with(env, b);
    view_check_trap();
    return taken;
}

static jbyteArray one_words(JNIEnv *env, jclass cls, jlong token, jint which) {
    (void)cls;
    uint64_t handle = handle_of(token);
    uint8_t small[4096], *at = small;
    uint64_t n = kWords[which](handle, at, sizeof small);
    if (n > sizeof small) {
        uint64_t room = n;
        at = malloc(room);
        n = at ? kWords[which](handle, at, room) : 0;
        if (n > room) n = 0;
    }
    view_check_trap();
    jbyteArray out = n ? made(env, at, n) : NULL;
    if (at != small) free(at);
    return out;
}

static jboolean one_ask(JNIEnv *env, jclass cls, jlong token, jint which) {
    (void)env; (void)cls;
    bool yes = kAsks[which](handle_of(token));
    view_check_trap();
    return yes;
}
static jboolean one_holds(JNIEnv *env, jclass cls, jlong token, jint x, jint y) { (void)env; (void)cls; return blood_ios_holds(handle_of(token), x, y); }
static jboolean one_coasts(JNIEnv *env, jclass cls, jlong token, jint x, jint y) { (void)env; (void)cls; return blood_ios_coasts(handle_of(token), x, y); }
static jint one_turn(JNIEnv *env, jclass cls, jlong token) { (void)env; (void)cls; return (jint)blood_ios_turn(handle_of(token)); }
static jint one_sheets(JNIEnv *env, jclass cls, jlong token) { (void)env; (void)cls; return (jint)blood_ios_sheets(handle_of(token)); }

// --- Also from other threads ---

static jboolean one_safe(JNIEnv *env, jclass cls, jbyteArray server) {
    (void)cls;
    Bytes b = bytes_of(env, server);
    bool safe = blood_ios_safe((const uint8_t *)b.at, (uint64_t)b.length);
    done_with(env, b);
    return safe;
}

static jbyteArray one_icon(JNIEnv *env, jclass cls, jbyteArray symbol) {
    (void)cls;
    Bytes b = bytes_of(env, symbol);
    uint8_t word[128];
    uint64_t n = one_android_icon((const uint8_t *)b.at, (uint64_t)b.length, word, sizeof word);
    done_with(env, b);
    return n <= sizeof word ? made(env, word, n) : NULL;
}

static jbyteArray one_alerts(JNIEnv *env, jclass cls, jbyteArray was, jbyteArray channels) {
    (void)cls;
    Bytes a = bytes_of(env, was), b = bytes_of(env, channels);
    uint64_t n = blood_ios_alerts((const uint8_t *)a.at, (uint64_t)a.length, (const uint8_t *)b.at, (uint64_t)b.length, NULL, 0);
    uint8_t *out = n ? malloc(n) : NULL;
    if (out) n = blood_ios_alerts((const uint8_t *)a.at, (uint64_t)a.length, (const uint8_t *)b.at, (uint64_t)b.length, out, n);
    done_with(env, a);
    done_with(env, b);
    view_check_trap();
    jbyteArray made_of = out ? made(env, out, n) : NULL;
    free(out);
    return made_of;
}

/// New keys of this phone: both to sign with, public and secret, and then both to seal with. Null when it has no random numbers.
static jbyteArray one_keys(JNIEnv *env, jclass cls) {
    (void)cls;
    uint8_t keys[ONE_PQ_SIGN_PUBLIC_LEN + ONE_PQ_SIGN_SECRET_LEN + ONE_PQ_BOX_PUBLIC_LEN + ONE_PQ_BOX_SECRET_LEN], *box = keys + ONE_PQ_SIGN_PUBLIC_LEN + ONE_PQ_SIGN_SECRET_LEN;
    jbyteArray out = NULL;
    if (one_pq_hybrid_keypair(keys, keys + ONE_PQ_SIGN_PUBLIC_LEN) == ONE_PQ_OK && one_pq_xwing_keypair(box, box + ONE_PQ_BOX_PUBLIC_LEN) == ONE_PQ_OK) out = made(env, keys, sizeof keys);
    // A plain memset could be left out, as nothing reads them any more.
    for (volatile uint8_t *at = keys; at < keys + sizeof keys; at++) *at = 0;
    return out;
}

static jbyteArray one_sign(JNIEnv *env, jclass cls, jbyteArray secret, jbyteArray message) {
    (void)cls;
    uint8_t signature[ONE_PQ_SIGNATURE_LEN];
    Bytes key = bytes_of(env, secret), m = bytes_of(env, message);
    bool good = key.length == ONE_PQ_SIGN_SECRET_LEN && one_pq_hybrid_sign((const uint8_t *)key.at, (const uint8_t *)m.at, (size_t)m.length, signature) == ONE_PQ_OK;
    done_with(env, key);
    done_with(env, m);
    return good ? made(env, signature, sizeof signature) : NULL;
}

static jbyteArray one_hash(JNIEnv *env, jclass cls, jbyteArray data) {
    (void)cls;
    uint8_t hash[ONE_PQ_HASH_LEN];
    Bytes b = bytes_of(env, data);
    one_pq_blake2b256((const uint8_t *)b.at, (size_t)b.length, hash);
    done_with(env, b);
    return made(env, hash, sizeof hash);
}

int32_t one_android_register(uint64_t java_vm) {
    JavaVM *vm = (JavaVM *)(uintptr_t)java_vm;
    JNIEnv *env = NULL;
    if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) != JNI_OK) return JNI_ERR;
    jclass cls = (*env)->FindClass(env, "dev/drevan/one/v2/Native");
    if (!cls) return JNI_ERR;
    const JNINativeMethod methods[] = {
        {"open", "(Landroid/content/Context;[BZZ)J", view_open},
        {"close", "(J)V", view_close},
        {"window", "(JLandroid/view/Surface;IIF)Z", view_window},
        {"fonts", "(J)Z", one_fonts},
        {"event", "(JIIIIJZ[B)J", one_event},
        {"show", "(J[B)Z", one_show},
        {"image", "(JILjava/nio/ByteBuffer;II)I", one_image},
        {"unload", "(JI)V", one_unload},
        {"tell", "(J[B)Z", one_tell},
        {"words", "(JI)[B", one_words},
        {"ask", "(JI)Z", one_ask},
        {"holds", "(JII)Z", one_holds},
        {"coasts", "(JII)Z", one_coasts},
        {"turn", "(J)I", one_turn},
        {"sheets", "(J)I", one_sheets},
        {"nodes", "()[B", one_nodes},
        {"icon", "([B)[B", one_icon},
        {"safe", "([B)Z", one_safe},
        {"alerts", "([B[B)[B", one_alerts},
        {"keys", "()[B", one_keys},
        {"sign", "([B[B)[B", one_sign},
        {"hash", "([B)[B", one_hash},
    };
    if ((*env)->RegisterNatives(env, cls, methods, sizeof methods / sizeof *methods) != JNI_OK) return JNI_ERR;
    blood_android_vulkan_set_jvm(vm);
    return JNI_VERSION_1_6;
}
