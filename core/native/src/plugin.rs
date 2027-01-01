//! Runs plugins from WebAssembly, on the wasmi interpreter, and from dynamic libraries, for the Blood
//! `core.plugin_host` package.

mod dylib;
#[cfg(test)]
mod tests;
mod wasm;

use crate::abi::{buffer, bytes, guard, handle, length, release, text};

/// Compiles a module.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_wasm_engine_new(wasm_ptr: *const u8, wasm_len: usize) -> u64 {
    handle(|| wasm::engine_new(unsafe { bytes(wasm_ptr, wasm_len) }?))
}

/// Instances of the engine keep working.
#[unsafe(no_mangle)]
pub extern "C" fn one_wasm_engine_free(engine: u64) {
    release(|| wasm::engine_free(engine));
}

/// `max_memory` is in bytes. Each call gets `fuel`, which roughly counts instructions.
#[unsafe(no_mangle)]
pub extern "C" fn one_wasm_instance_new(engine: u64, max_memory: u64, fuel: u64) -> u64 {
    handle(|| wasm::instance_new(engine, max_memory, fuel))
}

/// Calls the exported `name(input, out) -> length`. Returns the length, which is more than
/// `out_cap` when the output didn't fit. After a failure the next call starts with fresh memory.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_wasm_instance_call(
    instance: u64,
    name_ptr: *const u8,
    name_len: usize,
    input_ptr: *const u8,
    input_len: usize,
    out_buf: *mut u8,
    out_cap: usize,
) -> i64 {
    length(|| {
        let name = unsafe { text(name_ptr, name_len) }?;
        let input = unsafe { bytes(input_ptr, input_len) }?;
        wasm::instance_call(instance, name, input, unsafe { buffer(out_buf, out_cap) }?)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn one_wasm_instance_free(instance: u64) {
    release(|| wasm::instance_free(instance));
}

/// Loads a library and finds its exported `entry(input, out) -> length`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_dylib_open(
    path_ptr: *const u8,
    path_len: usize,
    entry_ptr: *const u8,
    entry_len: usize,
) -> u64 {
    handle(|| unsafe { dylib::open(text(path_ptr, path_len)?, text(entry_ptr, entry_len)?) })
}

/// Returns the length, as `one_wasm_instance_call` does.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_dylib_call(
    image: u64,
    input_ptr: *const u8,
    input_len: usize,
    out_buf: *mut u8,
    out_cap: usize,
) -> i64 {
    length(|| unsafe {
        dylib::call(
            image,
            bytes(input_ptr, input_len)?,
            buffer(out_buf, out_cap)?,
        )
    })
}

/// A call still running on another thread finishes first.
#[unsafe(no_mangle)]
pub extern "C" fn one_dylib_close(image: u64) {
    release(|| dylib::close(image));
}

/// Number of open engines, instances and libraries, for leak checks.
#[unsafe(no_mangle)]
pub extern "C" fn one_wasm_live_handles() -> u64 {
    guard(|| Ok((wasm::live_handles() + dylib::live_handles()) as u64)).unwrap_or(0)
}
