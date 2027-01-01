//! C ABI over iroh for the Blood `core.mesh` package.
//!
//! Objects are `u64` handles and 0 is never valid. Calls that return a handle return 0 on
//! failure, calls that return `i32` return a negative `error::Code`, and `ptc_iroh_last_error`
//! has the message. Errors are per thread. A pointer must be valid for the length passed with it.

#![allow(clippy::missing_safety_doc)]

mod error;
mod handles;
mod mesh;
#[cfg(test)]
mod tests;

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

fn status(call: impl FnOnce() -> Result<i32>) -> i32 {
    guard(call).unwrap_or_else(|e| {
        let code = e.code as i32;
        error::set_last(e);
        code
    })
}

fn done(call: impl FnOnce() -> Result<()>) -> i32 {
    status(|| call().map(|()| 0))
}

fn release(call: impl FnOnce()) {
    done(|| {
        call();
        Ok(())
    });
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
    std::str::from_utf8(unsafe { bytes(ptr, len) }?).map_err(Error::protocol)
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
        return Err(Error::protocol("null pointer"));
    }
    if len > isize::MAX as usize {
        return Err(Error::protocol("length is too large"));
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
pub extern "C" fn ptc_iroh_last_error_code() -> i32 {
    guard(|| Ok(error::last_code())).unwrap_or(error::Code::Native as i32)
}

/// Message of this thread's most recent failure. Returns its length, like every text getter here.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ptc_iroh_last_error(out_buf: *mut u8, out_cap: usize) -> i32 {
    guard(|| unsafe { put(&error::last_message(), out_buf, out_cap) })
        .unwrap_or_else(|e| e.code as i32)
}

/// An empty secret makes a new key. `relay_mode` is 0 for the public relays, 1 for no relay, or 2
/// for the relay at `relay_url`, which the other modes ignore.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ptc_iroh_start(
    secret_hex_ptr: *const u8,
    secret_hex_len: usize,
    relay_mode: u8,
    relay_url_ptr: *const u8,
    relay_url_len: usize,
    alpn_ptr: *const u8,
    alpn_len: usize,
) -> u64 {
    handle(|| unsafe {
        mesh::start(
            text(secret_hex_ptr, secret_hex_len)?,
            relay_mode,
            text(relay_url_ptr, relay_url_len)?,
            bytes(alpn_ptr, alpn_len)?,
        )
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ptc_iroh_endpoint_id(ep: u64, out_buf: *mut u8, out_cap: usize) -> i32 {
    status(|| unsafe { put(&mesh::endpoint_id(ep)?, out_buf, out_cap) })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ptc_iroh_secret_hex(ep: u64, out_buf: *mut u8, out_cap: usize) -> i32 {
    status(|| unsafe { put(&mesh::secret_hex(ep)?, out_buf, out_cap) })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ptc_iroh_addr_json(ep: u64, out_buf: *mut u8, out_cap: usize) -> i32 {
    status(|| unsafe { put(&mesh::addr_json(ep)?, out_buf, out_cap) })
}

#[unsafe(no_mangle)]
pub extern "C" fn ptc_iroh_network_change(ep: u64) -> i32 {
    done(|| mesh::network_change(ep))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ptc_iroh_connect(
    ep: u64,
    addr_json_ptr: *const u8,
    addr_json_len: usize,
    alpn_ptr: *const u8,
    alpn_len: usize,
    timeout_ms: u64,
) -> u64 {
    handle(|| unsafe {
        mesh::connect(
            ep,
            text(addr_json_ptr, addr_json_len)?,
            bytes(alpn_ptr, alpn_len)?,
            timeout_ms,
        )
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn ptc_iroh_accept(ep: u64, timeout_ms: u64) -> u64 {
    handle(|| mesh::accept(ep, timeout_ms))
}

#[unsafe(no_mangle)]
pub extern "C" fn ptc_iroh_open_bi(conn: u64, timeout_ms: u64) -> u64 {
    handle(|| mesh::open_bi(conn, timeout_ms))
}

/// The peer's stream only appears here once it has written to it.
#[unsafe(no_mangle)]
pub extern "C" fn ptc_iroh_accept_bi(conn: u64, timeout_ms: u64) -> u64 {
    handle(|| mesh::accept_bi(conn, timeout_ms))
}

/// Writes all of `data`, waiting while the peer's receive window is full.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ptc_iroh_stream_write(
    stream: u64,
    data_ptr: *const u8,
    data_len: usize,
) -> i32 {
    done(|| mesh::stream_write(stream, unsafe { bytes(data_ptr, data_len) }?))
}

#[unsafe(no_mangle)]
pub extern "C" fn ptc_iroh_stream_finish(stream: u64) -> i32 {
    done(|| mesh::stream_finish(stream))
}

/// Returns the number of bytes read, or 0 at the end of the stream.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ptc_iroh_stream_read(
    stream: u64,
    out_buf: *mut u8,
    out_cap: usize,
    timeout_ms: u64,
) -> i32 {
    status(|| {
        let out = unsafe { buffer(out_buf, out_cap) }?;
        let max = out.len().min(i32::MAX as usize);
        mesh::stream_read(stream, &mut out[..max], timeout_ms).map(|n| n as i32)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn ptc_iroh_stream_close(stream: u64) {
    release(|| mesh::stream_close(stream));
}

#[unsafe(no_mangle)]
pub extern "C" fn ptc_iroh_conn_close(conn: u64) {
    release(|| mesh::conn_close(conn));
}

/// Closes the endpoint with every connection and stream on it, and waits for peers to be told.
#[unsafe(no_mangle)]
pub extern "C" fn ptc_iroh_stop(ep: u64) {
    release(|| mesh::stop(ep));
}

/// Number of open endpoints, connections and streams, for leak checks.
#[unsafe(no_mangle)]
pub extern "C" fn ptc_iroh_live_handles() -> u64 {
    guard(|| Ok(mesh::live_handles() as u64)).unwrap_or(0)
}
