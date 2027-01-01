// Host test stubs for `app.android` pure Blood unit tests running on non-Android platforms.
#include <stdbool.h>
#include <stdint.h>

int32_t one_android_register(uint64_t java_vm) { (void)java_vm; return 0; }
uint64_t one_android_active_owner(void) { return 0; }
uint64_t one_android_hub_for(uint64_t owner_id) { (void)owner_id; return 0; }
bool one_android_is_stopped(uint64_t owner_id) { (void)owner_id; return true; }
void one_android_wake(uint64_t owner_id) { (void)owner_id; }
void one_android_log(int32_t level, const uint8_t *msg, uint64_t len) { (void)level; (void)msg; (void)len; }
void one_android_signal_cmd(uint64_t owner_id) { (void)owner_id; }
void one_android_wait_cmd(uint64_t owner_id, uint32_t timeout_ms) { (void)owner_id; (void)timeout_ms; }
bool one_android_spawn_job(uint64_t owner_id, uint64_t job_id) { (void)owner_id; (void)job_id; return false; }
uint64_t one_android_read_file(const uint8_t *path, uint64_t path_len, uint8_t *out, uint64_t out_cap) {
    (void)path; (void)path_len; (void)out; (void)out_cap; return 0;
}
bool one_android_write_file_atomic(
    uint64_t owner_id,
    const uint8_t *path, uint64_t path_len,
    const uint8_t *data, uint64_t data_len
) {
    (void)owner_id; (void)path; (void)path_len; (void)data; (void)data_len; return false;
}
