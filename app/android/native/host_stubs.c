// Host test stubs for `app.android` pure Blood unit tests running on non-Android platforms.
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

int32_t one_android_register(uint64_t java_vm) { (void)java_vm; return 0; }
uint64_t one_android_active_owner(void) { return 0; }
uint64_t one_android_hub_for(uint64_t owner_id) { (void)owner_id; return 0; }
bool one_android_is_stopped(uint64_t owner_id) { (void)owner_id; return true; }
void one_android_wake(uint64_t owner_id) { (void)owner_id; }
void one_android_log(int32_t level, const uint8_t *msg, uint64_t len) { (void)level; (void)msg; (void)len; }
void one_android_signal_cmd(uint64_t owner_id) { (void)owner_id; }
void one_android_wait_cmd(uint64_t owner_id, uint32_t timeout_ms) { (void)owner_id; (void)timeout_ms; }
bool one_android_spawn_job(uint64_t owner_id, uint64_t job_id) { (void)owner_id; (void)job_id; return false; }
static char *copy_path_cstr(const uint8_t *path, uint64_t path_len) {
    if (!path || path_len == 0 || path_len > 4096) return NULL;
    char *cpath = malloc((size_t)path_len + 1);
    if (!cpath) return NULL;
    memcpy(cpath, path, (size_t)path_len);
    cpath[path_len] = '\0';
    return cpath;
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
uint64_t one_android_read_file(const uint8_t *path, uint64_t path_len, uint8_t *out, uint64_t out_cap) {
    char *cpath = copy_path_cstr(path, path_len);
    if (!cpath) return 0;
    FILE *fp = fopen(cpath, "rb");
    free(cpath);
    if (!fp) return 0;
    if (fseek(fp, 0, SEEK_END) != 0) { fclose(fp); return 0; }
    long sz = ftell(fp);
    if (sz <= 0) { fclose(fp); return 0; }
    uint64_t size = (uint64_t)sz;
    if (!out || out_cap < size) { fclose(fp); return size; }
    rewind(fp);
    size_t got = fread(out, 1, (size_t)size, fp);
    fclose(fp);
    return (uint64_t)got;
}
bool one_android_write_file_atomic(
    uint64_t owner_id,
    const uint8_t *path, uint64_t path_len,
    const uint8_t *data, uint64_t data_len
) {
    (void)owner_id;
    char *cpath = copy_path_cstr(path, path_len);
    if (!cpath) return false;
    FILE *fp = fopen(cpath, "wb");
    free(cpath);
    if (!fp) return false;
    bool ok = fwrite(data, 1, (size_t)data_len, fp) == (size_t)data_len;
    return fclose(fp) == 0 && ok;
}
