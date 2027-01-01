//! What every exported function needs: panics and errors become codes, and pointers are checked.

use std::any::Any;
use std::panic::{AssertUnwindSafe, catch_unwind};

use crate::error::{self, Code, Error, Result};

pub fn guard<T>(call: impl FnOnce() -> Result<T>) -> Result<T> {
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

pub fn handle(call: impl FnOnce() -> Result<u64>) -> u64 {
    guard(call).unwrap_or_else(|e| {
        error::set_last(e);
        0
    })
}

pub fn status(call: impl FnOnce() -> Result<i32>) -> i32 {
    guard(call).unwrap_or_else(|e| {
        let code = e.code as i32;
        error::set_last(e);
        code
    })
}

pub fn length(call: impl FnOnce() -> Result<u64>) -> i64 {
    guard(|| i64::try_from(call()?).map_err(Error::native)).unwrap_or_else(|e| {
        let code = e.code as i64;
        error::set_last(e);
        code
    })
}

pub fn done(call: impl FnOnce() -> Result<()>) -> i32 {
    status(|| call().map(|()| 0))
}

pub fn release(call: impl FnOnce()) {
    done(|| {
        call();
        Ok(())
    });
}

/// # Safety
/// `ptr` must be valid for `len` bytes, unless it is null.
pub unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> Result<&'a [u8]> {
    if len == 0 {
        return Ok(&[]);
    }
    check_range(ptr, len)?;
    Ok(unsafe { std::slice::from_raw_parts(ptr, len) })
}

/// # Safety
/// As `bytes`.
pub unsafe fn text<'a>(ptr: *const u8, len: usize) -> Result<&'a str> {
    std::str::from_utf8(unsafe { bytes(ptr, len) }?).map_err(Error::invalid)
}

/// # Safety
/// `ptr` must be valid for writing `cap` bytes, unless it is null.
pub unsafe fn buffer<'a>(ptr: *mut u8, cap: usize) -> Result<&'a mut [u8]> {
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
pub unsafe fn put(value: &str, out: *mut u8, cap: usize) -> Result<i32> {
    let out = unsafe { buffer(out, cap) }?;
    if let Some(out) = out.get_mut(..value.len()) {
        out.copy_from_slice(value.as_bytes());
    }
    i32::try_from(value.len()).map_err(Error::native)
}

/// Code of this thread's most recent failure, or 0.
#[unsafe(no_mangle)]
pub extern "C" fn one_native_last_error_code() -> i32 {
    guard(|| Ok(error::last_code())).unwrap_or(Code::Native as i32)
}

/// Message of this thread's most recent failure. Returns its length, and copies it only
/// when it fits, like every text getter here.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_native_last_error(out_buf: *mut u8, out_cap: usize) -> i32 {
    guard(|| unsafe { put(&error::last_message(), out_buf, out_cap) })
        .unwrap_or_else(|e| e.code as i32)
}
