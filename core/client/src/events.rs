//! Wake-ups: the events this device's person subscribed it to, each sent as a wake-up to a destination on this
//! computer, by the program that's this device (the desktop app on a computer, and `one serve run` on a headless
//! server), over its own connection to its network. A destination is a URL here (an agent tool's local server or
//! webhook), sent the wake-up as JSON, signed as Standard Webhooks has it where a secret is given, or a command, given
//! the wake-up as JSON on its standard input and never in its arguments.
//!
//! What it's subscribed to is `events.json` in this device's home, which only its person writes (`one events subscribe
//! --device`): nobody else, its network's owners included, adds or changes one. Its network may only switch them all
//! off and on (the device's tool `events_switch`, which Settings shows), and list them, without their addresses.
//!
//! It asks for each event what happened since where it was (`events/poll`), as whoever the subscription is for, again
//! as soon as the network says it may (`nextPollMs`), as `events.json` changes, or after an error as its connection
//! changes, and has what arrived said as `wakes` decides, which it keeps in `events-state.json`, so what it hadn't sent
//! as it stopped, and what happened while it was off, is sent as it's back, for the seven days a network keeps events.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use data_encoding::BASE64;
use futures_util::future::BoxFuture;
use hmac::{KeyInit, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::Client;
use crate::wakes::{Wake, Wakes, arrived, sentence};

/// How long a destination has to take a wake-up.
const TAKES: Duration = Duration::from_secs(10);

/// What this device's person subscribed it to.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Subscriptions {
    /// Whether they're all off.
    #[serde(default)]
    pub off: bool,
    #[serde(default)]
    pub subscriptions: Vec<Subscription>,
}

/// An event, what it's filtered by, whoever it's for (a group, the network, or this device's person where it says
/// none), and where it's sent.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Subscription {
    pub name: String,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub arguments: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "for")]
    pub subject: Option<String>,
    #[serde(flatten)]
    pub destination: Destination,
}

/// Where a wake-up goes: a URL, with the Standard Webhooks secret it's signed with if it says, or a command.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Destination {
    Url {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        secret: Option<String>,
    },
    Command {
        command: String,
    },
}

impl Destination {
    /// What it's known by in what's kept and said: a hash, as a URL may carry its receiver's token.
    pub fn key(&self) -> String {
        let said = match self {
            Destination::Url { url, .. } => format!("url {url}"),
            Destination::Command { command } => format!("command {command}"),
        };
        data_encoding::HEXLOWER.encode(&Sha256::digest(said.as_bytes())[..6])
    }

    /// What it is, as its network may be told: a command's program, or a URL's host.
    pub fn shown(&self) -> String {
        match self {
            Destination::Url { url, .. } => {
                let host = url.split("//").nth(1).unwrap_or(url).split('/').next().unwrap_or_default();
                format!("a URL at {host}")
            }
            Destination::Command { command } => {
                format!("the command {}", command.split_whitespace().next().unwrap_or_default())
            }
        }
    }
}

fn file(home: &Path) -> PathBuf {
    home.join("events.json")
}

/// What this device is subscribed to, as its home keeps it.
pub fn subscriptions(home: &Path) -> Result<Subscriptions> {
    match fs::read(file(home)) {
        Ok(kept) => serde_json::from_slice(&kept).context("events.json isn't what it should be"),
        Err(why) if why.kind() == std::io::ErrorKind::NotFound => Ok(Subscriptions::default()),
        Err(why) => Err(why).context("couldn't read events.json"),
    }
}

/// Keeps `subscriptions` in this device's home, readable by its person alone.
pub fn keep(home: &Path, subscriptions: &Subscriptions) -> Result<()> {
    write(&file(home), &serde_json::to_vec_pretty(subscriptions)?)
}

fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    let writing = path.with_extension(format!("{}", std::process::id()));
    fs::write(&writing, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&writing, fs::Permissions::from_mode(0o600))?;
    }
    fs::rename(&writing, path)?;
    Ok(())
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|since| since.as_secs()).unwrap_or_default()
}

/// Sends the wake-ups this device is subscribed to for as long as the program runs.
pub fn send(client: Arc<Client>) {
    tokio::spawn(async move {
        let state = client.home.join("events-state.json");
        let mut wakes: Wakes = fs::read(&state).ok().and_then(|kept| serde_json::from_slice(&kept).ok()).unwrap_or_default();
        let mut said = std::collections::HashSet::new();
        let (changes, mut changed) = tokio::sync::watch::channel(());
        let watched = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            // Only react to content/path mutations: Linux inotify emits Access(Open/CloseNoWrite)
            // and Metadata(AccessTime) when `round()` reads `events.json`, which would spin the loop.
            if event.is_ok_and(|event| {
                matches!(
                    event.kind,
                    notify::EventKind::Create(_)
                        | notify::EventKind::Remove(_)
                        | notify::EventKind::Modify(
                            notify::event::ModifyKind::Data(_)
                                | notify::event::ModifyKind::Name(_)
                                | notify::event::ModifyKind::Any
                        )
                ) && event.paths.iter().any(|path| path.ends_with("events.json"))
            }) {
                changes.send_replace(());
            }
        })
        .and_then(|mut watcher| notify::Watcher::watch(&mut watcher, &client.home, notify::RecursiveMode::NonRecursive).map(|()| watcher));
        if let Err(why) = &watched {
            client.report(json!({"name": "one.events.watching", "error": format!("couldn't watch events.json, so a change to it is read only with a poll or as this app starts again: {why}")}));
        }
        let mut connection = client.state();
        loop {
            let _ = changed.borrow_and_update();
            match round(&client, &mut wakes, &state).await {
                Ok(Some(wait)) => tokio::select! {
                    () = tokio::time::sleep(wait) => {}
                    () = told(&mut changed) => {}
                },
                Ok(None) => told(&mut changed).await,
                Err(why) => {
                    let why = format!("{why:#}");
                    if said.insert(why.clone()) {
                        client.report(json!({"name": "one.events.polling", "error": why, "attributes": {"why": why}}));
                    }
                    tokio::select! {
                        _ = connection.changed() => {}
                        () = told(&mut changed) => {}
                    }
                }
            }
        }
    });
}

/// Waits for `events.json` to change: for ever, where it isn't watched.
async fn told(changed: &mut tokio::sync::watch::Receiver<()>) {
    if changed.changed().await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// One round: what happened is asked for, what's due is kept in `state` and then sent, and what was taken kept. So a
/// wake-up is kept before it's sent, and a device that stops as it sends one sends the same again as it's back. Gives
/// how long until it may ask again, as the network says, where it asked anything.
async fn round(client: &Client, wakes: &mut Wakes, state: &Path) -> Result<Option<Duration>> {
    let mut wait: Option<Duration> = None;
    let subscribed = subscriptions(&client.home)?;
    let live: Vec<&Subscription> = if subscribed.off { Vec::new() } else { subscribed.subscriptions.iter().collect() };
    let destinations: BTreeMap<String, &Destination> = live.iter().map(|s| (s.destination.key(), &s.destination)).collect();
    // Each event is asked about once, as whoever it's for, whatever subscriptions there are to it.
    let mut asked: BTreeMap<String, (Option<String>, String)> = BTreeMap::new();
    for subscription in &live {
        asked.insert(cursor_key(subscription), (subscription.subject.clone(), subscription.name.clone()));
    }
    wakes.keep_only(&destinations.keys().cloned().collect::<Vec<_>>(), &asked.keys().cloned().collect::<Vec<_>>());
    for (key, (subject, name)) in &asked {
        loop {
            let mut params = json!({"name": name});
            if let Some(cursor) = wakes.cursors.get(key) {
                params["cursor"] = json!(cursor);
            }
            // Asked in the background (`rpc::background`): an event happens only on a server that's awake for a call
            // or a timer of its own, and a poll asks again as the network says.
            params["_meta"] = json!({"background": true});
            if let Some(subject) = subject {
                params["_meta"]["subject"] = json!(subject);
            }
            let polled = client.request("events/poll", params).await.with_context(|| format!("events/poll {name}"))?;
            for occurrence in polled["events"].as_array().into_iter().flatten() {
                let data = &occurrence["data"];
                for subscription in live.iter().filter(|s| &cursor_key(s) == key && matches(&s.arguments, data)) {
                    wakes.arrived(&subscription.destination.key(), arrived(occurrence));
                }
            }
            if polled["truncated"] == true && wakes.cursors.contains_key(key) {
                client.report(json!({"name": "one.events.missed", "attributes": {"event": name}}));
            }
            if let Some(cursor) = polled["cursor"].as_str() {
                wakes.cursors.insert(key.clone(), cursor.to_owned());
            }
            if polled["hasMore"] != true {
                if let Some(next) = polled["nextPollMs"].as_u64().map(Duration::from_millis) {
                    wait = Some(wait.map_or(next, |was| was.min(next)));
                }
                break;
            }
        }
    }
    let at = now();
    wakes.tick(at);
    let keep = |wakes: &Wakes| write(state, &serde_json::to_vec(wakes).unwrap_or_default()).context("couldn't keep events-state.json");
    keep(wakes)?;
    let network = client.address().unwrap_or_default();
    for wake in wakes.due(at) {
        let Some(destination) = destinations.get(&wake.destination) else { continue };
        let taken = deliver(destination, &body(&wake, &network)).await;
        let attributes = json!({"destination": wake.destination, "event": wake.name, "events": wake.events.len() as u32 + wake.more, "why": taken.as_ref().err().map(|why| format!("{why:#}"))});
        client.report(json!({"name": "one.events.woke", "attributes": attributes}));
        if let Some(dropped) = wakes.sent(&wake, taken.is_ok(), now()) {
            let why = format!("{} didn't take a wake-up about {} after {} tries", destination.shown(), dropped.name, dropped.tries + 1);
            client.report(json!({"name": "one.events.dropped", "error": why, "attributes": {"destination": wake.destination, "event": wake.name}}));
        }
        keep(wakes)?;
    }
    Ok(wait)
}

fn cursor_key(subscription: &Subscription) -> String {
    format!("{} {}", subscription.subject.as_deref().unwrap_or("me"), subscription.name)
}

/// Whether what happened is what a subscription filters by, as a network's subscription matches it.
fn matches(arguments: &Map<String, Value>, data: &Value) -> bool {
    arguments.iter().all(|(name, value)| &data[name] == value)
}

/// A wake-up as it's sent: the platform's sentence, and the same as data, with no one's text.
pub fn body(wake: &Wake, network: &str) -> Value {
    json!({
        "type": "one.wake",
        "text": sentence(wake, network),
        "network": network,
        "name": wake.name,
        "events": wake.events,
        "more": wake.more,
        "read": "events_read",
    })
}

/// Sends `body` to `destination`: `Ok` once it's taken.
async fn deliver(destination: &Destination, body: &Value) -> Result<()> {
    let text = body.to_string();
    match destination {
        Destination::Url { url, secret } => {
            let id = format!("msg_{}", data_encoding::HEXLOWER.encode(&Sha256::digest(text.as_bytes())[..12]));
            let mut request = crate::web()?.post(url).timeout(TAKES).header("content-type", "application/json");
            if let Some(secret) = secret {
                let timestamp = now().to_string();
                request = request
                    .header("webhook-id", &id)
                    .header("webhook-timestamp", &timestamp)
                    .header("webhook-signature", signature(secret, &id, &timestamp, &text)?);
            }
            let response = request.body(text).send().await?;
            if !response.status().is_success() {
                bail!("it answered {}", response.status());
            }
            Ok(())
        }
        Destination::Command { command } => {
            #[cfg(windows)]
            let mut program = tokio::process::Command::new("cmd");
            #[cfg(windows)]
            program.args(["/C", command]);
            #[cfg(not(windows))]
            let mut program = tokio::process::Command::new("sh");
            #[cfg(not(windows))]
            program.args(["-c", command]);
            let mut child = program
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .context("it didn't start")?;
            let mut stdin = child.stdin.take().context("it has no standard input")?;
            stdin.write_all(text.as_bytes()).await?;
            drop(stdin);
            // It's taken once it's started and read it; what it does then is its own, however long it runs.
            tokio::spawn(async move { child.wait().await });
            Ok(())
        }
    }
}

/// Standard Webhooks' signature of `text`: HMAC-SHA256 over its id, timestamp and body, with the secret's key.
fn signature(secret: &str, id: &str, timestamp: &str, text: &str) -> Result<String> {
    let key = BASE64.decode(secret.strip_prefix("whsec_").unwrap_or(secret).as_bytes()).context("the secret isn't whsec_ and base64")?;
    let mut mac = hmac::Hmac::<Sha256>::new_from_slice(&key).context("the secret's key")?;
    mac.update(format!("{id}.{timestamp}.{text}").as_bytes());
    Ok(format!("v1,{}", BASE64.encode(&mac.finalize().into_bytes())))
}

/// What the device answers its network about its subscriptions: a list of them, without where they're sent, and the
/// one switch that turns them all off and on again.
pub struct Device {
    pub home: PathBuf,
}

impl crate::DeviceTools for Device {
    fn app(&self) -> &'static str {
        "events"
    }

    /// Settings lists and switches a device's wake-ups for a call of its own (`settings_wake_ups`,
    /// `settings_switch_wake_ups`).
    fn allows(&self, _tool: &str, _arguments: &Value, call: &crate::signed::Call) -> bool {
        crate::signed::of(&["settings"], call)
    }

    fn call<'a>(&'a self, tool: &'a str, arguments: Value) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            let mut subscribed = subscriptions(&self.home)?;
            let answer = match tool {
                "about" => json!({"name": crate::name(), "os": std::env::consts::OS}),
                "subscriptions" => listed(&subscribed),
                "switch" => {
                    let Some(off) = arguments["off"].as_bool() else { bail!("events_switch takes off: true or false") };
                    subscribed.off = off;
                    keep(&self.home, &subscribed)?;
                    listed(&subscribed)
                }
                _ => bail!("this device has no tool events_{tool}"),
            };
            Ok(json!({"content": [{"type": "text", "text": answer.to_string()}], "structuredContent": answer}))
        })
    }
}

fn listed(subscribed: &Subscriptions) -> Value {
    let each: Vec<Value> = subscribed
        .subscriptions
        .iter()
        .map(|s| json!({"name": s.name, "arguments": s.arguments, "for": s.subject, "to": s.destination.shown()}))
        .collect();
    json!({"off": subscribed.off, "subscriptions": each})
}
