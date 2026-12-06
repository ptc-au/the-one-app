//! The runtime's server reached over iroh, as One Core's servers are: by its key, ALPN `one/mcp/1`, a JSON-RPC message
//! on a stream of its own and its answer back on that stream (`core/client/src/transport.rs`), beside HTTP. A client
//! (`one mcp`, the app) asks it as it asks any server; a device whose client says it's watching
//! (`notifications/one/watch`) is one this server reaches back, to call its device functions (`env.DEVICES`, and a
//! function placed on a device).
use super::{Principal, Server};
use client::{CONNECT, LIMIT, Reached};
use iroh::{Endpoint, EndpointAddr};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// What a server knows of a device that said it's watching: whose it is, where it's reached, and what it is.
#[derive(Clone, Debug)]
pub struct Watching {
    pub user: String,
    pub address: EndpointAddr,
    pub name: String,
    pub os: String,
    pub seen: Instant,
    /// The tools its views read, where it says, so it's told only of a change to those (`client::watched`).
    pub reads: Option<std::collections::BTreeSet<String>>,
}

/// How long a device that said it's watching is taken to be there without saying so again: a client says it again
/// as it reconnects, and a server that can't reach it finds out as it asks.
const THERE: Duration = Duration::from_secs(600);

/// How long a device that was woken has to say it's watching.
const WAKES: Duration = Duration::from_secs(20);

/// Why a device wasn't asked or didn't answer: `Unreached` where waking it may mend that.
enum Asked {
    Unreached(String),
    Failed(String),
}
use Asked::{Failed, Unreached};

/// The key of the device a request over a connection from `from` is by: the device whose `one/run/1` attestation
/// of `from` it carries, or `from` itself.
fn device(from: &iroh::PublicKey, meta: &Value) -> String {
    let attested = (|| {
        let device: iroh::PublicKey = meta["device"].as_str()?.parse().ok()?;
        let signature: [u8; 64] = hex::decode(meta["attestation"].as_str()?).ok()?.try_into().ok()?;
        device.verify(format!("one/run/1\n{from}").as_bytes(), &iroh::Signature::from_bytes(&signature)).ok()?;
        Some(device.to_string())
    })();
    attested.unwrap_or_else(|| from.to_string())
}

impl Server {
    /// Opens this server's endpoint, with the key kept in its work folder, on `port`, joins the network as one of its
    /// servers there (`join`), and answers what's asked over it until the process ends. Gives where it's reached,
    /// which a client in a network being built is told in its `servers`.
    pub async fn listen(self: &Arc<Self>, port: u16) -> anyhow::Result<EndpointAddr> {
        let key = client::key(&self.config.work.join("key"))?;
        // Reached through the relay at the network's address too, as One Core's servers are, where it has one.
        let network = self.config.address.clone().map(|address| client::Network { address, token: super::presence::token("network") });
        let endpoint = client::endpoint(key, network.as_ref(), port).await?;
        let address = client::address(&endpoint, network.as_ref())?;
        let _ = self.endpoint.set(endpoint.clone());
        self.join(&endpoint.id().to_string(), &address).await?;
        self.forget_servers();
        let me = self.clone();
        tokio::spawn(async move { me.tell_servers("one/servers", json!({})).await });
        // Set up once it's on the network's list, which the edge asks of what Sign-In's hook asks it, beside its start: a
        // server that stopped for it would never be ready for the network's Cloudflare server to step aside.
        let me = self.clone();
        tokio::spawn(async move {
            match me.set_up().await {
                Ok(Value::String(owner)) => eprintln!("The network is set up: {owner} is its first owner."),
                Ok(_) => eprintln!("The network is set up, with no first owner yet."),
                Err(why) => eprintln!("The network isn't set up, so it's set up at the next start: {why:#}"),
            }
        });
        let me = self.clone();
        tokio::spawn(async move {
            while let Some(incoming) = endpoint.accept().await {
                let me = me.clone();
                tokio::spawn(async move {
                    let Ok(connection) = incoming.await else { return };
                    let from = connection.remote_id();
                    while let Ok((mut send, mut receive)) = connection.accept_bi().await {
                        let me = me.clone();
                        tokio::spawn(async move {
                            let Ok(message) = receive.read_to_end(LIMIT).await else { return };
                            let answer = match serde_json::from_slice::<Value>(&message) {
                                // Taking nothing of it, so the device asks it elsewhere (`client::REFUSED`).
                                Ok(message) if me.refuses(&message) => return drop(send.reset(client::REFUSED)),
                                Ok(message) => me.over_iroh(&from, message).await,
                                Err(e) => Some(super::mcp::error(&Value::Null, -32700, &e.to_string())),
                            };
                            if let Some(answer) = answer {
                                let _ = send.write_all(answer.to_string().as_bytes()).await;
                            }
                            let _ = send.finish();
                        });
                    }
                });
            }
        });
        Ok(address)
    }

    /// This server's endpoint finds its home relay by timing the relay at the network's address (`net_report`), and with
    /// none running then, as when this server was just started because the one running it stopped, has none and looks
    /// again only 20 to 26 s later (`new_re_stun_timer`): a client's first request waited all that. So once the relay
    /// this server was just named to run answers there (cloudflared gives its process no other word that the tunnel
    /// is up), the endpoint is told its network may have changed, which makes it look at once.
    pub(super) fn relay_started(self: &Arc<Self>, address: &str) {
        let (me, ping) = (self.clone(), format!("{}/ping", address.trim_end_matches('/')));
        tokio::spawn(async move {
            let Ok(web) = client::web() else { return };
            while !web.get(&ping).send().await.is_ok_and(|answer| answer.status().is_success()) {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            if let Some(endpoint) = me.endpoint.get() {
                endpoint.network_change().await;
            }
        });
    }

    /// The answer to a message from the run whose key is `from`: what `handle` answers, with what's only asked over
    /// iroh first: a device saying it's watching and what it is.
    async fn over_iroh(self: &Arc<Self>, from: &iroh::PublicKey, mut message: Value) -> Option<Value> {
        let meta = message["params"]["_meta"].clone();
        let device = device(from, &meta);
        message["params"]["_meta"]["device"] = json!(device);
        message["params"]["_meta"]["one/iroh"] = json!(true);
        if let Err(why) = self.whose_request(&mut message).await {
            return message.get("id").map(|id| super::mcp::error(id, -32001, &why));
        }
        // A device that asks anything is in use: the one its person used last is where a function runs for them
        // when nothing says which (`device_for`).
        if let Some(watching) = self.devices.lock().unwrap().get_mut(&device) {
            watching.seen = Instant::now();
        }
        let id = message.get("id").cloned().unwrap_or(Value::Null);
        let method = message["method"].as_str().unwrap_or_default().to_string();
        if super::SERVERS_ASK.contains(&method.as_str()) {
            let answer = match method.as_str() {
                "one/runtime" => self.runtime_for(&from.to_string(), &message["params"]).await,
                "one/servers" => self.servers_changed(&from.to_string()).await,
                "one/deployed" => self.deployed_elsewhere(&from.to_string()).await,
                _ => self.renamed_elsewhere(&from.to_string(), &message["params"]).await,
            };
            return Some(match answer {
                Ok(answer) => super::mcp::reply(&id, answer),
                Err(why) => super::mcp::error(&id, -32000, &why),
            });
        }
        if method != "notifications/one/watch" {
            return self.handle(&message, false).await;
        }
        let who = match self.principal(&message["params"]["_meta"], false) {
            Ok(who) => who,
            Err(why) => return Some(super::mcp::error(&id, -32001, &why)),
        };
        let user = who.actor.clone().unwrap_or_default();
        let params = &message["params"];
        let mut devices = self.devices.lock().unwrap();
        match serde_json::from_value::<EndpointAddr>(params["address"].clone()) {
            Ok(address) => {
                // What it's called and runs on, which it says as it watches, kept for its runs on the relay.
                let text = |key: &str| params[key].as_str().unwrap_or_default().to_string();
                let (name, os) = (text("name"), text("os"));
                self.named.lock().unwrap().insert(device.clone(), (name.clone(), os.clone()));
                let reads = params["reads"]
                    .as_array()
                    .map(|reads| reads.iter().filter_map(|r| r.as_str().map(String::from)).collect());
                devices.insert(device, Watching { user, address, name, os, seen: Instant::now(), reads });
                self.watching.notify_waiters();
            }
            Err(_) => {
                devices.remove(&device);
            }
        }
        Some(super::mcp::reply(&id, json!({})))
    }

    /// What a device function asks of its server (`env.BLOBS`, `env.APPS`, ...), as its person's own request: for the
    /// subject they may ask for (`principal`), its bytes in base64 each way.
    pub(super) async fn platform_for_device(self: &Arc<Self>, who: &Principal, params: &Value) -> Result<Value, String> {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD;
        let app = params["app"].as_str().unwrap_or_default().to_string();
        if self.served(&app).is_none() {
            return Err(format!("There's no app {app} on this network"));
        }
        let body =
            params["body"].as_str().map(|b| b64.decode(b)).transpose().map_err(|e| e.to_string())?.map(Into::into);
        let call = crate::bindings::PlatformCall {
            app,
            subject: who.subject.clone(),
            caller: Some(who.caller.to_string()),
            what: params["what"].as_str().unwrap_or_default().to_string(),
            args: params["args"].clone(),
            body,
        };
        let (value, bytes) = self.given(call).await?;
        Ok(json!({ "value": value, "body": bytes.map(|b| b64.encode(b)) }))
    }

    /// The build of an app that runs for `who`, which a device runs its device functions from (`device::OnDevice`), as
    /// the server runs it, named by its code: its server code by path, in base64, its entry and the bindings each
    /// function names. Its page isn't, as a device draws none.
    pub(super) async fn built_for_device(&self, who: &Principal, params: &Value) -> Result<Value, String> {
        use base64::Engine;
        let app = params["app"].as_str().unwrap_or_default();
        let served = self.served(app).ok_or_else(|| format!("There's no app {app} on this network"))?;
        if self.viewer(who.subject.as_deref()).sees(&served).await.is_none() {
            return Err(format!("There's no app {app} on this network"));
        }
        let key = format!("{}build.zip", super::listed::kept(&served.owner, &served.name, &served.commit).map_err(|e| e.to_string())?);
        let (bucket, builds) = (self.config.bucket.clone(), self.config.work.join("builds"));
        let (name, code) = (served.name.clone(), served.commit.clone());
        let archive = tokio::task::spawn_blocking(move || super::listed::build_archive(&*bucket, &builds, &name, &code, &key))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("{app}'s build isn't kept"))?;
        let built = crate::apps::Built::open(app, &served.commit, &archive, served.folder.clone()).map_err(|e| format!("{e:#}"))?;
        let b64 = base64::engine::general_purpose::STANDARD;
        let files: serde_json::Map<String, Value> = built.files.iter().map(|(path, bytes)| (path.clone(), json!(b64.encode(bytes)))).collect();
        Ok(json!({ "code": served.code, "entry": built.entry, "bindings": built.bindings, "files": files }))
    }

    /// The devices `who` may reach, as `env.DEVICES.list()` lists them: the subject's own, or for one of the network's
    /// owners asking for it, every device.
    pub(super) async fn reachable(&self, who: &Principal) -> Vec<(String, Watching)> {
        let everyone = who.subject.as_deref() == Some("network")
            && who.actor.as_deref().is_some_and(|a| self.config.owners.iter().any(|o| o == a));
        let subject = who.subject.clone().unwrap_or_default();
        self.online(|user| everyone || user == subject).await
    }

    /// Every device that said it's watching this server or has a run on the network's relay that answers its tools,
    /// as One Core's `Server.devices/0` lists them, whose `keep` says of whose it is: a device's app that was running
    /// before this server started says it's watching only once it next asks something. One known only by the relay is
    /// whose the edge says (`whose`), reached at its first run, and online since the edge first listed it.
    async fn online(&self, keep: impl Fn(&str) -> bool) -> Vec<(String, Watching)> {
        let mut online: Vec<(String, Watching)> =
            self.devices.lock().unwrap().iter().map(|(k, w)| (k.clone(), w.clone())).collect();
        let relayed: Vec<(String, String, Instant)> = self
            .runs
            .lock()
            .unwrap()
            .iter()
            .filter(|(device, _)| !online.iter().any(|(o, _)| o == *device))
            .filter_map(|(device, (runs, since))| Some((device.clone(), runs.first()?.clone(), *since)))
            .collect();
        let owners = futures::future::join_all(relayed.iter().map(|(device, ..)| self.whose(device))).await;
        for ((device, run, since), owner) in relayed.into_iter().zip(owners) {
            let (Ok(Value::String(user)), Some(address)) = (owner, self.relayed(&run)) else { continue };
            let (name, os) = self.named.lock().unwrap().get(&device).cloned().unwrap_or_default();
            online.push((device, Watching { user, address, name, os, seen: since, reads: None }));
        }
        online.retain(|(_, w)| keep(&w.user));
        online
    }

    /// Keeps the runs on the network's relay that answer their device's tools, by device, as the edge said them.
    pub(super) fn relay_runs(&self, said: &serde_json::Map<String, Value>) {
        let mut runs = self.runs.lock().unwrap();
        let was = std::mem::take(&mut *runs);
        for (device, listed) in said {
            let listed: Vec<String> = listed.as_array().into_iter().flatten().filter_map(|r| r.as_str().map(String::from)).collect();
            if !listed.is_empty() {
                let since = was.get(device).map_or_else(Instant::now, |(_, since)| *since);
                runs.insert(device.clone(), (listed, since));
            }
        }
    }

    /// Where the run whose key is `run` is reached: through the relay at the network's address.
    fn relayed(&self, run: &str) -> Option<EndpointAddr> {
        let relay: iroh::RelayUrl = self.config.address.as_deref()?.parse().ok()?;
        Some(EndpointAddr::new(run.parse().ok()?).with_relay_url(relay))
    }

    /// `env.DEVICES.list()`: the devices `who` may reach, or with `user`, that person's, which only they and the
    /// network's owners may list.
    pub(super) async fn devices_list(&self, who: &Principal, user: Option<&str>) -> Result<Value, String> {
        let owner = who.actor.as_deref().is_some_and(|a| self.config.owners.iter().any(|o| o == a));
        if let Some(user) = user
            && !owner
            && who.actor.as_deref() != Some(user)
        {
            return Err(json!({ "name": "RefusedError", "message": format!("Only {user} and the network's owners list {user}'s devices.") }).to_string());
        }
        let watching: Vec<(String, Watching)> = match user {
            Some(user) => self.online(|u| u == user).await,
            None => self.reachable(who).await,
        };
        let os = |os: &str| match os {
            "macos" | "ios" | "android" | "linux" | "windows" => os.to_string(),
            _ => "web".to_string(),
        };
        // A person's devices are those that signed in, each saying what it's called, the command that ran it and the
        // kind of machine it runs on (`<user>/devices/<device>`, as One Core's `Builds.said/2` reads them), and those
        // watching now: online where it said so lately.
        let bucket = self.config.bucket.clone();
        let user = user.map(String::from);
        let listed = tokio::task::spawn_blocking(move || {
            use crate::database::bucket::BucketStore;
            let said = |key: &str| -> Value { bucket.read(key).ok().flatten().and_then(|(b, _)| serde_json::from_slice(&b).ok()).unwrap_or_default() };
            let text = |info: &Value, key: &str| info[key].as_str().filter(|v| !v.is_empty()).map_or(Value::Null, |v| json!(v));
            let mut listed: Vec<Value> = watching
                .iter()
                .map(|(id, w)| {
                    let info = said(&format!("{}/devices/{id}", w.user));
                    let name = if w.name.is_empty() { text(&info, "name") } else { json!(w.name) };
                    // A device that didn't say what it runs on, as the One App doesn't, runs on its target's.
                    let target = text(&info, "target");
                    let runs = if w.os.is_empty() { target.as_str().and_then(|t| t.split('-').next()).unwrap_or_default() } else { &w.os };
                    json!({ "id": id, "name": name, "os": os(runs), "online": w.seen.elapsed() < THERE, "command": text(&info, "command"), "target": target })
                })
                .collect();
            if let Some(user) = user {
                for key in bucket.list(&format!("{user}/devices/")).unwrap_or_default() {
                    let id = key.rsplit('/').next().unwrap_or_default().to_string();
                    if watching.iter().any(|(w, _)| *w == id) {
                        continue;
                    }
                    let info = said(&key);
                    // What it runs on is its target's first part (`linux-x86_64`), as `builds` names them.
                    let target = text(&info, "target");
                    let runs = os(target.as_str().and_then(|t| t.split('-').next()).unwrap_or_default());
                    listed.push(json!({ "id": id, "name": text(&info, "name"), "os": runs, "online": false, "command": text(&info, "command"), "target": target }));
                }
            }
            listed
        })
        .await
        .map_err(|e| e.to_string())?;
        Ok(json!(listed))
    }

    /// `env.DEVICES.owner(device)`: the person a device that said it's watching belongs to, or null.
    pub(super) fn device_owner(&self, device: &str) -> Value {
        self.devices.lock().unwrap().get(device).map_or(Value::Null, |w| json!(w.user))
    }

    /// Calls `tool` (`<app>_<function>`) on `device`, for `who`, waiting up to `timeout`: its structured answer, or a
    /// refusal for what it couldn't do, as it said (`{error}` as the old device tools say it, or a failure as
    /// `js/runtime.js` writes one).
    pub(super) async fn device_call(
        &self,
        device: &str,
        tool: &str,
        args: Value,
        who: &Principal,
        timeout: Duration,
    ) -> Result<Value, String> {
        let mut message = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {
                "name": tool,
                "arguments": { "args": args, "subject": who.subject, "caller": who.caller },
                "_meta": { "timeout": timeout.as_millis() as u64 },
            },
        });
        // The code of the app's that the device runs it with, which it asks for once (`one/built`), and which says it's
        // an app's function, not a tool of the device's own program's (`events_switch`).
        let function = self.of(tool).filter(|(s, export)| s.tools().any(|t| t["export"] == export.as_str() && s.on_a_device(t)));
        if let Some((served, _)) = function {
            message["params"]["arguments"]["code"] = json!(served.code);
            message["params"]["_meta"]["one/code"] = json!(served.code);
        }
        // What its person's device signed for the call this is for, which the device checks it against
        // (`client::signed`), as One Core's `Server.signed/1` adds it.
        if who.caller["client"]["signed"].is_object() {
            message["params"]["_meta"]["one/signed"] = who.caller["client"]["signed"].clone();
        }
        // A device that can't be reached is woken by the apps that can (the hook `wake`, as Notifications does by a push)
        // and asked again once it watches, as One Core's `Server.ask_device/3` does.
        let mut asked = self.ask_device(device, who, &message, timeout).await;
        if matches!(asked, Err(Unreached(_))) && self.wake(device).await {
            asked = self.ask_device(device, who, &message, timeout).await;
        }
        let answer = match asked {
            Ok(answer) => answer,
            Err(Unreached(why) | Failed(why)) => return Err(why),
        };
        let refused = |why: String| json!({ "name": "RefusedError", "message": why }).to_string();
        if let Some(error) = answer.get("error") {
            return Err(refused(error["message"].as_str().unwrap_or("the device refused").to_string()));
        }
        let result = &answer["result"];
        let structured = &result["structuredContent"];
        if result["isError"] == true {
            return Err(if structured["name"].is_string() {
                structured.to_string()
            } else {
                refused(result["content"][0]["text"].as_str().unwrap_or("the device refused").to_string())
            });
        }
        if let Some(why) = structured["error"].as_str() {
            return Err(refused(why.to_string()));
        }
        Ok(match structured {
            Value::Null => {
                let text = result["content"][0]["text"].as_str().unwrap_or_default();
                serde_json::from_str(text).unwrap_or(Value::String(text.into()))
            }
            v => v.clone(),
        })
    }

    /// `message` asked of `device`: its answer, or why it couldn't be asked (`Unreached`, which waking it may mend) or
    /// answered (`Failed`).
    async fn ask_device(
        &self,
        device: &str,
        who: &Principal,
        message: &Value,
        timeout: Duration,
    ) -> Result<Value, Asked> {
        let refused = |why: String| json!({ "name": "RefusedError", "message": why }).to_string();
        let Some((_, watching)) = self.reachable(who).await.into_iter().find(|(id, _)| id == device) else {
            return Err(Unreached(refused(format!("{device} isn't a device of yours that's online."))));
        };
        let name = if watching.name.is_empty() { device } else { &watching.name };
        // The run watching this server, then each of the device's runs on the relay, one at a time until one answers,
        // as One Core's `Server.ask_device/3` asks them.
        let watched = self.devices.lock().unwrap().get(device).map(|w| (device.to_string(), w.address.clone()));
        let runs = self.runs.lock().unwrap().get(device).map(|(runs, _)| runs.clone()).unwrap_or_default();
        let runs = runs.into_iter().filter_map(|run| Some((run.clone(), self.relayed(&run)?)));
        let mut unreached = refused(format!("{name} isn't a device of yours that's online."));
        for (key, address) in watched.into_iter().chain(runs) {
            let reached = match self.reach(&key, &address).await {
                Ok(reached) => reached,
                Err(why) => {
                    unreached = refused(why);
                    continue;
                }
            };
            match tokio::time::timeout(timeout, reached.ask(message.to_string().as_bytes(), |_| {})).await {
                Err(_) => return Err(Failed(json!({ "name": "StatusError", "code": "deadline_exceeded", "reason": "DEVICE_DIDNT_ANSWER", "message": format!("{name} didn't answer in time.") }).to_string())),
                Ok(Err(e)) => {
                    self.reached.lock().unwrap().remove(&key);
                    unreached = json!({ "name": "StatusError", "code": "unavailable", "reason": "DEVICE_UNREACHABLE", "message": format!("{name} can't be reached: {e:?}") }).to_string();
                }
                Ok(Ok(answer)) => return serde_json::from_slice(&answer).map_err(|e| Failed(e.to_string())),
            }
        }
        Err(Unreached(unreached))
    }

    /// Has the apps that can wake `device` wake it, and waits for it to say it's watching again: whether it did within
    /// `WAKES`. Housekeeping for the network, which the apps that run for it answer.
    async fn wake(&self, device: &str) -> bool {
        // Subscribed before it's woken, so a device that watches at once isn't missed.
        let watching = self.watching.notified();
        tokio::pin!(watching);
        watching.as_mut().enable();
        let network = Principal {
            actor: None,
            subject: Some("network".into()),
            caller: json!({ "kind": "housekeeping", "permissions": [] }),
        };
        let Ok(woken) = self.hook("collect", "wake", json!({ "device": device }), &network).await else { return false };
        if !woken.as_object().is_some_and(|parts| parts.values().any(|part| part["woken"] == true)) {
            return false;
        }
        let back = async {
            loop {
                // Once it says it's watching, as a woken app does: its runs on the relay may be the ones that didn't answer.
                if self.devices.lock().unwrap().contains_key(device) {
                    return;
                }
                watching.as_mut().await;
                watching.set(self.watching.notified());
                watching.as_mut().enable();
            }
        };
        tokio::time::timeout(WAKES, back).await.is_ok()
    }

    /// A connection to the device or server `key` at `address`: the open one, or a new one.
    pub(super) async fn reach(&self, key: &str, address: &EndpointAddr) -> Result<Arc<Reached>, String> {
        if let Some(open) = self.reached.lock().unwrap().get(key).filter(|r| r.open()) {
            return Ok(open.clone());
        }
        let endpoint: &Endpoint =
            self.endpoint.get().ok_or("this server isn't reached over iroh, so reaches nothing")?;
        let reached = Arc::new(
            Reached::connect(endpoint, address.clone(), CONNECT)
                .await
                .map_err(|e| format!("It can't be reached: {e:?}"))?,
        );
        self.reached.lock().unwrap().insert(key.to_string(), reached.clone());
        Ok(reached)
    }
}
