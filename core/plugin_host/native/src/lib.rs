//! C ABI for the Blood `core.plugin_host` package: runs plugins from WebAssembly, on the wasmi
//! interpreter, and from dynamic libraries.
//!
//! Engines, instances and libraries are `u64` handles and 0 is never valid. Calls that return a handle return
//! 0 on failure, calls that return a length return a negative `error::Code`, and
//! `one_wasm_last_error` has the message. Errors are per thread. A pointer must be valid for the
//! length passed with it.

#![allow(clippy::missing_safety_doc)]

mod dylib;
mod error;
mod handles;
#[cfg(test)]
mod tests;
mod wasm;

use std::any::Any;
use std::panic::{AssertUnwindSafe, catch_unwind};

use error::{Error, Result};

fn guard<T>(call: impl FnOnce() -> Result<T>) -> Result<T> {
    catch_unwind(AssertUnwindSafe(call)).unwrap_or_else(|panic| Err(panic_error(panic)))
}

fn panic_error(panic: Box<dyn Any + Send>) -> Error {
    let message = match (panic.downcast_ref::<&str>(), panic.downcast_ref::<String>()) {
        (Some(text), _) => text,
        (_, Some(text)) => text.as_str(),
        _ => "unknown",
    };
    Error::native(format!("panic: {message}"))
}

fn handle(call: impl FnOnce() -> Result<u64>) -> u64 {
    guard(call).unwrap_or_else(|e| {
        error::set_last(e);
        0
    })
}

fn length(call: impl FnOnce() -> Result<u64>) -> i64 {
    guard(|| i64::try_from(call()?).map_err(Error::native)).unwrap_or_else(|e| {
        let code = e.code as i64;
        error::set_last(e);
        code
    })
}

fn release(call: impl FnOnce()) {
    if let Err(e) = guard(|| {
        call();
        Ok(())
    }) {
        error::set_last(e);
    }
}

/// # Safety
/// `ptr` must be valid for `len` bytes, unless it is null.
unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> Result<&'a [u8]> {
    if len == 0 {
        return Ok(&[]);
    }
    check_range(ptr, len)?;
    Ok(unsafe { std::slice::from_raw_parts(ptr, len) })
}

/// # Safety
/// As `bytes`.
unsafe fn text<'a>(ptr: *const u8, len: usize) -> Result<&'a str> {
    std::str::from_utf8(unsafe { bytes(ptr, len) }?).map_err(Error::invalid)
}

/// # Safety
/// `ptr` must be valid for writing `cap` bytes, unless it is null.
unsafe fn buffer<'a>(ptr: *mut u8, cap: usize) -> Result<&'a mut [u8]> {
    if cap == 0 {
        return Ok(&mut []);
    }
    check_range(ptr, cap)?;
    Ok(unsafe { std::slice::from_raw_parts_mut(ptr, cap) })
}

fn check_range(ptr: *const u8, len: usize) -> Result<()> {
    if ptr.is_null() {
        return Err(Error::invalid("null pointer"));
    }
    if len > isize::MAX as usize {
        return Err(Error::invalid("length is too large"));
    }
    Ok(())
}

/// Returns the full length of `value`, and copies it only when it fits.
///
/// # Safety
/// As `buffer`.
unsafe fn put(value: &str, out: *mut u8, cap: usize) -> Result<i32> {
    let out = unsafe { buffer(out, cap) }?;
    if let Some(out) = out.get_mut(..value.len()) {
        out.copy_from_slice(value.as_bytes());
    }
    i32::try_from(value.len()).map_err(Error::native)
}

/// Code of this thread's most recent failure, or 0.
#[unsafe(no_mangle)]
pub extern "C" fn one_wasm_last_error_code() -> i32 {
    guard(|| Ok(error::last_code())).unwrap_or(error::Code::Native as i32)
}

/// Message of this thread's most recent failure. Returns its length, and copies it only
/// when it fits.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_wasm_last_error(out_buf: *mut u8, out_cap: usize) -> i32 {
    guard(|| unsafe { put(&error::last_message(), out_buf, out_cap) })
        .unwrap_or_else(|e| e.code as i32)
}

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
