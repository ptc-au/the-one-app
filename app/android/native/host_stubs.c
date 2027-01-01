// Host test stubs for `app.android` pure Blood unit tests running on non-Android platforms.
#include <stdint.h>

int32_t one_android_register(uint64_t java_vm) { (void)java_vm; return 0; }
uint64_t one_android_hub(void) { return 0; }
void one_android_set_hub(uint64_t h) { (void)h; }
void one_android_wake(void) {}
void one_android_log(int32_t level, const uint8_t *msg, uint64_t len) { (void)level; (void)msg; (void)len; }
void one_android_signal_cmd(void) {}
void one_android_wait_cmd(uint32_t timeout_ms) { (void)timeout_ms; }
