use std::thread;
use std::time::Duration;

use iroh::{EndpointAddr, TransportAddr};

use super::*;
use crate::abi::{one_native_last_error, one_native_last_error_code};
use crate::error::Code;

const ALPN: &[u8] = b"one-test/1";
const WAIT_MS: u64 = 10_000;

fn start(secret: &str, relay_mode: u8, relay: &str) -> u64 {
    unsafe {
        one_mesh_start(
            secret.as_ptr(),
            secret.len(),
            relay_mode,
            relay.as_ptr(),
            relay.len(),
            ALPN.as_ptr(),
            ALPN.len(),
        )
    }
}

fn start_direct() -> u64 {
    start("", 1, "")
}

fn connect(ep: u64, addr: &str, alpn: &[u8], timeout_ms: u64) -> u64 {
    unsafe {
        one_mesh_connect(
            ep,
            addr.as_ptr(),
            addr.len(),
            alpn.as_ptr(),
            alpn.len(),
            timeout_ms,
        )
    }
}

fn write(stream: u64, data: &[u8]) -> i32 {
    write_within(stream, data, WAIT_MS)
}

fn write_within(stream: u64, data: &[u8], timeout_ms: u64) -> i32 {
    unsafe { one_mesh_stream_write(stream, data.as_ptr(), data.len(), timeout_ms) }
}

fn read(stream: u64, out: &mut [u8], timeout_ms: u64) -> i32 {
    unsafe { one_mesh_stream_read(stream, out.as_mut_ptr(), out.len(), timeout_ms) }
}

fn read_to_end(stream: u64) -> Vec<u8> {
    let (mut all, mut chunk) = (Vec::new(), [0; 4096]);
    loop {
        match read(stream, &mut chunk, WAIT_MS) {
            0 => return all,
            n if n > 0 => all.extend_from_slice(&chunk[..n as usize]),
            _ => panic!("read: {}", last_error()),
        }
    }
}

fn get_text(get: impl Fn(*mut u8, usize) -> i32) -> String {
    let mut out = vec![0; 4096];
    let len = get(out.as_mut_ptr(), out.len());
    assert!(len >= 0, "{}", last_error());
    out.truncate(len as usize);
    String::from_utf8(out).unwrap()
}

fn last_error() -> String {
    get_text(|ptr, cap| unsafe { one_native_last_error(ptr, cap) })
}

fn addr(ep: u64) -> String {
    get_text(|ptr, cap| unsafe { one_mesh_addr_json(ep, ptr, cap) })
}

/// Two endpoints and both ends of one connection between them.
struct Pair {
    a: u64,
    b: u64,
    a_conn: u64,
    b_conn: u64,
}

impl Pair {
    fn new() -> Self {
        let (a, b) = (start_direct(), start_direct());
        let a_conn = connect(a, &addr(b), ALPN, WAIT_MS);
        assert_ne!(a_conn, 0, "{}", last_error());
        let b_conn = one_mesh_accept(b, WAIT_MS);
        assert_ne!(b_conn, 0, "{}", last_error());
        Self {
            a,
            b,
            a_conn,
            b_conn,
        }
    }

    fn streams(&self) -> (u64, u64) {
        let a = one_mesh_open_bi(self.a_conn, WAIT_MS);
        assert_eq!(write(a, b"!"), 0);
        let b = one_mesh_accept_bi(self.b_conn, WAIT_MS);
        assert_ne!(b, 0, "{}", last_error());
        assert_eq!(read(b, &mut [0], WAIT_MS), 1);
        (a, b)
    }
}

impl Drop for Pair {
    fn drop(&mut self) {
        one_mesh_stop(self.a);
        one_mesh_stop(self.b);
    }
}

#[test]
fn a_secret_key_keeps_its_endpoint_id_across_restarts() {
    let first = start_direct();
    let id = get_text(|ptr, cap| unsafe { one_mesh_endpoint_id(first, ptr, cap) });
    let secret = get_text(|ptr, cap| unsafe { one_mesh_secret_hex(first, ptr, cap) });
    assert_eq!(secret.len(), 64);
    one_mesh_stop(first);

    let second = start(&secret, 1, "");
    assert_ne!(second, first);
    assert_eq!(
        get_text(|ptr, cap| unsafe { one_mesh_endpoint_id(second, ptr, cap) }),
        id
    );
    one_mesh_stop(second);
}

#[test]
fn both_directions_carry_more_than_one_receive_window() {
    let pair = Pair::new();
    let (a, b) = pair.streams();
    let sent: Vec<u8> = (0..4_000_000u32).map(|i| (i % 251) as u8).collect();
    thread::scope(|scope| {
        let echo = scope.spawn(|| {
            let data = read_to_end(b);
            assert_eq!(write(b, &data), 0);
            assert_eq!(one_mesh_stream_finish(b), 0);
        });
        assert_eq!(write(a, &sent), 0);
        assert_eq!(one_mesh_stream_finish(a), 0);
        assert!(read_to_end(a) == sent);
        echo.join().unwrap();
    });
}

#[test]
fn traffic_continues_after_a_network_change() {
    let pair = Pair::new();
    let (a, b) = pair.streams();
    assert_eq!(one_mesh_network_change(pair.a), 0);
    assert_eq!(write(a, b"after"), 0);
    assert_eq!(read(b, &mut [0; 8], WAIT_MS), 5);
}

/// A relay server on localhost, running until dropped.
struct Relay {
    url: String,
    _server: iroh_relay::server::Server,
    _runtime: tokio::runtime::Runtime,
}

impl Relay {
    fn new() -> Self {
        use iroh_relay::server::{RelayConfig, Server, ServerConfig};
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let mut config = ServerConfig::default();
        config.relay = Some(RelayConfig::new(([127, 0, 0, 1], 0)));
        let server = runtime.block_on(Server::spawn(config)).unwrap();
        let url = format!("http://{}", server.http_addr().unwrap());
        Self {
            url,
            _server: server,
            _runtime: runtime,
        }
    }
}

/// The endpoint's address without its direct IPs, once it has reached its relay.
fn relay_addr(ep: u64) -> EndpointAddr {
    for _ in 0..200 {
        let mut full: EndpointAddr = serde_json::from_str(&addr(ep)).unwrap();
        full.addrs.retain(TransportAddr::is_relay);
        if !full.addrs.is_empty() {
            return full;
        }
        thread::sleep(Duration::from_millis(50));
    }
    panic!("never reached the relay");
}

fn to_json(addr: &EndpointAddr) -> String {
    serde_json::to_string(addr).unwrap()
}

#[test]
fn endpoints_on_different_relays_work_side_by_side() {
    let relays = [Relay::new(), Relay::new()];
    let pairs = relays
        .each_ref()
        .map(|relay| (start("", 2, &relay.url), start("", 2, &relay.url)));
    let addrs = pairs.map(|(_, b)| relay_addr(b));
    for (addr, relay) in addrs.iter().zip(&relays) {
        let urls: Vec<String> = addr.relay_urls().map(|u| u.to_string()).collect();
        assert_eq!(urls, [format!("{}/", relay.url)]);
    }

    // The second pair's endpoint isn't known to the first pair's relay.
    let wrong_relay = EndpointAddr::from_parts(addrs[1].id, addrs[0].addrs.clone());
    assert_eq!(connect(pairs[0].0, &to_json(&wrong_relay), ALPN, 1_000), 0);

    thread::scope(|scope| {
        for (i, ((a, b), addr)) in pairs.into_iter().zip(&addrs).enumerate() {
            scope.spawn(move || {
                let a_conn = connect(a, &to_json(addr), ALPN, WAIT_MS);
                assert_ne!(a_conn, 0, "{}", last_error());
                let b_conn = one_mesh_accept(b, WAIT_MS);
                let sent = vec![i as u8 + 1; 100_000];
                let a_stream = one_mesh_open_bi(a_conn, WAIT_MS);
                assert_eq!(write(a_stream, &sent), 0);
                assert_eq!(one_mesh_stream_finish(a_stream), 0);
                let b_stream = one_mesh_accept_bi(b_conn, WAIT_MS);
                assert!(read_to_end(b_stream) == sent);
                assert_eq!(write(b_stream, &sent), 0);
                assert_eq!(one_mesh_stream_finish(b_stream), 0);
                assert!(read_to_end(a_stream) == sent);
            });
        }
    });
    for (a, b) in pairs {
        one_mesh_stop(a);
        one_mesh_stop(b);
    }
}

#[test]
fn streams_on_one_connection_run_in_parallel() {
    let pair = Pair::new();
    thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                let stream = one_mesh_accept_bi(pair.b_conn, WAIT_MS);
                let data = read_to_end(stream);
                assert_eq!(write(stream, &data), 0);
                assert_eq!(one_mesh_stream_finish(stream), 0);
            });
        }
        for i in 0..8 {
            let conn = pair.a_conn;
            scope.spawn(move || {
                let stream = one_mesh_open_bi(conn, WAIT_MS);
                let sent = vec![i; 200_000];
                assert_eq!(write(stream, &sent), 0);
                assert_eq!(one_mesh_stream_finish(stream), 0);
                assert!(read_to_end(stream) == sent);
            });
        }
    });
}

#[test]
fn opening_past_the_stream_limit_times_out() {
    let pair = Pair::new();
    let opened = (0..1000)
        .take_while(|_| one_mesh_open_bi(pair.a_conn, 50) != 0)
        .count();
    assert!((1..1000).contains(&opened));
    assert_eq!(one_native_last_error_code(), Code::Timeout as i32);
}

#[test]
fn peers_past_the_accept_backlog_wait_and_stop_lets_them_go() {
    let (a, b) = (start_direct(), start_direct());
    let b_addr = addr(b);
    let first = connect(a, &b_addr, ALPN, WAIT_MS);
    // 64 connections fit in the queue and 64 more may wait for room in it.
    for _ in 1..128 {
        assert_ne!(connect(a, &b_addr, ALPN, WAIT_MS), 0, "{}", last_error());
    }
    assert_eq!(connect(a, &b_addr, ALPN, 200), 0);
    assert_eq!(one_native_last_error_code(), Code::Timeout as i32);
    assert_ne!(one_mesh_accept(b, WAIT_MS), 0);
    assert_ne!(connect(a, &b_addr, ALPN, WAIT_MS), 0, "{}", last_error());

    one_mesh_stop(b);
    assert_eq!(one_mesh_accept_bi(first, WAIT_MS), 0);
    assert_eq!(one_native_last_error_code(), Code::Closed as i32);
    one_mesh_stop(a);
}

#[test]
fn stopping_an_endpoint_wakes_its_accept() {
    let ep = start_direct();
    thread::scope(|scope| {
        let accept = scope.spawn(|| (one_mesh_accept(ep, WAIT_MS), one_native_last_error_code()));
        thread::sleep(Duration::from_millis(50));
        one_mesh_stop(ep);
        assert_eq!(accept.join().unwrap(), (0, Code::Closed as i32));
    });
}

#[test]
fn null_and_oversized_buffers_are_refused() {
    let pair = Pair::new();
    let (a, _) = pair.streams();
    let invalid = Code::Invalid as i32;
    let (null, null_mut) = (std::ptr::null(), std::ptr::null_mut());
    let mut byte = 0u8;
    unsafe {
        assert_eq!(one_mesh_stream_write(a, null, 1, WAIT_MS), invalid);
        assert_eq!(
            one_mesh_stream_write(a, &byte, usize::MAX, WAIT_MS),
            invalid
        );
        assert_eq!(one_mesh_stream_write(a, null, 0, WAIT_MS), 0);
        assert_eq!(one_mesh_stream_read(a, null_mut, 1, 0), invalid);
        assert_eq!(one_mesh_stream_read(a, &mut byte, usize::MAX, 0), invalid);
        assert_eq!(one_mesh_endpoint_id(pair.a, null_mut, 64), invalid);
        assert_eq!(one_mesh_endpoint_id(pair.a, null_mut, 0), 64);
        assert_eq!(one_mesh_start(null, 64, 1, null, 0, null, 0), 0);
        assert_eq!(one_native_last_error_code(), invalid);
    }
}

#[test]
fn a_timed_out_wait_loses_nothing() {
    let pair = Pair::new();
    assert_eq!(one_mesh_accept(pair.b, 20), 0);
    assert_eq!(one_native_last_error_code(), Code::Timeout as i32);
    assert_eq!(one_mesh_accept_bi(pair.b_conn, 20), 0);
    assert_eq!(one_native_last_error_code(), Code::Timeout as i32);

    let (a, b) = pair.streams();
    let mut out = [0; 8];
    assert_eq!(read(b, &mut out, 20), Code::Timeout as i32);
    assert_eq!(write(a, b"late"), 0);
    assert_eq!(read(b, &mut out, WAIT_MS), 4);
    assert_eq!(&out[..4], b"late");
}

#[test]
fn writing_to_a_peer_that_does_not_read_times_out() {
    let pair = Pair::new();
    let (a, b) = pair.streams();
    let more_than_a_window = vec![1; 32_000_000];
    let timeout = Code::Timeout as i32;
    assert_eq!(write_within(a, &more_than_a_window, 200), timeout);
    // Nobody can tell how much arrived, so neither side takes the stream for a whole one.
    assert_eq!(write(a, b"x"), Code::Closed as i32);
    let mut status = 1;
    while status > 0 {
        status = read(b, &mut [0; 65_536], WAIT_MS);
    }
    assert_eq!(status, Code::Closed as i32);

    // The connection goes on.
    let (a, b) = pair.streams();
    assert_eq!(write(a, b"next"), 0);
    assert_eq!(read(b, &mut [0; 8], WAIT_MS), 4);
}

#[test]
fn a_connection_says_which_endpoint_is_on_the_other_side() {
    let pair = Pair::new();
    let id = |ep| get_text(|ptr, cap| unsafe { one_mesh_endpoint_id(ep, ptr, cap) });
    let peer = |conn| get_text(|ptr, cap| unsafe { one_mesh_conn_peer_id(conn, ptr, cap) });
    assert_eq!(peer(pair.b_conn), id(pair.a));
    assert_eq!(peer(pair.a_conn), id(pair.b));
    one_mesh_conn_close(pair.a_conn);
    let gone = unsafe { one_mesh_conn_peer_id(pair.a_conn, std::ptr::null_mut(), 0) };
    assert_eq!(gone, Code::NotFound as i32);
}

#[test]
fn closing_a_stream_wakes_its_reader() {
    let pair = Pair::new();
    let (_, b) = pair.streams();
    thread::scope(|scope| {
        let reader = scope.spawn(|| read(b, &mut [0; 8], WAIT_MS));
        thread::sleep(Duration::from_millis(50));
        one_mesh_stream_close(b);
        assert_eq!(reader.join().unwrap(), Code::Closed as i32);
    });
}

#[test]
fn closing_a_stream_ends_it_cleanly_only_when_it_was_finished() {
    let pair = Pair::new();
    let (a, b) = pair.streams();
    assert_eq!(write(a, b"part"), 0);
    one_mesh_stream_close(a);
    let mut out = [0; 8];
    let mut status = read(b, &mut out, WAIT_MS);
    if status > 0 {
        status = read(b, &mut out, WAIT_MS);
    }
    assert_eq!(status, Code::Closed as i32);

    let (a, b) = pair.streams();
    assert_eq!(write(a, b"whole"), 0);
    assert_eq!(one_mesh_stream_finish(a), 0);
    one_mesh_stream_close(a);
    assert_eq!(read_to_end(b), b"whole");
}

#[test]
fn stopping_an_endpoint_releases_its_connections_and_tells_peers() {
    let pair = Pair::new();
    let (a, b) = pair.streams();
    one_mesh_stop(pair.a);
    for status in [
        write(a, b"x"),
        one_mesh_network_change(pair.a),
        read(a, &mut [0; 8], 0),
    ] {
        assert_eq!(status, Code::NotFound as i32);
    }
    assert_eq!(one_mesh_open_bi(pair.a_conn, 0), 0);
    assert_eq!(one_native_last_error_code(), Code::NotFound as i32);
    assert_eq!(read(b, &mut [0; 8], WAIT_MS), Code::Closed as i32);
}

#[test]
fn a_peer_with_another_alpn_is_refused_and_the_next_one_gets_in() {
    let (a, b) = (start_direct(), start_direct());
    assert_eq!(connect(a, &addr(b), b"other/1", WAIT_MS), 0);
    assert_eq!(one_native_last_error_code(), Code::Native as i32);
    assert_ne!(connect(a, &addr(b), ALPN, WAIT_MS), 0);
    assert_ne!(one_mesh_accept(b, WAIT_MS), 0);
    one_mesh_stop(a);
    one_mesh_stop(b);
}

#[test]
fn bad_input_is_refused() {
    assert_eq!(start("not hex", 1, ""), 0);
    assert_eq!(one_native_last_error_code(), Code::Invalid as i32);
    for (mode, url) in [(2, ""), (2, "none"), (2, "not a url"), (3, "")] {
        assert_eq!(start("", mode, url), 0);
        assert_eq!(one_native_last_error_code(), Code::Invalid as i32);
    }

    let ep = start_direct();
    assert_eq!(connect(ep, "{}", ALPN, WAIT_MS), 0);
    assert_eq!(one_native_last_error_code(), Code::Invalid as i32);
    assert!(last_error().starts_with("bad endpoint address"));
    one_mesh_stop(ep);
}

#[test]
fn handles_that_were_never_issued_are_not_found() {
    for bad in [0, u64::MAX] {
        assert_eq!(one_mesh_network_change(bad), Code::NotFound as i32);
        assert_eq!(write(bad, b"x"), Code::NotFound as i32);
        one_mesh_stream_close(bad);
        one_mesh_conn_close(bad);
        one_mesh_stop(bad);
    }
}

#[test]
fn a_short_buffer_gets_the_length_and_no_bytes() {
    let ep = start_direct();
    let mut out = [7; 8];
    assert_eq!(
        unsafe { one_mesh_endpoint_id(ep, out.as_mut_ptr(), out.len()) },
        64
    );
    assert_eq!(out, [7; 8]);
    one_mesh_stop(ep);
}

#[test]
fn a_panic_becomes_a_native_error() {
    assert_eq!(done(|| panic!("boom")), Code::Native as i32);
    assert_eq!(last_error(), "panic: boom");
}
