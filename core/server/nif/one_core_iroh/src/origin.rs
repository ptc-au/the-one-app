//! The server as its network's edge reaches it: an HTTP origin on this machine's loopback, which the network's
//! Cloudflare Tunnel passes the edge's requests to (`OneCore.Tunnel` runs `cloudflared` for it). The edge sends each
//! call that came in at the address over the web (`POST /server/call`, a JSON-RPC message, answered with its answer),
//! and a browser's stream of what this server tells the clients watching it (`GET /server/listen`, server-sent
//! events). The tunnel's hostname is on the internet like any other, so it answers only what shows the network's
//! origin secret (`one-origin`), which only the edge and the network's servers know (`core/edge/origin.ts`), and
//! nothing until the server has it (`OneCore.Tunnel`).

use std::convert::Infallible;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use futures_util::stream::{self, StreamExt};
use http_body_util::{BodyExt, Full, StreamBody, combinators::UnsyncBoxBody};
use hyper::body::{Frame, Incoming};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use rustler::LocalPid;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::broadcast;

/// How often a listening stream says something when the server doesn't: Cloudflare ends a response that sends
/// nothing for 100 seconds.
const KEEP: Duration = Duration::from_secs(30);

type Body = UnsyncBoxBody<Bytes, Infallible>;

/// The origin secret, once the server has it.
pub type Secret = Arc<Mutex<Option<String>>>;

/// Opens the origin on `port` of the loopback, or any free one with `0`, answering for as long as the runtime runs,
/// and gives the port.
pub async fn open(port: u16, handler: LocalPid, aside: crate::Aside, told: broadcast::Sender<String>, secret: Secret) -> std::io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    let port = listener.local_addr()?.port();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { continue };
            let (aside, told, secret) = (aside.clone(), told.clone(), secret.clone());
            let service = hyper::service::service_fn(move |request| answer(request, handler, aside.clone(), told.clone(), secret.clone()));
            tokio::spawn(hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service));
        }
    });
    Ok(port)
}

async fn answer(request: Request<Incoming>, handler: LocalPid, aside: crate::Aside, told: broadcast::Sender<String>, secret: Secret) -> Result<Response<Body>, Infallible> {
    let shown = request.headers().get("one-origin").and_then(|shown| shown.to_str().ok());
    let known = secret.lock().expect("no request panics").clone();
    if known.is_none() || shown != known.as_deref() {
        return Ok(status(StatusCode::FORBIDDEN));
    }
    Ok(match (request.method(), request.uri().path()) {
        (&Method::POST, "/server/call") => match request.into_body().collect().await {
            Ok(body) => call(body.to_bytes(), handler, aside).await,
            Err(_) => status(StatusCode::BAD_REQUEST),
        },
        (&Method::GET, "/server/listen") => listen(told.subscribe()),
        _ => status(StatusCode::NOT_FOUND),
    })
}

/// Hands the call to the server's Elixir, as from an outsider, and answers its answer. A notification is answered at
/// once, 202, as it has none. Stepped aside, it takes no request, 503, as one that's off takes none, so the edge's
/// tunnel is answered by another server or none. Where the edge goes before the answer, as its client did, the
/// server is told the request went (`OneCore.Call.State.gone/1`), as a client's is.
async fn call(message: Bytes, handler: LocalPid, aside: crate::Aside) -> Response<Body> {
    let asked: Option<Value> = serde_json::from_slice(&message).ok();
    let Some(id) = asked.as_ref().map(|asked| asked.get("id").cloned()) else { return status(StatusCode::BAD_REQUEST) };
    let Some(id) = id else {
        tokio::spawn(async move { crate::ask(&handler, None, &message, Default::default()).await });
        return status(StatusCode::ACCEPTED);
    };
    if aside.load(Ordering::Relaxed) {
        return status(StatusCode::SERVICE_UNAVAILABLE);
    }
    let meta = asked.as_ref().and_then(|asked| asked["params"].get("_meta").cloned()).unwrap_or(Value::Null);
    let gone = Gone { handler, message: Some(json!({"jsonrpc": "2.0", "method": "notifications/one/gone", "params": {"requestId": id, "_meta": meta}})) };
    let answered = crate::ask(&handler, None, &message, Default::default()).await;
    gone.answered();
    match answered {
        Ok(answer) => Response::builder()
            .header("content-type", "application/json")
            .body(Full::new(Bytes::from(answer)).boxed_unsync())
            .expect("a response is made"),
        Err(_) => status(StatusCode::SERVICE_UNAVAILABLE),
    }
}

/// What tells the server a request went before it was answered, as it's dropped unanswered.
struct Gone {
    handler: LocalPid,
    message: Option<Value>,
}

impl Gone {
    fn answered(mut self) {
        self.message = None;
    }
}

impl Drop for Gone {
    fn drop(&mut self) {
        if let Some(message) = self.message.take() {
            let handler = self.handler;
            tokio::spawn(async move { crate::ask(&handler, None, message.to_string().as_bytes(), Default::default()).await });
        }
    }
}

/// What the server tells the clients watching it, from now on, as server-sent events, and a comment every `KEEP`,
/// the first at once, so whoever listens knows it's open.
fn listen(told: broadcast::Receiver<String>) -> Response<Body> {
    let events = stream::unfold((told, tokio::time::interval(KEEP)), |(mut told, mut keep)| async move {
        let event = tokio::select! {
            message = told.recv() => match message {
                Ok(message) => format!("event: message\ndata: {message}\n\n"),
                // One that fell behind missed some, as one that connects again does: it's told nothing of it.
                Err(broadcast::error::RecvError::Lagged(_)) => ": behind\n\n".to_owned(),
                Err(broadcast::error::RecvError::Closed) => return None,
            },
            _ = keep.tick() => ": listening\n\n".to_owned(),
        };
        Some((Ok::<_, Infallible>(Frame::data(Bytes::from(event))), (told, keep)))
    });
    Response::builder()
        .header("content-type", "text/event-stream")
        .header("cache-control", "no-store")
        .body(StreamBody::new(events.boxed()).boxed_unsync())
        .expect("a response is made")
}

fn status(status: StatusCode) -> Response<Body> {
    Response::builder().status(status).body(Full::new(Bytes::new()).boxed_unsync()).expect("a response is made")
}
