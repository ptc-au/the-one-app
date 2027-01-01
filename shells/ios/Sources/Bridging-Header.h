#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

uint64_t blood_ios_open(const uint8_t *saved_ptr, size_t saved_len);
bool blood_ios_close(uint64_t handle);
uint32_t blood_ios_event(
    uint64_t handle,
    uint32_t kind,
    uint32_t mods,
    int32_t a,
    int32_t b,
    uint64_t now_ns,
    bool reduce_motion,
    const uint8_t *text_ptr,
    size_t text_len
);
size_t blood_ios_snapshot(uint64_t handle, uint8_t *out_ptr, size_t out_len);

#ifdef __cplusplus
}
#endif
