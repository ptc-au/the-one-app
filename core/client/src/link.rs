//! This device's link to its network's edge: a WebSocket to `/relay/link` (`core/edge/relay/link.ts`), held while the
//! program that answers the device's own tools (`DeviceTools`) runs, down which anything of the edge's, such as a Worker
//! running an app's function, calls a binding only this device has (`runtime_op`, `core/runtime/src/serve/device.rs`),
//! as a server does over the relay. A call is a text frame, `{id, request, bytes?}`, `request` being the JSON-RPC
//! `tools/call` that `Client::answer_request` answers, which checks that this device's person signed it as it does a
//! server's (`signed`); its answer is a text frame, `{id, response, bytes?}`. Where `bytes` is true, binary frames
//! follow, each `<id: u32 big-endian><bytes>`, and an empty one, only the id, ends them. The bytes are the call's `body`
//! as `runtime_op` takes it (`args.body`, base64 to the tool) and answers it (`structuredContent.body`), so what crosses
//! is never base64 in JSON. `{id, cancel: true}` from the edge drops a call, and `{notification}` is something it says
//! unasked, a JSON-RPC notification (`notifications/one/changed`) the client's views and list of apps read again on.
//!
//! The link is of the run's token (`Network::shown`), which the edge admits it by and for as long as it lasts, and
//! calls no other once it ends (`#socket` in `link.ts`). The token is renewed before that (`AHEAD` in `auth.rs`), and
//! the link of the new one opens beside the old, which is closed once it has, so a call always finds a link. A link
//! that ends otherwise, or can't be opened, is opened again after a wait that grows to `MOST`: nothing outside says
//! how soon a device whose link ended asks again.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use anyhow::{Context, Result};
use data_encoding::BASE64;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use tokio::task::AbortHandle;
use tokio::time::sleep;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use crate::{Client, transport::Link};

/// How many bytes of a call's answer one frame holds at most, as the edge's frames of a call's body are (`FRAME` in `link.ts`).
const FRAME: usize = 1024 * 1024;

/// How often it pings the edge down its link, and how many quiet intervals it takes the link for gone: iroh's relay's own
/// (`PING_INTERVAL`, `core/edge/relay/relay.ts`), since nothing between here and the edge says a socket that went quiet
/// without closing (a NAT's or a proxy's, which drop one that's idle) is dead, and a call down it would wait forever.
const PING: Duration = Duration::from_secs(15);
const QUIET: u32 = 2;

/// How long it waits before it opens its link again, first and at most, as the first wait doubles; a random half of each,
/// so devices that lost the edge together don't all ask at once.
const FIRST: Duration = Duration::from_secs(1);
const MOST: Duration = Duration::from_secs(30);

/// Keeps this client's link to the edge open until the client is gone.
pub(crate) async fn run(client: Weak<Client>) {
    let mut wait = FIRST;
    // Why it last failed, which it says again only when that changes.
    let mut said: Option<String> = None;
    loop {
        let Some(strong) = client.upgrade() else { return };
        let began = tokio::time::Instant::now();
        let relinked = strong.relinked.clone();
        // A token lasts an hour, and a phone's or laptop's app that was suspended longer wakes with one that's ended, as
        // its timers stopped with it (`sessions`). It's renewed before the edge is asked, which answers 403 to one that has.
        let ended = match strong.renew_if_ended().await {
            Err(error) => Err(error),
            Ok(()) => {
                let mut link = strong.link();
                // The number of the newest link that's open: each link ends once a newer one is.
                let opened = watch::Sender::new(0u32);
                let mut number = 1;
                let mut newest = tokio::spawn(hold(strong.clone(), link.clone(), number, opened.clone()));
                loop {
                    tokio::select! {
                        ended = &mut newest => break ended.map_err(anyhow::Error::from).and_then(|ended| ended),
                        _ = relinked.notified() => {
                            let renewed = strong.link();
                            if renewed.network.as_ref().map(|network| &network.token) != link.network.as_ref().map(|network| &network.token) {
                                link = renewed;
                                number += 1;
                                newest = tokio::spawn(hold(strong.clone(), link.clone(), number, opened.clone()));
                            }
                        }
                    }
                }
            }
        };
        // Mark link unsynced so any incoming peer call refreshes the signed member list from the edge before answering.
        strong.peer.on_link_disconnected();
        // What it held for a while it opens again at once.
        let held = began.elapsed() > MOST;
        if held {
            wait = FIRST;
        }
        match ended {
            // Its token ended with no other to replace it: the next is made at once.
            Ok(Ended::Replaced) => {
                said = None;
                continue;
            }
            Ok(Ended::Closed) => said = None,
            // A Durable Object, and the WebSockets it holds, can be reset at any time, e.g. "Durable Object reset
            // because its code was updated" (developers.cloudflare.com/durable-objects/observability/troubleshooting).
            // A link that was up and then dropped is logged as such, not as an error. Failing to open one is an error.
            Err(why) if held => {
                strong.report(json!({"name": "one.client.link", "attributes": {"one.outcome": "dropped", "one.why": format!("{why:#}")}}));
                said = None;
            }
            Err(error) => {
                let why = format!("{error:#}");
                if said.as_ref() != Some(&why) {
                    strong.failed("one.client.link", &error, json!({}));
                    said = Some(why);
                }
            }
        }
        drop(strong);
        tokio::select! {
            _ = sleep(wait.mul_f64(0.5 + fastrand::f64() / 2.0)) => wait = (wait * 2).min(MOST),
            _ = relinked.notified() => wait = FIRST,
        }
    }
}

/// How a link ended without failing: its token ended or a newer link of this client opened, or the edge closed it.
enum Ended {
    Replaced,
    Closed,
}

/// What the edge has sent of a call and not finished: its request, and the bytes so far where it says they follow.
struct Incoming {
    request: Value,
    body: Vec<u8>,
}

/// Opens the link, the `number`th of this client's, and answers what the edge asks down it, until it ends, its token
/// does, or a newer link has opened (`opened` says which is the newest).
async fn hold(client: Arc<Client>, link: Link, number: u32, opened: watch::Sender<u32>) -> Result<Ended> {
    let client = &client;
    anyhow::ensure!(crate::demonstrating().is_none(), "nothing leaves this device in demo mode");
    let network = link.shown.context("this device isn't in a network")?;
    let path = "/relay/link";
    let url = format!("{}{path}", network.address.trim_end_matches('/')).replacen("http", "ws", 1);
    let mut request = url.into_client_request()?;
    for (name, value) in network.signed(&link.key, path, "")? {
        request.headers_mut().insert(name, value.parse()?);
    }
    request.headers_mut().insert("one-peer", "1".parse()?);
    let tls = iroh::tls::CaTlsConfig::default().client_config(iroh::tls::default_provider())?;
    let connector = tokio_tungstenite::Connector::Rustls(Arc::new(tls));
    let connected = tokio_tungstenite::connect_async_tls_with_config(request, None, true, Some(connector))
        .await
        .map_err(|error| match error {
            tokio_tungstenite::tungstenite::Error::Http(refused) => {
                anyhow::anyhow!(
                    "the edge answered {}: {}",
                    refused.status(),
                    String::from_utf8_lossy(refused.body().as_deref().unwrap_or_default())
                )
            }
            error => error.into(),
        });
    // The edge answering the link is the network answering, as it is for any other ask of it.
    let (socket, _) = client.reached(connected)?;
    let mut newer = opened.subscribe();
    opened.send_replace(number);
    let (mut sink, mut frames) = socket.split();
    let (out, mut outgoing) = mpsc::unbounded_channel::<Message>();
    // What it sends goes on a task of its own, so a socket whose send stalls doesn't stall hearing that it's quiet.
    let mut writer = tokio::spawn(async move {
        while let Some(message) = outgoing.recv().await {
            sink.send(message).await?;
        }
        Ok::<(), tokio_tungstenite::tungstenite::Error>(())
    });
    let mut pings = tokio::time::interval(PING);
    let mut heard_at = tokio::time::Instant::now();
    let incoming: Arc<Mutex<HashMap<u64, Incoming>>> = Arc::default();
    let running: Arc<Mutex<HashMap<u64, AbortHandle>>> = Arc::default();
    // The edge calls no other link once the token ends.
    let expires = tokio::time::sleep(crate::auth::token_ends(link.network.as_ref().map(|network| network.token.as_str())).duration_since(std::time::SystemTime::now()).unwrap_or_default());
    tokio::pin!(expires);
    let ended = loop {
        tokio::select! {
            _ = &mut expires => break Ok(Ended::Replaced),
            _ = async { let _ = newer.wait_for(|newest| *newest > number).await; } => break Ok(Ended::Replaced),
            _ = pings.tick() => {
                if heard_at.elapsed() > PING * QUIET {
                    break Err(anyhow::anyhow!("the edge said nothing for {} s", (PING * QUIET).as_secs()));
                }
                let _ = out.send(Message::text("ping"));
            }
            sent = &mut writer => break match sent {
                Ok(Ok(())) => Ok(Ended::Closed),
                Ok(Err(why)) => Err(why.into()),
                Err(why) => Err(why.into()),
            },
            heard = frames.next() => match heard.inspect(|frame| if frame.is_ok() { heard_at = tokio::time::Instant::now() }) {
                Some(Ok(Message::Text(text))) => {
                    let Ok(said) = serde_json::from_str::<Value>(&text) else { continue };
                    // Signed member list & revocation push from the edge (sent on connect and on every access change).
                    let members = said.get("members").filter(|v| v.is_object()).cloned();
                    let access = said.get("access").and_then(Value::as_object);
                    if members.is_some() || access.is_some() {
                        let revoked: Vec<String> = access
                            .and_then(|a| a.get("revoked"))
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .filter_map(|v| v.as_str().map(str::to_owned))
                            .collect();
                        // Apply before reading the next frame so the initial member list is in place
                        // before any call frame that arrives right behind it on the same socket.
                        client.apply_access_push(members, revoked).await;
                        continue;
                    }
                    // What the edge says unasked, as a server did (`notifications/one/changed`): the views ask again.
                    if said["notification"].is_object() {
                        let _ = client.notifications.send(("edge".to_owned(), said["notification"].clone()));
                        continue;
                    }
                    let Some(id) = said["id"].as_u64() else { continue };
                    if said["cancel"] == true {
                        incoming.lock().expect("no call panics").remove(&id);
                        if let Some(call) = running.lock().expect("no call panics").remove(&id) {
                            call.abort();
                        }
                    } else if said["bytes"] == true {
                        incoming.lock().expect("no call panics").insert(id, Incoming { request: said["request"].clone(), body: Vec::new() });
                    } else {
                        start(client, &out, &running, id, said["request"].clone(), None);
                    }
                }
                Some(Ok(Message::Binary(frame))) => {
                    let Some(id) = frame.get(..4).map(|id| u64::from(u32::from_be_bytes(id.try_into().expect("four bytes")))) else { continue };
                    let mut waiting = incoming.lock().expect("no call panics");
                    if frame.len() > 4 {
                        if let Some(call) = waiting.get_mut(&id) {
                            call.body.extend_from_slice(&frame[4..]);
                        }
                    } else if let Some(call) = waiting.remove(&id) {
                        drop(waiting);
                        start(client, &out, &running, id, call.request, Some(call.body));
                    }
                }
                Some(Ok(Message::Close(_))) | None => break Ok(Ended::Closed),
                Some(Ok(_)) => {}
                Some(Err(why)) => break Err(why.into()),
            },
        }
    };
    writer.abort();
    // What the edge was still waiting for isn't done: it knows once the socket's gone.
    for (_, call) in running.lock().expect("no call panics").drain() {
        call.abort();
    }
    ended
}

/// Answers the call `id` on a task of its own, with the bytes it came with, and sends the answer and its bytes.
fn start(
    client: &Arc<Client>,
    out: &mpsc::UnboundedSender<Message>,
    running: &Arc<Mutex<HashMap<u64, AbortHandle>>>,
    id: u64,
    mut request: Value,
    body: Option<Vec<u8>>,
) {
    if let Some(body) = body {
        request["params"]["arguments"]["args"]["body"] = json!(BASE64.encode(&body));
    }
    let (client, out, done) = (client.clone(), out.clone(), running.clone());
    // Held until its handle is kept, so a call that's quick doesn't finish before it's there to remove.
    let mut calls = running.lock().expect("no call panics");
    let task = tokio::spawn(async move {
        let mut response = client.answer_request(request).await;
        let body = response["result"]["structuredContent"].as_object_mut().and_then(|answer| answer.remove("body"));
        let bytes = match body {
            Some(Value::String(body)) => BASE64.decode(body.as_bytes()).ok(),
            _ => None,
        };
        let _ = out.send(Message::text(json!({"id": id, "response": response, "bytes": bytes.is_some()}).to_string()));
        if let Some(bytes) = bytes {
            for chunk in bytes.chunks(FRAME) {
                let _ = out.send(framed(id, chunk));
            }
            let _ = out.send(framed(id, &[]));
        }
        done.lock().expect("no call panics").remove(&id);
    });
    calls.insert(id, task.abort_handle());
}

/// A binary frame of call `id`'s bytes.
fn framed(id: u64, bytes: &[u8]) -> Message {
    let mut frame = Vec::with_capacity(4 + bytes.len());
    frame.extend_from_slice(&(id as u32).to_be_bytes());
    frame.extend_from_slice(bytes);
    Message::binary(frame)
}
