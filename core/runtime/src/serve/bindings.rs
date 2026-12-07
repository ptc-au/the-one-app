//! What a server gives the ops apps beyond `platform`'s: its environment's names, the app's container (`env.CONTAINER`),
//! its telemetry (`env.TELEMETRY`), the push services (`env.PUSH`), whose a device is (`env.DEVICES.owner`), which
//! server the edge names active (`env.NETWORK.active`), and deploying an app from a repo (`env.APPS.deploy`).
use super::{Principal, Server};
use crate::bindings::{PlatformAnswer, PlatformCall, container::Containers, edge, push, telemetry};
use crate::database::bucket::BucketStore;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

/// What this server holds for these bindings.
pub struct Held {
    pub containers: Containers,
    /// Who reaches what, as kept (`reach`).
    pub reach: super::reach::Kept,
    /// The network's edge key and its signed X-Wing key, cached once read (`/encryption/keys/edge`).
    pub edge: std::sync::Mutex<Option<(String, String)>>,
    /// The tasks it's running (`tasks`).
    pub tasks: super::tasks::Tasks,
    /// What the network's edge was last told of who's subscribed to the alerts (`subscribed`).
    pub told: std::sync::Mutex<Option<String>>,
}

impl Held {
    pub fn new(key: &str, bucket: Arc<crate::database::bucket::S3Bucket>) -> Self {
        Self {
            containers: Containers::new(key, bucket),
            reach: Default::default(),
            edge: Default::default(),
            tasks: Default::default(),
            told: Default::default(),
        }
    }
}

/// The bindings this module answers.
pub fn answers(what: &str) -> bool {
    ["container.", "telemetry.", "push.", "webhooks."].iter().any(|p| what.starts_with(p))
        || ["notify.send", "events.emit", "events.subscribed"].contains(&what)
        || ["network.active", "network.firstOwner", "network.setOwner", "permissions.transferHooked", "core.ownsNamespace", "network.program", "devices.owner", "apps.deploy"].contains(&what)
}

/// The network's own housekeeping, which a moment no person asked for is hooked as.
fn housekeeping() -> Principal {
    Principal { actor: None, subject: Some("network".into()), caller: json!({ "kind": "housekeeping", "permissions": [] }) }
}

pub(super) fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}


/// How long whose a device is, as the edge said, is taken as said (`whose`).
const OWNER_KEPT: std::time::Duration = std::time::Duration::from_secs(300);

impl Server {
    pub(super) async fn bindings(self: &Arc<Self>, call: &PlatformCall, who: &Principal) -> PlatformAnswer {
        let args = &call.args;
        let text = |k: &str| args[k].as_str().unwrap_or_default();
        let answer = match call.what.as_str() {
            "network.active" => match &*self.active.lock().unwrap() {
                Some((key, epoch)) => json!({ "key": key, "epoch": epoch }),
                None => Value::Null,
            },
            "devices.owner" => self.whose(text("device")).await?,
            "apps.deploy" => {
                self.deploy_tool(text("name"), &json!({ "from": args["from"], "new": true }), who).await?;
                Value::Null
            }
            "network.firstOwner" => self.network_owner().await?,
            // What Permissions on Workers asks of this server: the edge's owners, which it tells on the person's own signature,
            // and whether an app says what it made may move (`core/edge/permissions/tools.ts`).
            "network.setOwner" => {
                let mut by = who.clone();
                if args["signed"].is_object() {
                    by.caller["client"]["signed"] = args["signed"].clone();
                }
                self.set_owner(text("change"), text("owner"), &by).await?;
                Value::Null
            }
            "core.ownsNamespace" => json!(super::tools::owns_namespace(text("name"))),
            "permissions.transferHooked" => json!(self.transfer_hooked(text("app"), text("owner")).await),
            "network.program" => self.network_program().await?,
            "container.start" => {
                let served = self.served(&call.app).ok_or_else(|| format!("{} isn't served here", call.app))?;
                let env: BTreeMap<String, String> = args["env"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .map(|(k, v)| (k.clone(), v.as_str().map_or_else(|| v.to_string(), String::from)))
                    .collect();
                let folder = served.folder.clone();
                let (memory, idle) = (args["memory"].as_u64(), args["idle"].as_u64());
                let url = self
                    .held
                    .containers
                    .start(&call.app, &folder, text("path"), env, memory, idle)
                    .await
                    .map_err(|why| {
                        json!({ "name": "StatusError", "code": "UNAVAILABLE", "reason": "CONTAINER", "message": why })
                            .to_string()
                    })?;
                json!({ "url": url })
            }
            "container.stop" => {
                self.held.containers.stop(&call.app, text("path")).await?;
                Value::Null
            }
            "telemetry.record" => {
                let records = args["records"].as_array().cloned().unwrap_or_default();
                let over = args["attributes"].as_object().cloned().unwrap_or_default();
                self.export(&records, &over).await?;
                Value::Null
            }
            "telemetry.query" => {
                return Err(refused("Telemetry queries run on Workers via Cloudflare Basin SQL, not on a server"));
            }
            "push.xWing" => push::x_wing(text("key"), text("signed")),
            "push.send" => {
                let address = self.config.address.as_deref().ok_or_else(|| refused("This network has no address"))?;
                let secret = self.secret().map_err(refused)?;
                let devices = args["devices"].as_array().cloned().unwrap_or_default();
                push::send(&devices, &args["notification"], address, &secret, self.first_owner())
                    .await
                    .map_err(refused)?
            }
            // What an app tells a person, through Notifications' `send`, as the app that sends it.
            "notify.send" => {
                let asked = json!({ "title": args["title"], "text": args["body"], "to": args["subject"] });
                let asked: serde_json::Map<String, Value> = asked
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter(|(_, v)| !v.is_null())
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                let mut who = who.clone();
                if matches!(who.caller["kind"].as_str(), Some("person" | "housekeeping")) {
                    who.caller["app"] = json!(call.app);
                }
                self.apps_call("notifications", "send", Value::Object(asked), &who).await?;
                Value::Null
            }
            // An app's event, `<app>.<event>`, to the apps that subscribe to it here (`onEvent`).
            "events.emit" => {
                let who = self.for_subject(who, args["subject"].as_str()).await?;
                self.emitted(&call.app, text("event"), &args["payload"], args["idempotencyKey"].as_str(), &who).await?;
                Value::Null
            }
            "events.subscribed" => {
                self.subscribed(&call.app, text("event"), who).await?;
                Value::Null
            }
            "webhooks.create" => self.webhook(&call.app, text("name"), who).await?,
            "webhooks.delete" => {
                self.unhook(&call.app, text("name"), who).await?;
                Value::Null
            }
            what => return Err(format!("this server has no {what}")),
        };
        Ok((answer, None))
    }

    /// This server's key, kept in its work folder as its endpoint's (`iroh`), which it signs what it asks the edge with.
    pub(super) fn secret(&self) -> Result<::iroh::SecretKey, String> {
        client::key(&self.config.work.join("key")).map_err(|e| format!("{e:#}"))
    }

    fn first_owner(&self) -> &str {
        self.config.owners.first().map_or("network", String::as_str)
    }

    /// Forwards what a client said it measured of itself (`notifications/one/measured`) over direct iroh to the edge's
    /// telemetry pipeline, stamped with who `by` and the `device` its request proved it is.
    pub(super) async fn measured(&self, by: &str, device: Option<&str>, params: &Value) {
        let wrap = |v: &Value| if v.is_array() { v.clone() } else { json!([v]) };
        let Some(otlp) = params.get("otlp").filter(|o| !o.is_null()).map(wrap) else {
            if let Some(records) = params.get("records").and_then(Value::as_array) {
                let mut over = serde_json::Map::new();
                if let Some(d) = device {
                    over.insert("one.device".into(), json!(d));
                }
                let owner_prefix = by.split('/').take(2).collect::<Vec<_>>().join("/");
                let owner = if owner_prefix.starts_with("users/") || owner_prefix.starts_with("groups/") {
                    owner_prefix
                } else if by == "network" || by.starts_with("network/") {
                    "network".into()
                } else {
                    "link".into()
                };
                over.insert("one.for".into(), json!(owner));
                let _ = self.export(records, &over).await;
            }
            return;
        };
        // Forward direct-iroh client OTLP batches to the edge's telemetry pipeline with verified owner + device.
        if let (Some(address), Ok(secret)) = (self.config.address.clone(), self.secret()) {
            let owner_prefix = by.split('/').take(2).collect::<Vec<_>>().join("/");
            let owner = if owner_prefix.starts_with("users/") || owner_prefix.starts_with("groups/") {
                owner_prefix
            } else if by == "network" || by.starts_with("network/") {
                "network".into()
            } else {
                "link".into()
            };
            let payload = json!({ "otlp": otlp, "owner": owner, "device": device }).to_string();
            let first = self.first_owner().to_string();
            tokio::spawn(async move {
                let _ = edge::ask(&address, "/telemetry/ingest", payload, &secret, &first).await;
            });
        }
    }

    /// Sends server telemetry records to the edge's Basin Pipelines ingest endpoint (`/telemetry/ingest`).
    pub(super) async fn export(&self, records: &[Value], over: &serde_json::Map<String, Value>) -> Result<(), String> {
        let now =
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos() as u64;
        let random = |b: &mut [u8]| getrandom::fill(b).expect("the OS has randomness");
        let key = &self.config.key;
        let name = self.read_json(&format!("servers/{key}/name"));
        let name = name.as_str().map_or_else(|| key.chars().take(8).collect(), String::from);
        let server = telemetry::Server { key, name: &name, build: &self.build_name() };
        if let (Some(address), Ok(secret), Some(batch)) =
            (self.config.address.clone(), self.secret(), telemetry::json_batch(records, over, &server, now, random))
        {
            let owner = self.first_owner().to_string();
            tokio::spawn(async move {
                let _ = edge::ask(&address, "/telemetry/ingest", batch.to_string(), &secret, &owner).await;
            });
        }
        Ok(())
    }

    /// `env.DEVICES.owner`: the person a device belongs to: whose it proved it is as it said it's watching, or, for
    /// one that isn't (a phone asleep, to be woken), as the network's edge, where people sign in, says
    /// `null` for a key that's nobody's device.
    pub(super) async fn whose(&self, device: &str) -> Result<Value, String> {
        let watching = self.device_owner(device);
        if !watching.is_null() {
            return Ok(watching);
        }
        if device.len() != 64 || !device.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(Value::Null);
        }
        // Kept for as long as One Core keeps it, so a call asks the edge nothing, and
        // works on while the edge is deployed.
        if let Some((user, _)) = self.owners.lock().unwrap().get(device).filter(|(_, at)| at.elapsed() < OWNER_KEPT) {
            return Ok(json!(user));
        }
        let address = self
            .config
            .address
            .as_deref()
            .ok_or_else(|| refused("People sign in at a network's address, and this network has none."))?;
        let body = json!({ "ask": "whose", "device": device }).to_string();
        // A call waits on this, so it has as long as One Core gives it: the edge answers
        // in about a hundredth of that.
        let secret = self.secret().map_err(refused)?;
        let asked = edge::ask(address, "/sign-in/ask", body, &secret, self.first_owner());
        let (status, answer) = tokio::time::timeout(std::time::Duration::from_secs(2), asked)
            .await
            .map_err(|_| format!("{address} didn't answer in time"))??;
        if status != 200 {
            return Err(edge::refusal(status, &answer));
        }
        if let Some(why) = answer["error"].as_str() {
            return Err(why.into());
        }
        let who = answer["who"].as_str().filter(|w| w.starts_with("users/"));
        let mut owners = self.owners.lock().unwrap();
        match who {
            Some(who) => owners.insert(device.to_string(), (who.to_string(), std::time::Instant::now())),
            None => owners.remove(device),
        };
        Ok(who.map_or(Value::Null, |w| json!(w)))
    }
}

impl Server {
    /// Whether the app `subject` deploys from `source` runs trusted, with its server's full access:
    /// trust is by source, as a person trusts what comes from their own
    /// network. An app of a git repo of this network is trusted, and so is one for the network or a group, which only
    /// an owner deploys. Any other, someone's own from outside, runs behind the wall.
    pub(super) async fn trusted(&self, source: &str, subject: &str) -> Result<bool, String> {
        let repo =
            regex::Regex::new(r"^[a-z][a-z0-9+.-]*::((?:users/[^/]+|groups/[^/]+|network)/made/git-repos/[^/]+)$")
                .expect("a pattern")
                .captures(source)
                .map(|c| format!("{}/repo.json", &c[1]));
        let bucket = self.config.bucket.clone();
        let ours = match repo {
            Some(key) => tokio::task::spawn_blocking(move || bucket.read(&key).map(|r| r.is_some()))
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?,
            None => false,
        };
        Ok(ours || subject == "network" || subject.starts_with("groups/"))
    }
}

/// What a webhook's address leads to: whose it is, the app and its `webhook` of that name.
#[derive(serde::Serialize, serde::Deserialize)]
struct Hooked {
    owner: String,
    app: String,
    name: String,
}

impl Server {
    /// The bucket's key of what a webhook's token leads to, and of its token by whose it is and its name.
    fn hooked_key(token: &str) -> String {
        format!("webhooks/tokens/{token}")
    }

    fn named_key(owner: &str, app: &str, name: &str) -> String {
        format!("webhooks/named/{owner}/{app}/{name}")
    }

    /// `env.WEBHOOKS.create`: the address outside services post to, which the app's `webhook` named `name` answers
    /// for whose the app's own things are (`owner_of`): `<address>/webhooks/<owner>/<app>/<token>`, the same each time
    /// it's asked.
    async fn webhook(&self, app: &str, name: &str, who: &Principal) -> Result<Value, String> {
        let address = self
            .config
            .address
            .as_deref()
            .ok_or_else(|| refused("This network has no address for a webhook to be at"))?;
        let owner = self.owner_of(app, who.subject.as_deref());
        let bucket = self.config.bucket.clone();
        let (prefix, named) = (self.config.prefix.clone(), Self::named_key(&owner, app, name));
        let found = bucket.read(&format!("{prefix}{named}")).map_err(|e| e.to_string())?;
        let token = match found {
            Some((bytes, _)) => String::from_utf8_lossy(&bytes).to_string(),
            None => {
                let mut random = [0u8; 16];
                getrandom::fill(&mut random).expect("the OS has randomness");
                let token = hex::encode(random);
                let hooked = Hooked { owner: owner.clone(), app: app.into(), name: name.into() };
                let at = format!("{prefix}{}", Self::hooked_key(&token));
                bucket
                    .write(&at, &serde_json::to_vec(&hooked).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?;
                bucket.write(&format!("{prefix}{named}"), token.as_bytes()).map_err(|e| e.to_string())?;
                token
            }
        };
        Ok(json!({ "url": format!("{address}/webhooks/{owner}/{app}/{token}") }))
    }

    /// `env.WEBHOOKS.delete`: the webhook's address leads nowhere from now on.
    async fn unhook(&self, app: &str, name: &str, who: &Principal) -> Result<(), String> {
        let owner = self.owner_of(app, who.subject.as_deref());
        let (bucket, prefix) = (self.config.bucket.clone(), self.config.prefix.clone());
        let named = format!("{prefix}{}", Self::named_key(&owner, app, name));
        if let Some((token, _)) = bucket.read(&named).map_err(|e| e.to_string())? {
            bucket
                .remove(&format!("{prefix}{}", Self::hooked_key(&String::from_utf8_lossy(&token))))
                .map_err(|e| e.to_string())?;
            bucket.remove(&named).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// A request at a webhook's address, `/webhooks/<owner>/<app>/<token>`: answered by the app's `webhook` of the
    /// name its token was made for, for whoever it's for, with nobody signed in. Its status, headers and body.
    pub async fn webhooked(&self, path: &str, method: &str, headers: Value, body: Vec<u8>) -> (u16, Value, Vec<u8>) {
        let token = path.rsplit('/').next().unwrap_or_default();
        let at = format!("{}{}", self.config.prefix, Self::hooked_key(token));
        let hooked: Option<Hooked> =
            self.config.bucket.read(&at).ok().flatten().and_then(|(b, _)| serde_json::from_slice(&b).ok());
        let Some(hooked) = hooked.filter(|h| path == format!("/webhooks/{}/{}/{token}", h.owner, h.app)) else {
            return (404, json!({}), b"There's no webhook at this address".to_vec());
        };
        let export = self.served(&hooked.app).and_then(|s| {
            let triggers = s.described["triggers"].as_array()?.clone();
            triggers.iter().find(|t| t["kind"] == "webhook" && t["name"] == hooked.name.as_str())?["export"]
                .as_str()
                .map(String::from)
        });
        let Some(export) = export else {
            return (404, json!({}), format!("{} has no webhook {}", hooked.app, hooked.name).into_bytes());
        };
        let caller = if hooked.owner.starts_with("users/") {
            json!({ "kind": "person", "user": hooked.owner })
        } else {
            json!({ "kind": "housekeeping", "permissions": [] })
        };
        let url = format!("{}{path}", self.config.address.as_deref().unwrap_or_default());
        let request =
            json!({ "url": url, "method": method, "headers": headers, "body": String::from_utf8_lossy(&body) });
        let (_task, answer) = self.invoke(&hooked.app, &export, &request, Some(&hooked.owner), Some(&caller));
        match answer.await {
            Ok(r) => {
                let body = base64::Engine::decode(
                    &base64::engine::general_purpose::STANDARD,
                    r["$response"]["base64"].as_str().unwrap_or_default(),
                );
                (
                    r["$response"]["status"].as_u64().unwrap_or(200) as u16,
                    r["$response"]["headers"].clone(),
                    body.unwrap_or_default(),
                )
            }
            Err(why) => (500, json!({}), why.into_bytes()),
        }
    }
}

/// Moves every blob under `from` to the same name under `to`, then removes it from `from`:
/// one already at `to` is left if it's the same (a move cut short, finished), and stops it, removing nothing, if it isn't.
pub(super) fn moved(bucket: &dyn BucketStore, from: &str, to: &str) -> Result<(), String> {
    let blobs = bucket.list(from).map_err(|e| e.to_string())?;
    for blob in &blobs {
        let at = format!("{to}{}", &blob[from.len()..]);
        let Some((data, _)) = bucket.read(blob).map_err(|e| e.to_string())? else { continue };
        if let crate::database::bucket::WriteStatus::Exists =
            bucket.write_if_absent(&at, &data).map_err(|e| e.to_string())?
        {
            if bucket.read(&at).map_err(|e| e.to_string())?.is_some_and(|(there, _)| there != data) {
                return Err(format!("{at} is there already, and isn't the same"));
            }
        }
    }
    blobs.iter().try_for_each(|b| bucket.remove(b)).map_err(|e| e.to_string())
}

impl Server {
    /// `env.NETWORK.firstOwner()`: as the bucket's `network/owner` says now, which One Core writes as the network's first
    /// owner is set.
    pub(super) async fn network_owner(&self) -> Result<Value, String> {
        let bucket = self.config.bucket.clone();
        let read = tokio::task::spawn_blocking(move || bucket.read("network/owner"))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        Ok(read
            .map(|(who, _)| String::from_utf8_lossy(&who).to_string())
            .filter(|w| w.starts_with("users/"))
            .map_or(Value::Null, Value::String))
    }

    /// `env.NETWORK.program()`: what the network's own program is run as (`one`, or e.g. `ptc`), from Software Update's
    /// installers (`<command>.exe` or `<command>-linux.run`), or `one` where it has none of its own.
    async fn network_program(&self) -> Result<Value, String> {
        let Some(app) = self.served("software-update") else { return Ok(json!("one")) };
        let Ok(answer) = self.call(&app, "installers", json!({}), &housekeeping(), true).await else {
            return Ok(json!("one"));
        };
        for installer in answer["installers"].as_array().into_iter().flatten() {
            let (Some(platform), Some(name)) = (installer["platform"].as_str(), installer["name"].as_str()) else {
                continue;
            };
            if platform == "windows-program" {
                return Ok(json!(name.rsplit_once('.').map_or(name, |(stem, _)| stem)));
            }
            if platform == "linux" {
                return Ok(json!(name.strip_suffix("-linux.run").unwrap_or(name)));
            }
        }
        Ok(json!("one"))
    }

    /// Tells the network's edge `owner` is added or removed, as the call's caller asked, with
    /// what their device signed where it signed the call; nothing without an address.
    pub(super) async fn set_owner(&self, change: &str, owner: &str, who: &Principal) -> Result<(), String> {
        let Some(address) = self.config.address.as_deref() else { return Ok(()) };
        if !["add", "remove"].contains(&change) {
            return Err(refused(format!("{change} isn't add or remove")));
        }
        let asker = who.actor.clone().or(who.subject.clone());
        let mut asked = json!({ "ask": format!("{change}_owner"), "who": asker, "owner": owner });
        if who.caller["client"]["signed"].is_object() {
            asked["signed"] = who.caller["client"]["signed"].clone();
            asked["asker"] = json!(asker);
        }
        let (status, answer) =
            edge::ask(address, "/sign-in/ask", asked.to_string(), &self.secret().map_err(refused)?, self.first_owner())
                .await?;
        match answer["error"].as_str() {
            Some(why) => Err(refused(why)),
            None if status == 200 => Ok(()),
            None => Err(edge::refusal(status, &answer)),
        }
    }
}
