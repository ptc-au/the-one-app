//! Peer-to-peer QUIC over iroh, for the Blood `core.mesh` package.

#[cfg(test)]
mod tests;
mod transport;

use crate::abi::{buffer, bytes, done, guard, handle, put, release, status, text};

/// An empty secret makes a new key. `relay_mode` is 0 for the public relays, 1 for no relay, or 2
/// for the relay at `relay_url`, which the other modes ignore.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_mesh_start(
    secret_hex_ptr: *const u8,
    secret_hex_len: usize,
    relay_mode: u8,
    relay_url_ptr: *const u8,
    relay_url_len: usize,
    alpn_ptr: *const u8,
    alpn_len: usize,
) -> u64 {
    handle(|| unsafe {
        transport::start(
            text(secret_hex_ptr, secret_hex_len)?,
            relay_mode,
            text(relay_url_ptr, relay_url_len)?,
            bytes(alpn_ptr, alpn_len)?,
        )
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_mesh_endpoint_id(ep: u64, out_buf: *mut u8, out_cap: usize) -> i32 {
    status(|| unsafe { put(&transport::endpoint_id(ep)?, out_buf, out_cap) })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_mesh_secret_hex(ep: u64, out_buf: *mut u8, out_cap: usize) -> i32 {
    status(|| unsafe { put(&transport::secret_hex(ep)?, out_buf, out_cap) })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_mesh_addr_json(ep: u64, out_buf: *mut u8, out_cap: usize) -> i32 {
    status(|| unsafe { put(&transport::addr_json(ep)?, out_buf, out_cap) })
}

#[unsafe(no_mangle)]
pub extern "C" fn one_mesh_network_change(ep: u64) -> i32 {
    done(|| transport::network_change(ep))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_mesh_connect(
    ep: u64,
    addr_json_ptr: *const u8,
    addr_json_len: usize,
    alpn_ptr: *const u8,
    alpn_len: usize,
    timeout_ms: u64,
) -> u64 {
    handle(|| unsafe {
        transport::connect(
            ep,
            text(addr_json_ptr, addr_json_len)?,
            bytes(alpn_ptr, alpn_len)?,
            timeout_ms,
        )
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn one_mesh_accept(ep: u64, timeout_ms: u64) -> u64 {
    handle(|| transport::accept(ep, timeout_ms))
}

/// The endpoint ID of the peer, which the handshake verified.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_mesh_conn_peer_id(conn: u64, out_buf: *mut u8, out_cap: usize) -> i32 {
    status(|| unsafe { put(&transport::peer_id(conn)?, out_buf, out_cap) })
}

#[unsafe(no_mangle)]
pub extern "C" fn one_mesh_open_bi(conn: u64, timeout_ms: u64) -> u64 {
    handle(|| transport::open_bi(conn, timeout_ms))
}

/// The peer's stream only appears here once it has written to it.
#[unsafe(no_mangle)]
pub extern "C" fn one_mesh_accept_bi(conn: u64, timeout_ms: u64) -> u64 {
    handle(|| transport::accept_bi(conn, timeout_ms))
}

/// Writes all of `data`, waiting while the peer's receive window is full. After a timeout the stream
/// can't be written any more.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_mesh_stream_write(
    stream: u64,
    data_ptr: *const u8,
    data_len: usize,
    timeout_ms: u64,
) -> i32 {
    done(|| {
        let data = unsafe { bytes(data_ptr, data_len) }?;
        transport::stream_write(stream, data, timeout_ms)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn one_mesh_stream_finish(stream: u64) -> i32 {
    done(|| transport::stream_finish(stream))
}

/// Returns the number of bytes read, or 0 at the end of the stream.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_mesh_stream_read(
    stream: u64,
    out_buf: *mut u8,
    out_cap: usize,
    timeout_ms: u64,
) -> i32 {
    status(|| {
        let out = unsafe { buffer(out_buf, out_cap) }?;
        let max = out.len().min(i32::MAX as usize);
        transport::stream_read(stream, &mut out[..max], timeout_ms).map(|n| n as i32)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn one_mesh_stream_close(stream: u64) {
    release(|| transport::stream_close(stream));
}

#[unsafe(no_mangle)]
pub extern "C" fn one_mesh_conn_close(conn: u64) {
    release(|| transport::conn_close(conn));
}

/// Closes the endpoint with every connection and stream on it, and waits for peers to be told.
#[unsafe(no_mangle)]
pub extern "C" fn one_mesh_stop(ep: u64) {
    release(|| transport::stop(ep));
}

/// Number of open endpoints, connections and streams, for leak checks.
#[unsafe(no_mangle)]
pub extern "C" fn one_mesh_live_handles() -> u64 {
    guard(|| Ok(transport::live_handles() as u64)).unwrap_or(0)
}
