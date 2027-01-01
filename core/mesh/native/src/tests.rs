use std::thread;
use std::time::Duration;

use crate::error::Code;
use crate::*;

const ALPN: &[u8] = b"ptc-test/1";
const WAIT_MS: u64 = 10_000;

fn start(secret: &str, relay: &str) -> u64 {
    unsafe {
        ptc_iroh_start(
            secret.as_ptr(),
            secret.len(),
            relay.as_ptr(),
            relay.len(),
            ALPN.as_ptr(),
            ALPN.len(),
        )
    }
}

fn connect(ep: u64, addr: &str, alpn: &[u8], timeout_ms: u64) -> u64 {
    unsafe {
        ptc_iroh_connect(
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
    unsafe { ptc_iroh_stream_write(stream, data.as_ptr(), data.len()) }
}

fn read(stream: u64, out: &mut [u8], timeout_ms: u64) -> i32 {
    unsafe { ptc_iroh_stream_read(stream, out.as_mut_ptr(), out.len(), timeout_ms) }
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
    get_text(|ptr, cap| unsafe { ptc_iroh_last_error(ptr, cap) })
}

fn addr(ep: u64) -> String {
    get_text(|ptr, cap| unsafe { ptc_iroh_addr_json(ep, ptr, cap) })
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
        let (a, b) = (start("", "none"), start("", "none"));
        let a_conn = connect(a, &addr(b), ALPN, WAIT_MS);
        assert_ne!(a_conn, 0, "{}", last_error());
        let b_conn = ptc_iroh_accept(b, WAIT_MS);
        assert_ne!(b_conn, 0, "{}", last_error());
        Self {
            a,
            b,
            a_conn,
            b_conn,
        }
    }

    fn streams(&self) -> (u64, u64) {
        let a = ptc_iroh_open_bi(self.a_conn);
        assert_eq!(write(a, b"!"), 0);
        let b = ptc_iroh_accept_bi(self.b_conn, WAIT_MS);
        assert_ne!(b, 0, "{}", last_error());
        assert_eq!(read(b, &mut [0], WAIT_MS), 1);
        (a, b)
    }
}

impl Drop for Pair {
    fn drop(&mut self) {
        ptc_iroh_stop(self.a);
        ptc_iroh_stop(self.b);
    }
}

#[test]
fn a_secret_key_keeps_its_endpoint_id_across_restarts() {
    let first = start("", "none");
    let id = get_text(|ptr, cap| unsafe { ptc_iroh_endpoint_id(first, ptr, cap) });
    let secret = get_text(|ptr, cap| unsafe { ptc_iroh_secret_hex(first, ptr, cap) });
    assert_eq!(secret.len(), 64);
    ptc_iroh_stop(first);

    let second = start(&secret, "none");
    assert_ne!(second, first);
    assert_eq!(
        get_text(|ptr, cap| unsafe { ptc_iroh_endpoint_id(second, ptr, cap) }),
        id
    );
    ptc_iroh_stop(second);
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
            assert_eq!(ptc_iroh_stream_finish(b), 0);
        });
        assert_eq!(write(a, &sent), 0);
        assert_eq!(ptc_iroh_stream_finish(a), 0);
        assert!(read_to_end(a) == sent);
        echo.join().unwrap();
    });
}

#[test]
fn traffic_continues_after_a_network_change() {
    let pair = Pair::new();
    let (a, b) = pair.streams();
    assert_eq!(ptc_iroh_network_change(pair.a), 0);
    assert_eq!(write(a, b"after"), 0);
    assert_eq!(read(b, &mut [0; 8], WAIT_MS), 5);
}

#[test]
fn peers_reach_each_other_through_their_own_relay() {
    use iroh::{EndpointAddr, TransportAddr};
    use iroh_relay::server::{RelayConfig, Server, ServerConfig};

    let runtime = tokio::runtime::Runtime::new().unwrap();
    let mut config = ServerConfig::default();
    config.relay = Some(RelayConfig::new(([127, 0, 0, 1], 0)));
    let relay = runtime.block_on(Server::spawn(config)).unwrap();
    let url = format!("http://{}", relay.http_addr().unwrap());

    let (a, b) = (start("", &url), start("", &url));
    let relay_only = (0..200)
        .find_map(|_| {
            let mut full: EndpointAddr = serde_json::from_str(&addr(b)).unwrap();
            full.addrs.retain(TransportAddr::is_relay);
            if full.addrs.is_empty() {
                thread::sleep(Duration::from_millis(50));
                return None;
            }
            serde_json::to_string(&full).ok()
        })
        .expect("relay address");
    assert_ne!(
        connect(a, &relay_only, ALPN, WAIT_MS),
        0,
        "{}",
        last_error()
    );
    assert_ne!(ptc_iroh_accept(b, WAIT_MS), 0, "{}", last_error());
    ptc_iroh_stop(a);
    ptc_iroh_stop(b);
}

#[test]
fn a_timed_out_wait_loses_nothing() {
    let pair = Pair::new();
    assert_eq!(ptc_iroh_accept(pair.b, 20), 0);
    assert_eq!(ptc_iroh_last_error_code(), Code::Timeout as i32);
    assert_eq!(ptc_iroh_accept_bi(pair.b_conn, 20), 0);
    assert_eq!(ptc_iroh_last_error_code(), Code::Timeout as i32);

    let (a, b) = pair.streams();
    let mut out = [0; 8];
    assert_eq!(read(b, &mut out, 20), Code::Timeout as i32);
    assert_eq!(write(a, b"late"), 0);
    assert_eq!(read(b, &mut out, WAIT_MS), 4);
    assert_eq!(&out[..4], b"late");
}

#[test]
fn closing_a_stream_wakes_its_reader() {
    let pair = Pair::new();
    let (_, b) = pair.streams();
    thread::scope(|scope| {
        let reader = scope.spawn(|| read(b, &mut [0; 8], WAIT_MS));
        thread::sleep(Duration::from_millis(50));
        ptc_iroh_stream_close(b);
        assert_eq!(reader.join().unwrap(), Code::Closed as i32);
    });
}

#[test]
fn closing_a_stream_ends_it_cleanly_only_when_it_was_finished() {
    let pair = Pair::new();
    let (a, b) = pair.streams();
    assert_eq!(write(a, b"part"), 0);
    ptc_iroh_stream_close(a);
    let mut out = [0; 8];
    let mut status = read(b, &mut out, WAIT_MS);
    if status > 0 {
        status = read(b, &mut out, WAIT_MS);
    }
    assert_eq!(status, Code::Closed as i32);

    let (a, b) = pair.streams();
    assert_eq!(write(a, b"whole"), 0);
    assert_eq!(ptc_iroh_stream_finish(a), 0);
    ptc_iroh_stream_close(a);
    assert_eq!(read_to_end(b), b"whole");
}

#[test]
fn stopping_an_endpoint_releases_its_connections_and_tells_peers() {
    let pair = Pair::new();
    let (a, b) = pair.streams();
    ptc_iroh_stop(pair.a);
    for status in [
        write(a, b"x"),
        ptc_iroh_network_change(pair.a),
        read(a, &mut [0; 8], 0),
    ] {
        assert_eq!(status, Code::NotFound as i32);
    }
    assert_eq!(ptc_iroh_open_bi(pair.a_conn), 0);
    assert_eq!(ptc_iroh_last_error_code(), Code::NotFound as i32);
    assert_eq!(read(b, &mut [0; 8], WAIT_MS), Code::Closed as i32);
}

#[test]
fn a_peer_with_another_alpn_is_refused_and_the_next_one_gets_in() {
    let (a, b) = (start("", "none"), start("", "none"));
    assert_eq!(connect(a, &addr(b), b"other/1", WAIT_MS), 0);
    assert_eq!(ptc_iroh_last_error_code(), Code::Native as i32);
    assert_ne!(connect(a, &addr(b), ALPN, WAIT_MS), 0);
    assert_ne!(ptc_iroh_accept(b, WAIT_MS), 0);
    ptc_iroh_stop(a);
    ptc_iroh_stop(b);
}

#[test]
fn bad_input_is_a_protocol_error() {
    assert_eq!(start("not hex", "none"), 0);
    assert_eq!(ptc_iroh_last_error_code(), Code::Protocol as i32);
    assert_eq!(start("", "not a url"), 0);
    assert_eq!(ptc_iroh_last_error_code(), Code::Protocol as i32);

    let ep = start("", "none");
    assert_eq!(connect(ep, "{}", ALPN, WAIT_MS), 0);
    assert_eq!(ptc_iroh_last_error_code(), Code::Protocol as i32);
    assert!(last_error().starts_with("bad endpoint address"));
    ptc_iroh_stop(ep);
}

#[test]
fn handles_that_were_never_issued_are_not_found() {
    for bad in [0, u64::MAX] {
        assert_eq!(ptc_iroh_network_change(bad), Code::NotFound as i32);
        assert_eq!(write(bad, b"x"), Code::NotFound as i32);
        ptc_iroh_stream_close(bad);
        ptc_iroh_conn_close(bad);
        ptc_iroh_stop(bad);
    }
}

#[test]
fn a_short_buffer_gets_the_length_and_no_bytes() {
    let ep = start("", "none");
    let mut out = [7; 8];
    assert_eq!(
        unsafe { ptc_iroh_endpoint_id(ep, out.as_mut_ptr(), out.len()) },
        64
    );
    assert_eq!(out, [7; 8]);
    ptc_iroh_stop(ep);
}

#[test]
fn a_panic_becomes_a_native_error() {
    assert_eq!(done(|| panic!("boom")), Code::Native as i32);
    assert_eq!(last_error(), "panic: boom");
}
