//! What a client asks a server, in MCP's JSON-RPC: what each request says of who it's from, the answer, and what a
//! server's answer says of the client (it's nobody's, or behind).

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::{Value, json};

use std::time::Duration;

use iroh::SecretKey;

use crate::{Client, build, PROTOCOL, telemetry, resolve, state::{State, Connection}, status::{Status, code, is, nobody}, transport::RequestError};

/// An error a server returned in its JSON-RPC answer: what a person reads of it, and all of it (its `code`, `message`
/// and `data`, the `google.rpc.Status` it is), which a page is answered as it is. The server already recorded its own
/// span for it.
#[derive(Debug)]
pub struct RpcError(pub String, pub Value);

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl RpcError {
    /// The JSON-RPC error a page is answered for `error`: a server's as it said it, one this client said with its status
    /// (`Status`) in its `data`, or any other as a message alone.
    pub fn answer(error: &anyhow::Error) -> Value {
        if let Some(RpcError(_, said)) = error.downcast_ref() {
            return said.clone();
        }
        let message = format!("{error:#}");
        match error.downcast_ref::<Status>() {
            Some(status) => json!({"code": -32000, "message": message, "data": status}),
            None => json!({"code": -32000, "message": message}),
        }
    }
}

impl std::error::Error for RpcError {}

/// The `progressToken` a request carries, with which MCP asks for progress notifications while it runs.
pub fn progress_token(message: &[u8]) -> Option<Value> {
    #[derive(Deserialize)]
    struct Request {
        params: Option<Params>,
    }
    #[derive(Deserialize)]
    struct Params {
        #[serde(rename = "_meta")]
        meta: Option<Meta>,
    }
    #[derive(Deserialize)]
    struct Meta {
        #[serde(rename = "progressToken")]
        progress_token: Option<Value>,
    }
    let token = serde_json::from_slice::<Request>(message).ok()?.params?.meta?.progress_token?;
    (token.is_string() || token.is_number()).then_some(token)
}

/// An id for a request of this run's own, which no other request of it has, so one is cancelled by it alone.
pub fn request_id() -> u64 {
    static IDS: AtomicU64 = AtomicU64::new(1);
    IDS.fetch_add(1, Ordering::Relaxed)
}

/// MCP's progress notification for the request whose `token` it is, `progress` being how far it is and `message`
/// what it's doing, if it says, on a line of its own as it's sent ahead of the response (`Reached::ask`).
pub fn progress(token: &Value, progress: u64, message: Option<&str>) -> Vec<u8> {
    let mut params = json!({"progressToken": token, "progress": progress});
    if let Some(message) = message {
        params["message"] = json!(message);
    }
    let mut line =
        json!({"jsonrpc": "2.0", "method": "notifications/progress", "params": params}).to_string().into_bytes();
    line.push(b'\n');
    line
}

/// What a progress notification says its request is doing, if it says.
pub fn progress_message(line: &[u8]) -> Option<String> {
    let notification: Value = serde_json::from_slice(line).ok()?;
    (notification["method"] == "notifications/progress")
        .then(|| notification["params"]["message"].as_str().map(str::to_owned))?
}

/// Whether `message` asks what a server answers whatever version asks it, as it's how a client catches up: the list
/// of tools, which builds there are, downloading one, updating, and following an update's task.
fn updates(message: &[u8]) -> bool {
    let Ok(request) = serde_json::from_slice::<Value>(message) else { return false };
    let tool = request["params"]["name"].as_str().unwrap_or_default();
    ["tools/list", "tasks/get"].contains(&request["method"].as_str().unwrap_or_default())
        || (request["method"] == "tools/call" && ["builds", "download", "update"].contains(&tool))
}

/// Why a server refused this client, where it's for this client speaking only protocols older than the server's: a
/// server answers that (`FAILED_PRECONDITION`, `UNSUPPORTED_PROTOCOL_VERSION`), with the protocols it speaks, as MCP refuses a protocol version it doesn't speak. One
/// behind this client, which is asked again once it's updated, isn't this client's to fix.
fn left_behind(response: &[u8]) -> Option<String> {
    if response.len() > 16 << 10 {
        return None;
    }
    let response: Value = serde_json::from_slice(response).ok()?;
    let error = &response["error"];
    let oldest = error["data"]["supported"]["oldest"].as_u64()?;
    (is(error, code::FAILED_PRECONDITION, "UNSUPPORTED_PROTOCOL_VERSION") && PROTOCOL["newest"].as_u64()? < oldest)
        .then(|| error["message"].as_str().unwrap_or("This app needs updating").to_owned())
}

/// Why a server refused what it was asked, as the person asking is told, if it did: a JSON-RPC error, or a tool's.
/// A refusal is short, and a long answer isn't read twice to find it isn't one.
fn refused(response: &[u8]) -> Option<String> {
    if response.len() > 16 << 10 {
        return None;
    }
    let response: Value = serde_json::from_slice(response).ok()?;
    if let Some(why) = response["error"]["message"].as_str() {
        return Some(why.to_owned());
    }
    let result = &response["result"];
    (result["isError"] == true).then(|| result["content"][0]["text"].as_str().unwrap_or("The tool failed").to_owned())
}

/// What went wrong when a person's network can't be reached, whether this device is offline or none of its servers
/// answers: what a window says over its page (`Connection::banner`), and the start of what a person is told
/// (`UNANSWERED`).
macro_rules! offline {
    () => {
        "Can't reach your network"
    };
}
pub(crate) const OFFLINE: &str = offline!();

/// What a person is told when their network can't be reached: what went wrong (`OFFLINE`), and what to do about it. A
/// device can't always tell whether it's offline or none of its servers answers (`Client::offline`), so it's one
/// sentence, which `Connection::Offline` says too.
pub(crate) const UNANSWERED: &str = concat!(offline!(), ". Make sure this device is online and one of its servers is on, then try again.");

/// What a request is answered where no server answered it (`UNANSWERED`): `UNAVAILABLE`, so what asked it asks again,
/// as a page's `call` does.
pub(crate) fn unanswered() -> Status {
    Status::new(code::UNAVAILABLE, "NETWORK_UNREACHABLE", UNANSWERED)
}

/// What a request in the background (`background`) is answered where the edge answered and none of the network's servers
/// is on: the network is asleep, which the next thing its person does wakes (`NETWORK_ASLEEP`, `core/edge/mcp/mcp.ts`).
/// The device isn't offline, as it reached the edge.
pub(crate) fn asleep() -> Status {
    Status::new(code::UNAVAILABLE, "NETWORK_ASLEEP", "Your network is asleep. It wakes when you next use it.")
}

/// What a window says over its page while a server is on its way (`waking`), and what a call says that found it so.
pub(crate) const WAKING: &str = "Waking up the server…";

/// What a request is answered where the edge answered and none of the network's servers is on yet, but one is on its way,
/// as one restarting onto an update, or the Cloudflare server that starts for what a person does (`NETWORK_WAKING`,
/// `core/edge/mcp/mcp.ts`): `UNAVAILABLE`, so what asked it asks again, as a page's `call` does. The device isn't
/// offline, as it reached the edge.
pub(crate) fn waking() -> Status {
    Status::new(code::UNAVAILABLE, "NETWORK_WAKING", WAKING)
}

/// Whether `why` is that a server is on its way (`waking`).
fn is_waking(why: &anyhow::Error) -> bool {
    why.downcast_ref::<Status>().is_some_and(|status| status.details.iter().any(|detail| detail["reason"] == "NETWORK_WAKING"))
}

/// Whether `why` is that the network is asleep (`asleep`).
fn is_asleep(why: &anyhow::Error) -> bool {
    why.downcast_ref::<Status>().is_some_and(|status| status.details.iter().any(|detail| detail["reason"] == "NETWORK_ASLEEP"))
}

/// Whether `why` is that no server could be reached (`unanswered`).
fn unreached(why: &anyhow::Error) -> bool {
    why.downcast_ref::<Status>().is_some_and(|status| status.details.iter().any(|detail| detail["reason"] == "NETWORK_UNREACHABLE"))
}

/// Whether `why` is that the network isn't reachable right now (asleep, waking, no server answered, or the server
/// went away mid-call): a state of the connection, not a failure of what was asked.
pub(crate) fn unavailable(why: &anyhow::Error) -> bool {
    why.downcast_ref::<Status>().is_some_and(|status| status.code == code::UNAVAILABLE)
}

/// Whether `request` is asked in the background (`_meta.background`), as a device's own checks every so often and a page's
/// refresh on a timer are: it neither wakes the network's sleeping Cloudflare server (`held`) nor keeps it awake
/// as what it asks about changes only through calls that do.
pub(crate) fn background(request: &Value) -> bool {
    request["params"]["_meta"]["background"] == true
}

impl Client {
    /// The edge said the network is asleep: nothing asked in the background is asked of it until its person asks
    /// something, and the relay isn't connected to meanwhile, as iroh would try it again every few seconds, which the
    /// edge answers each time without a server (PTC, 5 Dec: ~320 requests a minute from every client, against ~5 when it's
    /// on). What its person asks wakes the network (`held`) and connects to the relay again (`awake`).
    async fn sleeping(&self) {
        if !self.asleep.swap(true, Ordering::Relaxed) {
            self.link().stop_relay().await;
        }
    }

    /// Its person asked something: the relay is connected to again, if it was left (`sleeping`).
    async fn awake(&self) {
        if self.asleep.swap(false, Ordering::Relaxed) {
            self.woke.notify_waiters();
            self.link().start_relay().await;
        }
    }

    /// Says whether this device's person is away from it, as its program tells: while they are, every request it asks
    /// is in the background (`background`), which neither wakes the network's sleeping Cloudflare server nor keeps it
    /// awake (PTC, 5 Dec: Macs nobody had touched for hours reloaded their pages onto every release overnight, and read
    /// every widget again, which kept its server up). An agent's client has no person, so is never away.
    pub fn away(&self, away: bool) {
        self.away.store(away, Ordering::Relaxed);
    }
}

/// How often a request in the background is let through while the network is asleep (`Client::sleeping`), to find out
/// whether it still is. The edge answers it without a server (PTC, 5 Dec: ~320 requests a minute when every client
/// retried, against 4 here).
const PROBE: Duration = Duration::from_secs(15);

/// The largest call a device signs, in bytes (`Client::say`).
const SIGNED_AT_MOST: usize = 1 << 20;

/// Has `request`, a write, say an idempotency key, as Stripe's API and the IETF's `Idempotency-Key` have one, unless it
/// says one already: the time it's made, which says when it's past its day, and 128 random bits. Gives it, by which
/// the same request is safe to ask again of another server.
fn idempotent(request: &mut Value) -> String {
    let meta = &mut request["params"]["_meta"];
    if !meta["idempotencyKey"].is_string() {
        let made = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis();
        let random = data_encoding::BASE64URL_NOPAD.encode(&fastrand::u128(..).to_be_bytes());
        meta["idempotencyKey"] = json!(format!("{made:013}-{random}"));
    }
    meta["idempotencyKey"].as_str().expect("it was made one").to_owned()
}

/// What a server answered a write it found was done already, which it kept encrypted to this device: the answer it
/// gave then, as a JSON-RPC response to this request. Anything else as it is.
fn opened(key: &SecretKey, idempotency: &str, response: Vec<u8>) -> Vec<u8> {
    let Ok(mut answer) = serde_json::from_slice::<Value>(&response) else { return response };
    let Some(sealed) = answer["result"]["_meta"]["sealed"].as_str() else { return response };
    let about = format!("one/writes/1/answer\n{idempotency}");
    let Some(then) = data_encoding::BASE64.decode(sealed.as_bytes()).ok()
        .and_then(|sealed| crate::sealed::open(key, &about, &sealed).ok())
        .and_then(|then| serde_json::from_slice::<Value>(&then).ok())
    else {
        return response;
    };
    let answer = answer.as_object_mut().expect("it's a response");
    answer.remove("result");
    for (part, value) in then.as_object().into_iter().flatten() {
        answer.insert(part.clone(), value.clone());
    }
    Value::Object(answer.clone()).to_string().into_bytes()
}

/// What a server answered `tasks/get` of a task whose write it found was done already, which the task keeps as the
/// first ask answered it, sealed (`opened`): the task as it ended then. Anything else as it is.
fn opened_task(key: &SecretKey, idempotency: &str, response: Vec<u8>) -> Vec<u8> {
    let Ok(mut answer) = serde_json::from_slice::<Value>(&response) else { return response };
    let Some(sealed) = answer["result"]["result"]["_meta"]["sealed"].as_str() else { return response };
    let about = format!("one/writes/1/answer\n{idempotency}");
    let Some(then) = data_encoding::BASE64.decode(sealed.as_bytes()).ok()
        .and_then(|sealed| crate::sealed::open(key, &about, &sealed).ok())
        .and_then(|then| serde_json::from_slice::<Value>(&then).ok())
    else {
        return response;
    };
    let task = &mut answer["result"];
    if let Some(result) = then.get("result") {
        task["result"] = result.clone();
    } else if let Some(error) = then.get("error") {
        // As a task that failed is kept (`core/runtime/src/serve/tasks.rs`).
        task.as_object_mut().expect("it's a response").remove("result");
        task["status"] = json!("failed");
        task["statusMessage"] = error["message"].clone();
        task["error"] = error.clone();
    }
    answer.to_string().into_bytes()
}

impl Client {
    /// Asks a server one JSON-RPC message and gives its answer, which for a notification is nothing. A server that
    /// has gone was asked nothing, so whichever answers now is asked instead.
    pub async fn ask(&self, message: &[u8]) -> Result<Vec<u8>> {
        self.ask_notified(message, |_| {}).await
    }

    /// Asks as `ask` does, handing `notified` each notification the server sends about the request while it runs,
    /// as MCP's progress notifications. A request is asked for them with a `progressToken` of its own where it
    /// carries none, since they're what keeps a long one from being taken for a server that went away.
    pub async fn ask_notified(&self, message: &[u8], notified: impl Fn(&[u8])) -> Result<Vec<u8>> {
        // A call in the background that finds the network unreachable (asleep, waking, offline, or a server that went
        // away mid-call) is held until the network answers again, not failed: reachability is a state of the
        // connection, not an error per poll. The client's own `ping` and `one/token` probes aren't held, as they're
        // what reconnects and renews.
        let held = serde_json::from_slice::<Value>(message).is_ok_and(|request| {
            request.get("id").is_some()
                && (background(&request) || self.away.load(Ordering::Relaxed))
                && !matches!(request["method"].as_str(), Some("ping" | "one/token"))
        });
        let mut state = self.state();
        let mut stopped = false;
        loop {
            match self.ask_once(message, &notified).await {
                Err(why) if held && unavailable(&why) => {
                    if !self.background_offline.swap(true, Ordering::Relaxed) {
                        self.report(json!({
                            "name": "one.client.background",
                            "attributes": {"state": "lost", "why": format!("{why:#}")},
                        }));
                    }
                    self.wait_reachable(&why, &mut state, &mut stopped).await;
                }
                answered => return answered,
            }
        }
    }

    /// Waits for the network to be reachable again after a background call hit `why` (`unavailable`): on the wake
    /// signal while asleep (with a probe every `PROBE`), on the client's connection state while offline or waking
    /// (driven by `reconnecting` when watching), or once immediately if a server stopped mid-call while online.
    async fn wait_reachable(&self, why: &anyhow::Error, state: &mut tokio::sync::watch::Receiver<State>, stopped: &mut bool) {
        if is_asleep(why) {
            *stopped = false;
            let woke = self.woke.notified();
            tokio::pin!(woke);
            woke.as_mut().enable();
            if self.asleep.load(Ordering::Relaxed) {
                let _ = tokio::time::timeout(PROBE, woke).await;
            }
            return;
        }
        if !state.borrow_and_update().connection().answers() {
            *stopped = false;
            let back = state.wait_for(|now| now.connection().answers());
            if self.watching.load(Ordering::Relaxed) {
                let _ = tokio::select! {
                    _ = back => {}
                    _ = self.woke.notified() => {}
                };
            } else {
                let _ = tokio::select! {
                    _ = back => {}
                    _ = self.woke.notified() => {}
                    _ = tokio::time::sleep(PROBE) => {}
                };
            }
            return;
        }
        // `SERVER_STOPPED` while still `Online`: retry once right away in case another server is up; if it happens
        // again, wait for `woke` or `PROBE` rather than spinning.
        if std::mem::replace(stopped, true) {
            let _ = tokio::time::timeout(PROBE, self.woke.notified()).await;
        }
    }

    async fn ask_once(&self, message: &[u8], notified: &impl Fn(&[u8])) -> Result<Vec<u8>> {
        // Only a device that's in asks its servers, and behind them, nothing they'd refuse it for that. One that's
        // opening is asked once it's in or isn't, unless its network doesn't answer, which leaves it unable to say
        // which.
        let mut state = self.state.subscribe();
        loop {
            match &*state.borrow_and_update() {
                State::SignedIn { connection: Connection::Behind(why) } if !updates(message) => bail!("{why}"),
                State::SignedIn { .. } => break,
                State::Opening { connection: Connection::Offline } => return Err(unanswered().into()),
                State::Opening { .. } => {}
                out => bail!("{out}"),
            }
            state.changed().await?;
        }
        // A request is read once on its way out: for what this device fills in of it, what it says of itself, and
        // the span it is of a trace (`span`).
        #[allow(clippy::type_complexity)]
        let (message, lists, reads, span, said, write): (std::borrow::Cow<[u8]>, bool, bool, Option<opentelemetry_sdk::trace::Span>, Option<Value>, Option<String>) =
            match serde_json::from_slice::<Value>(message) {
                Ok(mut request) if request["method"].is_string() => {
                    if request.get("id").is_some() && request["params"]["_meta"]["progressToken"].is_null() {
                        static TOKENS: AtomicU64 = AtomicU64::new(0);
                        request["params"]["_meta"]["progressToken"] = json!(TOKENS.fetch_add(1, Ordering::Relaxed));
                    }
                    // It says how long this client waits for the answer, as an MCP client's request timeout does and gRPC's
                    // `grpc-timeout`, which a server that stops waits for it for no longer than; a task, which nobody waits
                    // for, says none.
                    if let Some(waits) = self.waits.filter(|_| request.get("id").is_some() && request["params"]["task"].is_null()) {
                        request["params"]["_meta"]["timeout"] = json!(request["params"]["_meta"]["timeout"].as_u64().unwrap_or(waits.as_millis() as u64));
                    }
                    self.resolve(&mut request).await?;
                    // Nobody asks it while its person is away (`away`): a page left open, or one that reloaded onto an
                    // update, asks in the background (`background`).
                    if request.get("id").is_some() && self.away.load(Ordering::Relaxed) {
                        request["params"]["_meta"]["background"] = json!(true);
                    }
                    let reads = self.reads(&request).await?;
                    let span = request.get("id").is_some().then(|| self.span(&mut request));
                    self.say(&mut request);
                    // A write says this device's X-Wing key, which what a server keeps of its answer, or a Vault handle's
                    // secret, is encrypted to (`crate::sealed`).
                    let write = (request["method"] == "tools/call" && request.get("id").is_some() && !reads).then(|| {
                        request["params"]["_meta"]["x_wing"] = json!(crate::sealed::x_wing(&self.key));
                        idempotent(&mut request)
                    });
                    (request.to_string().into_bytes().into(), request["method"] == "tools/list", reads, span, Some(request), write)
                }
                _ => (message.into(), false, false, None, None, None),
            };
        // The network is asleep (`sleeping`): what's asked in the background isn't asked, and what its person asks wakes it.
        if let Some(request) = said.as_ref().filter(|_| self.asleep.load(Ordering::Relaxed)) {
            if background(request) {
                // One in every `PROBE` goes to the edge, which answers it without waking a server, so a network that
                // comes back (a switch, a restart) is found by the device itself, as a sleeping one stays so.
                let mut probed = self.probed.lock().expect("no ask panics");
                if probed.is_some_and(|at| at.elapsed() < PROBE) {
                    return Err(asleep().into());
                }
                *probed = Some(std::time::Instant::now());
            } else if request.get("id").is_some() {
                self.awake().await;
            }
        }
        let reached = std::sync::Mutex::new("none");
        // When a connection to a server was had, which a span's event says: the wait before it is connecting.
        let connected = std::sync::Mutex::new(None);
        let began = std::time::Instant::now();
        // A server that went away after it was asked is asked again elsewhere only for what only reads: anything
        // else it may have done.
        let request = async {
            let mut stopped = false;
            for _ in 0..2 {
                let open = match self.reached().await {
                    Ok(open) => open,
                    // No server answers over iroh, as when the machine they run on is off or its network dropped: the
                    // edge holds the request and wakes the network's Cloudflare server, which answers it. Not one for a server it
                    // names, which nothing else answers, nor one asked in the background (`background`), which nobody
                    // waits on, so a sleeping Cloudflare server isn't woken for it: the edge is asked all the same, and says whether
                    // the network is asleep (`asleep`), which the device being offline can't (`held`). The device's relay
                    // connection says nothing here, as the relay is run by one of those servers (`Client::offline`).
                    Err(why) if unreached(&why) && said.as_ref().is_none_or(|request| !request["params"]["_meta"]["server"].is_string()) => {
                        *reached.lock().expect("no ask panics") = "edge";
                        let held = said.as_ref().map_or_else(|| message.to_vec(), |request| request.to_string().into_bytes());
                        return self.held(&held).await;
                    }
                    Err(why) => return Err(why),
                };
                *reached.lock().expect("no ask panics") = open.path();
                connected.lock().expect("no ask panics").get_or_insert_with(std::time::SystemTime::now);
                let asked = match (&said, reads, &write) {
                    (Some(request), ..) => open.ask(&open.said(request), &notified).await,
                    (None, ..) => open.ask(&message, &notified).await,
                };
                match asked {
                    Ok(response) => return Ok(response),
                    Err(RequestError::Unreachable) => {}
                    // The edge reaches the network's active server, which the device can't tell from the others.
                    Err(RequestError::Refused) if said.as_ref().is_none_or(|request| !request["params"]["_meta"]["server"].is_string()) => {
                        *reached.lock().expect("no ask panics") = "edge";
                        let held = said.as_ref().map_or_else(|| message.to_vec(), |request| request.to_string().into_bytes());
                        return self.held(&held).await;
                    }
                    Err(RequestError::Refused) => {}
                    Err(RequestError::Stopped) if reads => stopped = true,
                    Err(RequestError::Stopped) => bail!(
                        "The server went away before it answered, as one does while it restarts, so this may or may \
                         not have been done. Look before trying again."
                    ),
                }
            }
            // Neither ran it, so it's asked again by what asked it (`UNAVAILABLE`), as a page's `call` does.
            Err(anyhow::Error::from(match stopped {
                true => Status::new(code::UNAVAILABLE, "SERVER_STOPPED", "The server went away before it answered, as one does while it restarts. Try again in a moment."),
                false => unanswered(),
            }))
        };
        // And gives up then: the request ends, and the server it was asked is told it's no longer waited for.
        let waited = said.as_ref().and_then(|said| said["params"]["_meta"]["timeout"].as_u64()).map(Duration::from_millis);
        let asked = match waited {
            Some(waited) => tokio::time::timeout(waited, request).await.unwrap_or_else(|_| {
                Err(Status::new(code::DEADLINE_EXCEEDED, "CLIENT_TIMEOUT", "The server didn't answer in time. Try again in a moment.").into())
            }),
            None => request.await,
        };
        let response = match (asked, &write) {
            (Ok(response), Some(key)) => {
                let response = opened(&self.key, key, response);
                self.remember(key, &response);
                Ok(response)
            }
            (Ok(response), None) => Ok(self.task_opened(said.as_ref(), response)),
            (response, _) => response,
        };
        // Refused for being behind, it's behind; answered what only a server it talks with answers, it isn't. It's
        // offline when no server could be reached, not when one call wasn't answered: a server that went away while it
        // ran one (`SERVER_STOPPED`) leaves a client that was online so, as the next call reaches another.
        if response.as_ref().is_err_and(is_asleep) {
            self.sleeping().await;
        } else if response.is_ok() {
            // Answered by a server: the network is awake, whoever asked.
            self.awake().await;
            if self.background_offline.swap(false, Ordering::Relaxed) {
                self.report(json!({"name": "one.client.background", "attributes": {"state": "back"}}));
            }
        }
        self.moved(|now| match &response {
            // The edge answered that the network is asleep: the device reached it, so it's online.
            Err(why) if is_asleep(why) => now.with(match now.connection() {
                Connection::Behind(why) => Connection::Behind(why),
                _ => Connection::Online,
            }),
            // The edge answered that a server is on its way: the device reached it, so it isn't offline, and it asks again.
            Err(why) if is_waking(why) => now.with(Connection::Waking),
            Err(why) if !unreached(why) && now.connection().answers() => None,
            Err(_) => now.with(Connection::Offline),
            Ok(response) if !updates(&message) => now.with(left_behind(response).map_or(Connection::Online, Connection::Behind)),
            Ok(_) => now.with(match now.connection() {
                Connection::Behind(why) => Connection::Behind(why),
                _ => Connection::Online,
            }),
        });
        if let Some(mut span) = span {
            use opentelemetry::trace::{Span, Status};
            let path = *reached.lock().expect("no ask panics");
            if let Some(at) = connected.lock().expect("no ask panics").take() {
                span.add_event_with_timestamp("connected", at, vec![opentelemetry::KeyValue::new("one.reached", path)]);
            }
            let refused = match &response {
                Err(why) => Some(why.to_string()),
                Ok(response) => refused(response),
            };
            span.set_attribute(opentelemetry::KeyValue::new("one.reached", path));
            let mut measured = vec![opentelemetry::KeyValue::new("one.reached", path)];
            if let Some(request) = &said {
                measured.push(opentelemetry::KeyValue::new("mcp.method.name", request["method"].as_str().unwrap_or_default().to_owned()));
                if let Some(tool) = request["params"]["name"].as_str().filter(|_| request["method"] == "tools/call") {
                    measured.push(opentelemetry::KeyValue::new("gen_ai.tool.name", tool.to_owned()));
                }
            }
            match refused {
                Some(_) if response.is_err() && self.offline() => {
                    span.set_attribute(opentelemetry::KeyValue::new("one.outcome", "offline"));
                    measured.push(opentelemetry::KeyValue::new("error.type", "offline"));
                }
                // Unreachability for a background call, or the network asleep/waking, is a state, not an error.
                Some(_) if response.as_ref().is_err_and(is_asleep) => span.set_attribute(opentelemetry::KeyValue::new("one.outcome", "asleep")),
                Some(_) if response.as_ref().is_err_and(is_waking) => span.set_attribute(opentelemetry::KeyValue::new("one.outcome", "waking")),
                Some(_) if said.as_ref().is_some_and(background) && response.as_ref().is_err_and(unavailable) => {
                    span.set_attribute(opentelemetry::KeyValue::new("one.outcome", "offline"));
                }
                Some(refused) => {
                    span.set_status(Status::error(refused));
                    measured.push(opentelemetry::KeyValue::new("error.type", "refused"));
                }
                None => {}
            }
            span.end();
            self.telemetry().operation_duration.record(began.elapsed().as_secs_f64(), &measured);
        }
        if let Ok(response) = &response {
            self.seen(response);
            self.send_soon();
        }
        match response {
            Ok(response) => {
                // What a device fills in of each tool's inputs is what the latest list of them says: one that isn't
                // modified (`Client::fresh`) is what's kept.
                if lists
                    && let Ok(listed) = serde_json::from_slice::<Value>(&response)
                    && listed["result"]["tools"].is_array()
                    && listed["result"]["_meta"]["notModified"] != true
                {
                    let known = resolve::listed(&listed["result"], &self.formats());
                    *self.listed.lock().expect("no ask panics") = Some(Arc::new(known));
                }
                Ok(self.taken_out(response).await)
            }
            refused => refused,
        }
    }

    /// Keeps the idempotency key of a write that was answered with a task, for opening what the task keeps
    /// (`task_opened`).
    fn remember(&self, key: &str, response: &[u8]) {
        let Ok(answer) = serde_json::from_slice::<Value>(response) else { return };
        if let Some(task) = answer["result"]["taskId"].as_str() {
            self.tasks.lock().expect("no ask panics").insert(task.to_owned(), key.to_owned());
        }
    }

    /// What a server answers `tasks/get` as the task ended, opening what it keeps sealed with the key its write was
    /// asked by, which is forgotten once it ended.
    fn task_opened(&self, request: Option<&Value>, response: Vec<u8>) -> Vec<u8> {
        let Some(request) = request.filter(|request| request["method"] == "tasks/get") else { return response };
        let Some(task) = request["params"]["taskId"].as_str() else { return response };
        let Some(key) = self.tasks.lock().expect("no ask panics").get(task).cloned() else { return response };
        let opened = opened_task(&self.key, &key, response);
        if let Ok(answer) = serde_json::from_slice::<Value>(&opened)
            && ["completed", "failed", "cancelled"].contains(&answer["result"]["status"].as_str().unwrap_or_default())
        {
            self.tasks.lock().expect("no ask panics").remove(task);
        }
        opened
    }

    /// What a server answered, unless it says this device is nobody's: one that was taken out of its network since
    /// it got its token. A server alone may be wrong, so its network's address is asked (`admit`), and only if it
    /// says so too is the device out, and the answer says where its person lets it in again.
    async fn taken_out(&self, bytes: Vec<u8>) -> Vec<u8> {
        let Ok(mut response) = serde_json::from_slice::<Value>(&bytes) else { return bytes };
        if !nobody(&response["error"]) || self.address.is_none() {
            return bytes;
        }
        let now = self.state.borrow().clone();
        if !matches!(now, State::SignedIn { .. }) {
            return bytes;
        }
        self.admit(&now, None, false).await;
        let now = self.state.borrow().clone();
        if !matches!(now, State::SignIn { .. }) {
            return bytes;
        }
        response["error"]["message"] = json!(now.to_string());
        response.to_string().into_bytes()
    }

    /// Has `request` say who it's from, in its `_meta`: the device this run is of, which the connection it's asked over
    /// attests to for its run (`Reached::said`), and what the environment says, unless the request says otherwise, as
    /// one of a device's own does. It says the protocols it speaks too, which a server refuses, saying why, only where
    /// it speaks none of them (`core/runtime/src/mcp/mod.rs`), and this build, and which client this is, as MCP's
    /// 2026-07-28 has each
    /// request say (`one-cli`, `one-app`), unless it's an MCP client's own request that says which that is.
    pub(crate) fn say(&self, request: &mut Value) {
        request["params"]["_meta"]["device"] = json!(self.key.public().to_string());
        request["params"]["_meta"]["protocol"] = PROTOCOL.clone();
        request["params"]["_meta"]["version"] = json!(build());
        let info = &mut request["params"]["_meta"]["io.modelcontextprotocol/clientInfo"];
        if info.is_null() {
            // Only a program that is a client in its own right goes by a name of ours: `one mcp` passes on another's, and a
            // request it has none for is from a client that didn't say, which a person reads as such.
            let service = self.resource.read().expect("no report panics")["service.name"].clone();
            if let Some(service @ ("app" | "cli")) = service.as_str() {
                *info = json!({"name": format!("one-{service}"), "version": build()});
            }
        }
        for (says, value) in &self.says {
            if request["params"]["_meta"][says].is_null() {
                request["params"]["_meta"][says] = json!(value);
            }
        }
        // A tool call is signed by this device, as its person asks for it, so whatever a server does for it on their
        // devices or at the edge is checked against what was asked (`crate::signed`). One passed on as it was is
        // signed once. What was signed is sent beside the call, so one that carries files, as a deploy does, isn't:
        // nothing done on a device or at the edge is asked with them, and it would be sent twice.
        if request["method"] == "tools/call" && request["params"]["_meta"]["one/signed"].is_null() {
            let arguments = match &request["params"]["arguments"] {
                Value::Null => json!({}),
                arguments => arguments.clone(),
            };
            let nonce = format!("{:016x}{:016x}", fastrand::u64(..), fastrand::u64(..));
            let payload = json!({"name": request["params"]["name"], "arguments": arguments, "at": crate::auth::now(), "nonce": nonce}).to_string();
            if payload.len() <= SIGNED_AT_MOST {
                let signature = self.key.sign(format!("{}{payload}", crate::signed::SIGNED).as_bytes());
                request["params"]["_meta"]["one/signed"] =
                    json!({"by": self.key.public().to_string(), "payload": payload, "signature": crate::hex(&signature.to_bytes())});
            }
        }
        let session = self.session.lock().expect("no ask panics");
        if !session.is_empty() && request["params"]["_meta"]["session"].is_null() {
            request["params"]["_meta"]["session"] = Value::Object(session.clone());
        }
    }

    /// Keeps what a server answered this device has seen (`_meta.session`), each key's newest, in its home too.
    fn seen(&self, response: &[u8]) {
        let Ok(answer) = serde_json::from_slice::<Value>(response) else { return };
        let Some(seen) = answer["result"]["_meta"]["session"].as_object() else { return };
        let mut session = self.session.lock().expect("no ask panics");
        let was = session.clone();
        for (key, number) in seen {
            let Some(number) = number.as_u64() else { continue };
            if session.get(key).and_then(Value::as_u64).is_none_or(|had| had < number) {
                session.insert(key.clone(), json!(number));
            }
        }
        // Written whole and renamed into place, as several `one` runs may at once. One that isn't kept leaves the
        // next run asking only as new as it had, no worse than a device that has seen nothing.
        if *session != was {
            let writing = self.home.join(format!("session.{}", std::process::id()));
            let written = std::fs::write(&writing, Value::Object(session.clone()).to_string())
                .and_then(|()| std::fs::rename(&writing, self.home.join("session")));
            if let Err(why) = written {
                eprintln!("this device's session isn't kept: {why}");
            }
        }
    }

    /// Hands this device's runtime the runtime it runs a tool in (`Local`).
    pub fn set_local(&self, local: Arc<dyn crate::Local>) {
        let _ = self.local.set(local);
    }

    /// The result of a call of a tool this device's runtime runs (`Local`), run here, none where it's a server's.
    async fn run_here(&self, method: &str, params: &Value) -> Option<Result<Value>> {
        let local = self.local.get()?;
        if method != "tools/call" {
            return None;
        }
        let (app, code, export) = self.local(params["name"].as_str()?).await?;
        let user = self.who()?;
        // One that acts as someone else, for a link or at one server isn't this device's own person's.
        let said = |key: &str| self.says.iter().find(|(says, _)| *says == key).map(|(_, value)| value.clone());
        if ["as", "link", "server"].iter().any(|key| said(key).is_some()) {
            return None;
        }
        let subject = said("subject");
        let caller = json!({ "kind": "person", "user": user, "device": self.key.public().to_string() });
        Some(local.call(&app, &export, &code, params["arguments"].clone(), subject.or(Some(user)), caller).await)
    }

    /// Asks the server for `method`, and gives its result.
    pub async fn request(&self, method: &str, params: Value) -> Result<Value> {
        self.request_notified(request_id(), method, params, |_| {}).await
    }

    /// Asks as `request` does, as the request `id`, which cancels it (`notifications/cancelled`), handing `notified`
    /// each notification the server sends about it while it runs, as MCP's progress notifications.
    pub async fn request_notified(
        &self,
        id: u64,
        method: &str,
        params: Value,
        notified: impl Fn(&[u8]),
    ) -> Result<Value> {
        if let Some(ran) = self.run_here(method, &params).await {
            return ran;
        }
        let message = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        let response = self.ask_notified(message.to_string().as_bytes(), notified).await?;
        let mut response: Value = serde_json::from_slice(&response).context("the server's answer isn't JSON")?;
        if let Some(error) = response.get("error") {
            return Err(RpcError(error["message"].as_str().unwrap_or("the server refused").to_owned(), error.clone()).into());
        }
        let mut result = response["result"].take();
        self.keep_files(&mut result).await?;
        Ok(result)
    }

    /// Has `request` carry the span it is, as W3C's `traceparent` in its `_meta`, which a server's span of it is under,
    /// so a trace runs from this client on, by OpenTelemetry's propagator. Gives the span, which is kept should it fail
    /// or be slow. An MCP client says which it is, for what it records: in `initialize`, or in each request's `_meta`
    /// from MCP's 2026-07-28 on.
    fn span(&self, request: &mut Value) -> opentelemetry_sdk::trace::Span {
        use opentelemetry::propagation::TextMapPropagator;
        use opentelemetry::trace::{Span, TraceContextExt};
        let method = request["method"].as_str().unwrap_or_default().to_owned();
        let client = match method.as_str() {
            "initialize" => &request["params"]["clientInfo"]["name"],
            _ => &request["params"]["_meta"]["io.modelcontextprotocol/clientInfo"]["name"],
        };
        if client.is_string() {
            let mut resource = self.resource.write().expect("no report panics");
            resource.insert("mcp.client.name".into(), client.clone());
        }
        let client = client.as_str().map(str::to_owned);
        let tool = request["params"]["name"].as_str().filter(|_| method == "tools/call").map(str::to_owned);
        let mut span = telemetry::request_span(self.telemetry(), &method, tool.as_deref());
        if let Some(client) = client {
            span.set_attribute(opentelemetry::KeyValue::new("mcp.client.name", client));
        }
        let meta = &mut request["params"]["_meta"];
        if meta["traceparent"].is_null() {
            let mut carrier = std::collections::HashMap::new();
            let cx = opentelemetry::Context::new().with_remote_span_context(span.span_context().clone());
            opentelemetry_sdk::propagation::TraceContextPropagator::new().inject_context(&cx, &mut carrier);
            for (name, value) in carrier {
                meta[name] = json!(value);
            }
        }
        span
    }
}
