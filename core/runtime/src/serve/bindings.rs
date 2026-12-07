//! What a server gives the ops apps beyond `platform`'s: its runtime's view of the calls (`env.RUNTIME`), its
//! environment's names, the app's container (`env.CONTAINER`), its telemetry (`env.TELEMETRY`), the push services
//! (`env.PUSH`), whose a device is (`env.DEVICES.owner`), which server the edge names active (`env.NETWORK.active`), and
//! deploying an app from a repo (`env.APPS.deploy`).
use super::{Principal, Server};
use crate::bindings::{
    PlatformAnswer, PlatformCall, container::Containers, duckdb, edge, program, push, runtime::Observe, telemetry,
};
use crate::database::bucket::BucketStore;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

/// What this server holds for these bindings.
pub struct Held {
    pub observe: Arc<Observe>,
    pub containers: Containers,
    pub programs: program::Programs,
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
            observe: Arc::default(),
            containers: Containers::new(key, bucket),
            programs: Default::default(),
            reach: Default::default(),
            edge: Default::default(),
            tasks: Default::default(),
            told: Default::default(),
        }
    }
}

/// The bindings this module answers.
pub fn answers(what: &str) -> bool {
    ["runtime.", "container.", "telemetry.", "push.", "program.", "webhooks."].iter().any(|p| what.starts_with(p))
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
        let number = |k: &str, or: u64| args[k].as_u64().unwrap_or(or);
        let observe = &self.held.observe;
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
            "runtime.app" => self.runtime_app(text("name")),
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
            "runtime.wall" if self.here(&args["server"]) => {
                json!({ "server": self.config.key, "lacks": crate::untrusted::lacks() })
            }
            what if what.starts_with("runtime.") && !self.here(&args["server"]) => {
                return self.elsewhere(call, who).await;
            }
            "runtime.isolates" => {
                let heaps = self.node.heaps().await;
                let (app, subject) = (text("app"), text("subject"));
                let databases = self.databases(app, subject);
                let found = observe.isolates(app, subject, text("sort"), number("top", 20) as usize, &heaps, databases);
                self.on_server(found)
            }
            "runtime.follow" => {
                let (minutes, lines, wait) =
                    (number("minutes", 10), number("lines", 1000) as usize, number("wait", 10));
                let stop = args["stop"] == true;
                let found =
                    observe.follow(text("app"), text("subject"), text("follower"), minutes, lines, wait, stop).await;
                self.on_server(found)
            }
            "runtime.trace" => {
                if !["server/index.ts", "server/index"].contains(&text("module")) {
                    let why = format!(
                        "{} isn't a module the runtime calls by name: an app runs as one bundle of its server/index.ts, so only that module's exported functions are traced",
                        text("module")
                    );
                    return Err(refused(why));
                }
                let found = observe
                    .trace(
                        text("app"),
                        text("subject"),
                        args["function"].as_str(),
                        number("calls", 10) as u32,
                        number("seconds", 20),
                    )
                    .await;
                self.on_server(found.map_err(refused)?)
            }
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
                let sql = text("sql").to_string();
                duckdb::query(self.config.work.clone(), self.config.bucket.clone(), sql).await.map_err(refused)?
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
            what if what.starts_with("program.") => {
                std::fs::create_dir_all(self.config.work.join("apps").join(&call.app)).map_err(|e| e.to_string())?;
                return self.held.programs.answer(call).await;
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

    /// Whether `server` (a name or key, or none) is this one.
    fn here(&self, server: &Value) -> bool {
        server.as_str().is_none_or(|s| s == self.config.key)
    }

    fn on_server(&self, mut found: Value) -> Value {
        found["server"] = json!(self.config.key);
        found
    }

    /// This server's key, kept in its work folder as its endpoint's (`iroh`), which it signs what it asks the edge with.
    pub(super) fn secret(&self) -> Result<::iroh::SecretKey, String> {
        client::key(&self.config.work.join("key")).map_err(|e| format!("{e:#}"))
    }

    /// `env.RUNTIME.app`: the app of that name this server serves, one of a name whoever's it is.
    fn runtime_app(&self, name: &str) -> Value {
        let Some(app) = self.served(name) else { return Value::Null };
        json!({
            "artifact": format!("{}/apps/{name}", app.owner),
            "build": format!("{}.1", app.commit),
            "trusted": app.untrusted.is_none(),
            "sensitive": app.described["app"]["sensitive"] == true,
        })
    }

    /// The databases of `app` this server holds for `subject`, by the file each is kept in.
    fn databases(&self, app: &str, subject: &str) -> Vec<Value> {
        self.actors
            .held()
            .into_iter()
            .filter(|id| id.app == app && id.key.trim_end_matches('/') == subject)
            .map(|id| {
                let folder =
                    self.actors.data_dir.join(format!("{}_{}", id.key.trim_end_matches('/').replace('/', "_"), id.app));
                let size = std::fs::read_dir(&folder)
                    .into_iter()
                    .flatten()
                    .flatten()
                    .filter_map(|e| e.metadata().ok())
                    .map(|m| m.len())
                    .sum::<u64>();
                json!({ "subject": subject, "holder": self.config.key, "size": size })
            })
            .collect()
    }

    fn first_owner(&self) -> &str {
        self.config.owners.first().map_or("network", String::as_str)
    }

    /// Tells the apps that observe `measured` what a client said it measured of itself (`notifications/one/measured`),
    /// with who `by` and the `device` its request proved it is.
    pub(super) async fn measured(&self, by: &str, device: Option<&str>, params: &Value) {
        let wrap = |v: &Value| if v.is_array() { v.clone() } else { json!([v]) };
        let mut about = match params.get("otlp").filter(|o| !o.is_null()) {
            Some(otlp) => json!({ "otlp": wrap(otlp) }),
            None => json!({ "records": wrap(&params["records"]) }),
        };
        about["device"] = json!(device);
        about["who"] = json!(by);
        // Forward direct-iroh client OTLP batches to the edge's telemetry pipeline with verified owner + device.
        if let (Some(address), Ok(secret), Some(otlp)) = (self.config.address.clone(), self.secret(), about.get("otlp").cloned()) {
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
        // Lost where no app hears it, as telemetry about that would come here.
        let _ = self.hook("observe", "measured", about, &housekeeping()).await;
    }

    /// Tells the apps that observe `exported` what `records` make, as `env.TELEMETRY.record` does.
    pub(super) async fn export(&self, records: &[Value], over: &serde_json::Map<String, Value>) -> Result<(), String> {
        let now =
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos() as u64;
        let random = |b: &mut [u8]| getrandom::fill(b).expect("the OS has randomness");
        let housekeeping = housekeeping();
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
        for exported in telemetry::exported(records, over, &server, now, random) {
            self.hook("observe", "exported", exported, &housekeeping).await?;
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

impl Server {
    /// What another of the network's servers' runtime answers (`env.RUNTIME` naming `server`), asked over iroh
    /// (`one/runtime`) as this call's.
    async fn elsewhere(&self, call: &PlatformCall, who: &Principal) -> PlatformAnswer {
        let key = call.args["server"].as_str().unwrap_or_default().to_string();
        let bucket = self.config.bucket.clone();
        let at = key.clone();
        let address = tokio::task::spawn_blocking(move || {
            let read = |k: &str| bucket.read(k).ok().flatten().map(|(b, _)| b);
            let listed: Vec<String> =
                read("network/servers").and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
            listed
                .contains(&at)
                .then(|| read(&format!("servers/{at}/address")))
                .flatten()
                .and_then(|b| serde_json::from_slice::<::iroh::EndpointAddr>(&b).ok())
        })
        .await
        .map_err(|e| e.to_string())?;
        let Some(address) = address else { return Err(refused(format!("{key} isn't one of the network's servers"))) };
        let reached = self.reach(&key, &address).await.map_err(refused)?;
        let message = json!({
            "jsonrpc": "2.0", "id": 1, "method": "one/runtime",
            "params": { "app": call.app, "what": call.what, "args": call.args, "_meta": { "actor": who.actor, "subject": who.subject } },
        });
        let answer = reached
            .ask(message.to_string().as_bytes(), |_| {})
            .await
            .map_err(|e| refused(format!("{key} can't be reached: {e:?}")))?;
        let answer: Value = serde_json::from_slice(&answer).map_err(|e| e.to_string())?;
        match answer["error"]["message"].as_str() {
            Some(why) => Err(refused(format!("{key} didn't answer: {why}"))),
            None => Ok((answer["result"].clone(), None)),
        }
    }

    /// `one/runtime` from another of the network's servers, `from`: what this runtime answers its `env.RUNTIME`.
    pub(super) async fn runtime_for(self: &Arc<Self>, from: &str, params: &Value) -> Result<Value, String> {
        let bucket = self.config.bucket.clone();
        let listed = tokio::task::spawn_blocking(move || bucket.read("network/servers").ok().flatten())
            .await
            .map_err(|e| e.to_string())?
            .and_then(|(b, _)| serde_json::from_slice::<Vec<String>>(&b).ok())
            .unwrap_or_default();
        if !listed.iter().any(|k| k == from) {
            return Err("Only the network's servers ask what its runtime runs".into());
        }
        let what = params["what"].as_str().unwrap_or_default();
        if !what.starts_with("runtime.") {
            return Err(format!("{what} isn't asked of another server"));
        }
        let meta = &params["_meta"];
        let who = Principal {
            actor: meta["actor"].as_str().map(String::from),
            subject: meta["subject"].as_str().map(String::from),
            caller: json!({ "kind": "housekeeping", "permissions": [] }),
        };
        let mut args = params["args"].clone();
        args["server"] = Value::Null;
        let call = PlatformCall {
            app: params["app"].as_str().unwrap_or_default().into(),
            subject: who.subject.clone(),
            caller: None,
            what: what.into(),
            args,
            body: None,
        };
        self.bindings(&call, &who).await.map(|(value, _)| value)
    }
}
