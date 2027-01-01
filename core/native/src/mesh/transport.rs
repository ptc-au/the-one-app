//! Blocking operations over iroh, addressed by handle. Every wait runs on the shared runtime.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use iroh::endpoint::{
    Connection, ReadError, RecvStream, RelayMode, SendStream, WriteError, presets,
};
use iroh::{Endpoint, EndpointAddr, RelayUrl, SecretKey};
use tokio::runtime::Runtime;
use tokio::sync::{Mutex, Semaphore, mpsc};
use tokio::time::{Instant, timeout_at};
use tokio_util::sync::CancellationToken;

use crate::error::{Error, Result};
use crate::handles::Table;

static RUNTIME: LazyLock<Runtime> = LazyLock::new(|| Runtime::new().expect("start tokio runtime"));
static ENDPOINTS: Table<EndpointEntry> = Table::new("endpoint");
static CONNECTIONS: Table<ConnectionEntry> = Table::new("connection");
static STREAMS: Table<StreamEntry> = Table::new("stream");

const RELAY_PUBLIC: u8 = 0;
const RELAY_DIRECT: u8 = 1;
const RELAY_CUSTOM: u8 = 2;

// Limits the connections waiting for `accept`, and separately those still handshaking or waiting
// for room among them. Further peers wait their turn.
const ACCEPT_BACKLOG: usize = 64;

struct EndpointEntry {
    endpoint: Endpoint,
    incoming: Mutex<mpsc::Receiver<Connection>>,
    stopping: CancellationToken,
}

struct ConnectionEntry {
    endpoint: u64,
    connection: Connection,
}

struct StreamEntry {
    connection: u64,
    send: Mutex<SendStream>,
    recv: Mutex<RecvStream>,
    finished: AtomicBool,
    // Wakes a read or write blocked on another thread when the stream is closed.
    closed: CancellationToken,
}

async fn with_timeout<T>(timeout_ms: u64, work: impl Future<Output = Result<T>>) -> Result<T> {
    tokio::time::timeout(Duration::from_millis(timeout_ms), work)
        .await
        .unwrap_or_else(|_| Err(Error::timeout()))
}

pub fn start(secret_hex: &str, relay_mode: u8, relay_url: &str, alpn: &[u8]) -> Result<u64> {
    let secret = match secret_hex {
        "" => SecretKey::generate(),
        hex => hex
            .parse()
            .map_err(|e| Error::invalid(format!("bad secret key: {e}")))?,
    };
    // The N0 preset adds the public relays and DNS lookup by endpoint ID. Otherwise peers are
    // reachable only through the addresses in their `EndpointAddr`.
    let builder = match relay_mode {
        RELAY_PUBLIC => Endpoint::builder(presets::N0),
        RELAY_DIRECT => Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Disabled),
        RELAY_CUSTOM => {
            let relay: RelayUrl = relay_url
                .parse()
                .map_err(|e| Error::invalid(format!("bad relay URL: {e}")))?;
            Endpoint::builder(presets::Minimal).relay_mode(RelayMode::custom([relay]))
        }
        mode => return Err(Error::invalid(format!("unknown relay mode {mode}"))),
    };
    RUNTIME.block_on(async {
        let endpoint = builder
            .secret_key(secret)
            .alpns(vec![alpn.to_vec()])
            .bind()
            .await
            .map_err(|e| Error::native(format!("bind: {e:#}")))?;
        let (accepted, incoming) = mpsc::channel(ACCEPT_BACKLOG);
        let stopping = CancellationToken::new();
        tokio::spawn(accept_loop(endpoint.clone(), accepted, stopping.clone()));
        Ok(ENDPOINTS.insert(EndpointEntry {
            endpoint,
            incoming: Mutex::new(incoming),
            stopping,
        }))
    })
}

/// Handshakes run here rather than in `accept`, so a short accept timeout never drops a peer
/// halfway and a slow peer never holds up the others.
async fn accept_loop(
    endpoint: Endpoint,
    accepted: mpsc::Sender<Connection>,
    stopping: CancellationToken,
) {
    let slots = Arc::new(Semaphore::new(ACCEPT_BACKLOG));
    while let Ok(slot) = slots.clone().acquire_owned().await {
        let Some(incoming) = endpoint.accept().await else {
            return;
        };
        let accepted = accepted.clone();
        let stopping = stopping.clone();
        tokio::spawn(stopping.run_until_cancelled_owned(async move {
            let _slot = slot;
            // A failed handshake is the dialing peer's error, and it is told about it.
            if let Ok(connection) = incoming.await {
                let _ = accepted.send(connection).await;
            }
        }));
    }
}

pub fn endpoint_id(ep: u64) -> Result<String> {
    Ok(ENDPOINTS.get(ep)?.endpoint.id().to_string())
}

pub fn secret_hex(ep: u64) -> Result<String> {
    let secret = ENDPOINTS.get(ep)?.endpoint.secret_key().to_bytes();
    Ok(data_encoding::HEXLOWER.encode(&secret))
}

pub fn addr_json(ep: u64) -> Result<String> {
    serde_json::to_string(&ENDPOINTS.get(ep)?.endpoint.addr()).map_err(Error::native)
}

pub fn network_change(ep: u64) -> Result<()> {
    let entry = ENDPOINTS.get(ep)?;
    RUNTIME.block_on(entry.endpoint.network_change());
    Ok(())
}

pub fn connect(ep: u64, addr_json: &str, alpn: &[u8], timeout_ms: u64) -> Result<u64> {
    let entry = ENDPOINTS.get(ep)?;
    let addr: EndpointAddr = serde_json::from_str(addr_json)
        .map_err(|e| Error::invalid(format!("bad endpoint address: {e}")))?;
    let connection = RUNTIME.block_on(with_timeout(timeout_ms, async {
        entry
            .endpoint
            .connect(addr, alpn)
            .await
            .map_err(|e| Error::native(format!("connect: {e:#}")))
    }))?;
    register_connection(ep, connection)
}

pub fn accept(ep: u64, timeout_ms: u64) -> Result<u64> {
    let entry = ENDPOINTS.get(ep)?;
    let connection = RUNTIME.block_on(with_timeout(timeout_ms, async {
        entry
            .incoming
            .lock()
            .await
            .recv()
            .await
            .ok_or_else(|| Error::closed("endpoint stopped"))
    }))?;
    register_connection(ep, connection)
}

fn register_connection(ep: u64, connection: Connection) -> Result<u64> {
    let key = CONNECTIONS.insert(ConnectionEntry {
        endpoint: ep,
        connection,
    });
    // `stop` may have swept the table while the connection was being made.
    if ENDPOINTS.get(ep).is_err() {
        conn_close(key);
        return Err(Error::closed("endpoint stopped"));
    }
    Ok(key)
}

/// The peer proved that it has this ID's key when it connected.
pub fn peer_id(conn: u64) -> Result<String> {
    Ok(CONNECTIONS.get(conn)?.connection.remote_id().to_string())
}

/// Waits only when the peer's limit on open streams is reached.
pub fn open_bi(conn: u64, timeout_ms: u64) -> Result<u64> {
    let entry = CONNECTIONS.get(conn)?;
    let (send, recv) = RUNTIME.block_on(with_timeout(timeout_ms, async {
        entry.connection.open_bi().await.map_err(Error::closed)
    }))?;
    register_stream(conn, send, recv)
}

pub fn accept_bi(conn: u64, timeout_ms: u64) -> Result<u64> {
    let entry = CONNECTIONS.get(conn)?;
    let (send, recv) = RUNTIME.block_on(with_timeout(timeout_ms, async {
        entry.connection.accept_bi().await.map_err(Error::closed)
    }))?;
    register_stream(conn, send, recv)
}

fn register_stream(conn: u64, send: SendStream, recv: RecvStream) -> Result<u64> {
    let key = STREAMS.insert(StreamEntry {
        connection: conn,
        send: Mutex::new(send),
        recv: Mutex::new(recv),
        finished: AtomicBool::new(false),
        closed: CancellationToken::new(),
    });
    if CONNECTIONS.get(conn).is_err() {
        stream_close(key);
        return Err(Error::closed("connection closed"));
    }
    Ok(key)
}

impl Drop for StreamEntry {
    fn drop(&mut self) {
        // Dropping a SendStream finishes it, which would pass off a partial write as complete.
        if !*self.finished.get_mut() {
            let _ = self.send.get_mut().reset(0u32.into());
        }
    }
}

impl StreamEntry {
    fn run<T>(&self, work: impl Future<Output = Result<T>>) -> Result<T> {
        RUNTIME.block_on(async {
            tokio::select! {
                biased;
                _ = self.closed.cancelled() => Err(Error::closed("stream closed")),
                result = work => result,
            }
        })
    }
}

/// A write that times out resets the stream, because part of `data` may be on its way.
pub fn stream_write(stream: u64, data: &[u8], timeout_ms: u64) -> Result<()> {
    let entry = STREAMS.get(stream)?;
    entry.run(async {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        // Nothing of `data` was written while another write still had the stream.
        let mut send = timeout_at(deadline, entry.send.lock())
            .await
            .map_err(|_| Error::timeout())?;
        match timeout_at(deadline, send.write_all(data)).await {
            Ok(written) => written.map_err(write_error),
            Err(_) => {
                let _ = send.reset(0u32.into());
                Err(Error::timeout())
            }
        }
    })
}

pub fn stream_finish(stream: u64) -> Result<()> {
    let entry = STREAMS.get(stream)?;
    entry.run(async {
        entry.send.lock().await.finish().map_err(Error::closed)?;
        entry.finished.store(true, Ordering::Relaxed);
        Ok(())
    })
}

/// Returns 0 at the end of the stream.
pub fn stream_read(stream: u64, out: &mut [u8], timeout_ms: u64) -> Result<usize> {
    if out.is_empty() {
        return Err(Error::invalid("read into an empty buffer"));
    }
    let entry = STREAMS.get(stream)?;
    entry.run(with_timeout(timeout_ms, async {
        let read = entry
            .recv
            .lock()
            .await
            .read(out)
            .await
            .map_err(read_error)?;
        Ok(read.unwrap_or(0))
    }))
}

fn write_error(e: WriteError) -> Error {
    match e {
        WriteError::ZeroRttRejected => Error::native(e),
        _ => Error::closed(e),
    }
}

fn read_error(e: ReadError) -> Error {
    match e {
        ReadError::ZeroRttRejected => Error::native(e),
        _ => Error::closed(e),
    }
}

pub fn stream_close(stream: u64) {
    if let Some(entry) = STREAMS.remove(stream) {
        entry.closed.cancel();
    }
}

pub fn conn_close(conn: u64) {
    if let Some(entry) = CONNECTIONS.remove(conn) {
        release_connection(conn, &entry);
    }
}

fn release_connection(conn: u64, entry: &ConnectionEntry) {
    entry.connection.close(0u32.into(), b"closed");
    for (_, stream) in STREAMS.remove_where(|s| s.connection == conn) {
        stream.closed.cancel();
    }
}

pub fn stop(ep: u64) {
    let Some(entry) = ENDPOINTS.remove(ep) else {
        return;
    };
    entry.stopping.cancel();
    for (conn, connection) in CONNECTIONS.remove_where(|c| c.endpoint == ep) {
        release_connection(conn, &connection);
    }
    RUNTIME.block_on(entry.endpoint.close());
}

pub fn live_handles() -> usize {
    ENDPOINTS.len() + CONNECTIONS.len() + STREAMS.len()
}
