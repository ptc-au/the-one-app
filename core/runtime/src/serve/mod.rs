//! A server of apps on the runtime: it loads each app's `v8/` folder at a commit (`apps`), runs its code on a
//! `Node`, and answers MCP's JSON-RPC as One Core's server does (`mcp`), at the address the network's edge forwards
//! a client's request to (`POST /server/call`, as `core/edge/mcp/origin.ts` sends it) and at `POST /mcp` for an agent.
//! Every call carries its caller and subject, which a request says in `_meta`.
pub mod bindings;
pub mod code;
pub mod core_apps;
pub mod builds;
pub mod daemon;
pub mod deploy;
pub mod device;
pub mod encryption;
pub mod events;
pub mod execute;
pub mod images;
pub mod iroh;
pub mod library;
pub mod listen;
pub mod listed;
#[cfg(target_os = "linux")]
pub mod watchdog;
pub mod visible;
pub mod network;
pub mod permissions;
pub mod platform;
pub mod presence;
pub mod reach;
pub mod renames;
pub mod resources;
pub mod search;
pub mod security;
pub mod servers;
pub mod skills;
pub mod soft_delete;
pub mod sweep;
pub mod tasks;
pub mod timer;
pub mod tools;
pub mod tunnel;
pub mod vault;
pub mod workers;
pub mod writes;

use crate::apps::{Built, Route};
use crate::mcp;
use crate::node::Node;
use anyhow::{Context, Result};
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock, RwLock, Weak};

/// What a server is started with.
pub struct Config {
    /// Where builds are made and databases' copies kept.
    pub work: PathBuf,
    /// `TUNNEL_TOKEN`: a request at `/server/call` carries `one-origin`, a hash of it, as the edge's do.
    pub origin_token: Option<String>,
    /// A network being built: a request may say which user it acts as (`_meta.as`).
    pub development: bool,
    /// The network's owners, `users/<name>`.
    pub owners: Vec<String>,
    /// The person a new network is set up for as its first server starts, `users/<name>` (`set_up`).
    pub first_owner: Option<String>,
    /// The apps a network being built is set up with: a checkout's `apps/`, each folder of which is deployed for the
    /// network as it is. Otherwise they're the core's repo's at this server's build (`update_core_apps`).
    pub apps: Option<PathBuf>,
    /// The network's public address, as `env.NETWORK.address`.
    pub address: Option<String>,
    /// This server's key (the public half of its work folder's `key`), as the network's list of servers names it.
    pub key: String,
    /// The network's bucket, under the prefix this server keeps its data in.
    pub bucket: Arc<crate::database::bucket::S3Bucket>,
    pub prefix: String,
    /// Where an outside service's address leads, in a network being built (`tooling/emulate`): its `outside.json`.
    pub outside: BTreeMap<String, String>,
    /// What this server's machine is called, as the network's list of servers names it.
    pub name: String,
    pub threads: usize,
    /// The runtime's child binary (`isolate`), which an untrusted app's process runs.
    pub isolate: PathBuf,
}

/// An app this server serves: its version's manifest, tools and triggers (`describe` in `js/runtime.js`), its
/// screens, and its code's id, which its files are served under (`ui://<app>/<code>/<path>`).
pub struct Served {
    pub name: String,
    /// Whose it is, as its listing says: `users/<name>`, `groups/<name>` or `network`. It runs for the network, or for
    /// whoever sees it as theirs (`visible`).
    pub owner: String,
    pub code: String,
    pub described: Value,
    pub routes: Vec<Route>,
    /// The bindings each function names on its `env`, by its export, which say where it runs.
    pub bindings: BTreeMap<String, Vec<String>>,
    pub folder: PathBuf,
    /// Its screens' page, built: what's under `client/` of its files.
    pub client: Option<PathBuf>,
    /// The commit it was built at, and where it was deployed from (`DeploySource`), or null for one the server was
    /// started with.
    pub commit: String,
    pub from: Value,
    /// Its process, where it's untrusted: its own isolate behind the wall, which its calls go to. A trusted app has
    /// none and runs on the server's threads.
    pub untrusted: Option<crate::untrusted::Untrusted>,
    /// What `resources/list` says of its page and the files it loads, made the first time it's listed and kept for
    /// this version, as they never change (`Server::resources`): each file was read and hashed for every listing.
    pub listed: std::sync::OnceLock<Vec<Value>>,
    /// Whether the repo of this network's Git Repos it was deployed from is there, once found (`visible`): it was
    /// read from the bucket for each request.
    pub repo: tokio::sync::OnceCell<bool>,
}

impl Served {
    pub fn tools(&self) -> impl Iterator<Item = &Value> {
        self.described["tools"].as_array().into_iter().flatten()
    }

    /// The query or mutation that `tool` (after `<app>_`) names.
    pub fn tool(&self, tool: &str) -> Option<&Value> {
        self.tools().find(|t| t["name"].as_str().or(t["export"].as_str()) == Some(tool))
    }

    pub fn route(&self, tool: &str) -> Option<&Route> {
        self.routes.iter().find(|r| r.tool() == tool)
    }

    /// The widget a query (by the name it's listed under) draws: its name and sizes, as a Home Screen card has them.
    pub fn widget(&self, tool: &str) -> Option<Value> {
        let export = self.tool(tool)?["export"].as_str()?;
        let widget = self.described["app"]["widgets"].as_array()?.iter().find(|w| w["query"] == export)?;
        let name = widget.get("name").unwrap_or(&self.described["app"]["title"]);
        Some(json!({ "name": name, "sizes": widget["sizes"] }))
    }

    pub fn exposed(&self) -> impl Iterator<Item = &Value> {
        self.tools().filter(|t| t["internal"] != true)
    }

    /// Whether a function runs on a device: it uses a device's own binding and none that only a server gives.
    pub fn on_device(&self, def: &Value) -> bool {
        self.uses(def).any(|b| DEVICE_BINDINGS.contains(&b)) && self.uses(def).all(|b| DEVICE_BINDINGS.contains(&b) || PORTABLE_BINDINGS.contains(&b) || b == "BLOBS")
    }

    /// Whether a device runs a function as well as a server does: it uses only what both give (`PORTABLE_BINDINGS`), so
    /// it runs on its caller's device where that has a runtime, and on the active server where it hasn't (a browser, a
    /// schedule).
    pub fn portable(&self, def: &Value) -> bool {
        self.uses(def).all(|b| PORTABLE_BINDINGS.contains(&b))
    }

    /// Whether a device runs a function: `on_device` or `portable`.
    pub fn on_a_device(&self, def: &Value) -> bool {
        self.on_device(def) || self.portable(def)
    }

    fn uses(&self, def: &Value) -> impl Iterator<Item = &str> {
        let export = def["export"].as_str().unwrap_or_default();
        self.bindings.get(export).into_iter().flatten().map(String::as_str)
    }
}

/// What a device asks a server over iroh for its runtime (`iroh.rs`), which any server answers.
const RUNTIME_ASK: &str = "one/runtime";

/// Why a request by a device that's nobody's is refused (`Server::principal`).
const NOBODY: &str = "This device isn't signed in here. Sign in on it, or approve it from a device of yours.";

/// The bindings only a device gives (`one.d.ts`'s `DeviceBinding`).
pub const DEVICE_BINDINGS: [&str; 8] = ["INSPECTOR", "CHROME", "DESKTOP", "ACCESSIBILITY", "SHELL", "FILES", "MCP", "DEVICE"];

/// The platform calls only a device answers (`crate::device::Device::given`): the bindings in `DEVICE_BINDINGS`.
pub const DEVICE_OPS: [&str; 8] = ["inspector.", "chrome.", "desktop.", "accessibility.", "shell.", "files.", "mcp.", "device."];

/// The bindings a device's runtime gives as well as a server's (`one.d.ts`'s `PortableBinding`). A function that also
/// uses a device's, with `BLOBS` its device asks its server for (`one/platform`), runs on that device.
pub const PORTABLE_BINDINGS: [&str; 4] = ["FETCH", "IMAGES", "APPS", "ASSETS"];

/// Refuses a version whose schedule's cron isn't one.
pub fn crons(app: &str, described: &Value) -> Result<()> {
    for f in described["triggers"].as_array().into_iter().flatten().filter(|t| t["kind"] == "schedule") {
        let cron = f["cron"].as_str().unwrap_or_default();
        if let Err(e) = cron.parse::<croner::Cron>() {
            anyhow::bail!(
                "{app}'s {} has the cron \"{cron}\", which isn't one: {e}",
                f["export"].as_str().unwrap_or_default()
            );
        }
    }
    Ok(())
}

/// Who a request is by and for, and who made it, as `ctx.caller` says.
#[derive(Clone, Debug)]
pub struct Principal {
    pub actor: Option<String>,
    pub subject: Option<String>,
    pub caller: Value,
}

pub struct Server {
    pub config: Config,
    /// The code it runs (`code.rs`), which each call holds as it begins.
    code: RwLock<Arc<code::Code>>,
    pub node: Node,
    pub apps: RwLock<BTreeMap<String, Arc<Served>>>,
    pub rt: tokio::runtime::Handle,
    /// This server's endpoint, once it's reached over iroh (`listen`), the devices that said they're watching, by
    /// key, and the connection open to each it reached.
    pub endpoint: OnceLock<::iroh::Endpoint>,
    pub devices: std::sync::Mutex<BTreeMap<String, iroh::Watching>>,
    /// Told whenever a device says it's watching, for a call that woke one.
    pub watching: tokio::sync::Notify,
    /// What each device said it is as it said it's watching, by key, which its runs on the relay are listed with.
    pub named: std::sync::Mutex<BTreeMap<String, (String, String)>>,
    pub reached: std::sync::Mutex<std::collections::HashMap<String, Arc<client::Reached>>>,
    /// The runs of clients connected to the network's relay that answer their device's own tools, by the device each
    /// is for, as the edge last said, with when it first listed the device: how a device's
    /// app is reached when it hasn't said it's watching this server, as one running since before this server started.
    pub runs: std::sync::Mutex<BTreeMap<String, (Vec<String>, std::time::Instant)>>,
    /// The databases this server holds, and those whose alarm is ringing here (`timer`).
    pub actors: Arc<crate::actor::ActorHost>,
    pub ringing: std::sync::Mutex<std::collections::HashSet<crate::actor::ActorId>>,
    /// What the ops apps' bindings hold (`bindings`).
    pub held: bindings::Held,
    /// The listings the apps loaded from the bucket were loaded at, by app (`listed`).
    pub listed: tokio::sync::Mutex<BTreeMap<String, listed::Seen>>,
    /// What `listings` read of each listing, by its etag, so it reads only those that changed.
    etags: std::sync::Mutex<listed::Etags>,
    /// The Actors whose app's code runs on Workers (`workers`).
    workers: std::sync::RwLock<workers::Workers>,
    /// What it read of the network's list of servers and their addresses (`servers`).
    known: std::sync::Mutex<servers::Known>,
    /// Whose each device the edge said is somebody's is, and when it said so (`whose`).
    pub owners: std::sync::Mutex<BTreeMap<String, (String, std::time::Instant)>>,
    /// The network's update, as the edge last told this server (`notifications/one/update`, `presence`).
    pub network_update: tokio::sync::watch::Sender<Value>,
    /// When it was last asked something by a person, not in the background (`_meta.background`), in ms since 1970, which
    /// it tells the edge (`presence`): the network's Cloudflare server stops once nobody has asked it anything for a while
    /// (`core/edge/server/decide.ts`).
    pub last_call: std::sync::atomic::AtomicI64,
    /// The network's active server and its epoch, as the edge last said (`presence`): `env.NETWORK.active`.
    pub active: std::sync::Mutex<Option<(Option<String>, i64)>>,
    /// What it tells the clients watching, which the browsers listening through the edge hear (`listen`).
    pub told: tokio::sync::broadcast::Sender<String>,
    /// Held while the core's apps are taken to this build, so a second run decides on what the first listed.
    pub updating: tokio::sync::Mutex<()>,
    /// Each owner's App Library as last read (`library`), by owner.
    pub libraries: std::sync::Mutex<BTreeMap<String, library::Added>>,
    /// Weak self-reference so `&self` methods (notifications, core hooks) can spawn tasks holding `Arc<Server>`.
    pub(super) me: Arc<OnceLock<Weak<Server>>>,
}

impl Server {
    /// Starts the runtime's threads and loads every app the network has deployed (`listings`).
    pub async fn start(config: Config, code: code::Code, rt: tokio::runtime::Handle) -> Result<Arc<Server>> {
        let me: Arc<OnceLock<Weak<Server>>> = Arc::default();
        let bucket = Arc::new(platform::Prefixed(config.bucket.clone(), config.prefix.clone()));
        let held = bindings::Held::new(&config.key, config.bucket.clone());
        // A server the edge reaches through the network's tunnel may be replaced, so it runs calls only while it's active.
        let actors = Arc::new(crate::actor::ActorHost::new(config.key.clone(), config.work.join("databases"), bucket, config.origin_token.is_some()));
        let options = crate::engine::Options {
            actors: Some(actors.clone()),
            platform: Some(Arc::new(platform::Given { server: me.clone() })),
            address: config.address.clone(),
            key: Some(config.key.clone()),
            folder: Some(config.work.join("apps").to_string_lossy().into_owned()),
            observe: Some(held.observe.clone()),
            ..Default::default()
        };
        let node = Node::start(config.threads, 2, options);
        let server = Arc::new(Server {
            node,
            apps: RwLock::default(),
            rt,
            config,
            code: RwLock::new(Arc::new(code)),
            endpoint: OnceLock::new(),
            devices: Default::default(),
            watching: Default::default(),
            named: Default::default(),
            reached: Default::default(),
            runs: Default::default(),
            actors,
            ringing: Default::default(),
            held,
            listed: Default::default(),
            etags: Default::default(),
            workers: Default::default(),
            known: Default::default(),
            owners: Default::default(),
            network_update: tokio::sync::watch::channel(Value::Null).0,
            last_call: std::sync::atomic::AtomicI64::new(0),
            active: Default::default(),
            told: tokio::sync::broadcast::channel(listen::TOLD).0,
            updating: Default::default(),
            libraries: Default::default(),
            me: me.clone(),
        });
        server.tell_updates();
        let _ = me.set(Arc::downgrade(&server));
        std::fs::create_dir_all(server.config.work.join("builds"))?;
        server.listings().await.context("the apps deployed here before")?;
        server.start_timer();
        Ok(server)
    }

    /// Opens again, beside the first calls, each database this server held as its last build stopped, so a person's
    /// first call after a release finds it open, where each waited on reading its log from the bucket. It's once the
    /// last build has stopped and kept them (`ActorHost::stop`), as the two share their copies' folder.
    pub fn reopen(self: &Arc<Self>) {
        for id in self.actors.held_before() {
            let me = self.clone();
            self.rt.spawn_blocking(move || {
                let opened = me
                    .codec_for_db(&id.app, &id.key, None)
                    .and_then(|codec| me.actors.open(&id, &codec).map_err(|e| e.to_string()));
                if let Err(why) = opened {
                    eprintln!("{}'s database for {} didn't open again: {why}", id.app, id.key);
                }
            });
        }
    }

    /// Loads a build of an app: calls from now on run its code. An app that isn't `trusted` runs in a process of its
    /// own behind the wall, which may use only what its functions' `permissions` name, and only where this machine
    /// can make the wall (`env.RUNTIME.wall`).
    pub async fn load(&self, built: Built, from: Value, trusted: bool, owner: &str) -> Result<()> {
        // What a client keeps its files by (`ui://<app>/<code>/…`, which never change): a change to a screen is a new one too.
        let mut version = Sha256::new();
        version.update(&built.files[&built.entry]);
        for (path, bytes) in &built.client {
            version.update(path.as_bytes());
            version.update(bytes);
        }
        let code = hex::encode(&version.finalize()[..8]);
        let mut untrusted = None;
        let described: Value = if trusted {
            serde_json::from_str(&self.node.load(&built.app, built.files, &built.entry).await?)?
        } else {
            let process = crate::untrusted::Untrusted::start(&self.config.isolate).await?;
            let described: Value = serde_json::from_str(&process.load(&built.app, &built.files, &built.entry).await?)?;
            let functions = described["tools"].as_array().into_iter().chain(described["triggers"].as_array()).flatten();
            let mut permissions: Vec<String> = functions
                .flat_map(|f| f["permissions"].as_array().into_iter().flatten())
                .filter_map(|p| p.as_str().map(String::from))
                .collect();
            permissions.sort();
            permissions.dedup();
            process.permit(permissions);
            untrusted = Some(process);
            described
        };
        crons(&built.app, &described)?;
        let client = self.page(&built.app, &built.commit, &built.client)?;
        let folder = built.folder;
        let commit = built.commit;
        // Programs the app kept running end with the version that started them: one that doesn't use PROGRAM can't stop them.
        if !trusted || !built.bindings.values().flatten().any(|b| b == "PROGRAM") {
            self.held.programs.stop_all(&built.app);
        }
        let served = Served {
            name: built.app.clone(),
            owner: owner.to_string(),
            code,
            described,
            routes: built.routes,
            bindings: built.bindings,
            folder,
            client,
            commit,
            from,
            untrusted,
            listed: Default::default(),
            repo: Default::default(),
        };
        self.apps.write().unwrap().insert(built.app, Arc::new(served));
        Ok(())
    }

    /// Its build's page, as files in `work/builds/` which it's served from, or none where it has no screens.
    fn page(&self, app: &str, commit: &str, client: &BTreeMap<String, Vec<u8>>) -> Result<Option<PathBuf>> {
        if client.is_empty() {
            return Ok(None);
        }
        let folder = self.config.work.join("builds").join(format!("{commit}-{app}-client"));
        for (path, bytes) in client {
            let file = folder.join(path);
            std::fs::create_dir_all(file.parent().expect("a file in the folder"))?;
            std::fs::write(file, bytes)?;
        }
        Ok(Some(folder))
    }

    pub fn served(&self, app: &str) -> Option<Arc<Served>> {
        self.apps.read().unwrap().get(app).cloned()
    }

    /// The app a tool's name is of, and the rest of its name: the longest app name it starts with.
    pub fn of(&self, name: &str) -> Option<(Arc<Served>, String)> {
        let apps = self.apps.read().unwrap();
        apps.iter()
            .filter(|(app, _)| {
                name.len() > app.len() + 1 && name.starts_with(app.as_str()) && name.as_bytes()[app.len()] == b'_'
            })
            .max_by_key(|(app, _)| app.len())
            .map(|(_, s)| (s.clone(), name[s.name.len() + 1..].to_string()))
    }

    /// Says in a request's `_meta.one/user` whose the device it's by (`_meta.device`) is, as the network's edge says
    /// (`whose`): only this says it, never the request. A request over iroh is by the device that ran it (`over_iroh`),
    /// and one through the edge by the device the edge checked. One that says
    /// it's a link's, a user's in a network being built, or a server's passing on its caller's, says who it's by.
    pub(super) async fn whose_request(&self, message: &mut Value) -> Result<(), String> {
        let Some(meta) = message.get_mut("params").and_then(|p| p.get_mut("_meta")).and_then(Value::as_object_mut) else {
            return Ok(());
        };
        meta.remove("one/user");
        if ["link", "as", "actor"].iter().any(|said| meta.contains_key(*said)) {
            return Ok(());
        }
        let Some(device) = meta.get("device").and_then(Value::as_str).map(String::from) else { return Ok(()) };
        match self.whose(&device).await {
            Ok(Value::String(user)) => {
                meta.insert("one/user".into(), json!(user));
                Ok(())
            }
            Ok(_) => Ok(()),
            // Not nobody's: only the edge says that.
            Err(why) => {
                let why = format!("Couldn't check whose this device is, so nothing was done: {why}. Try again.");
                eprintln!("{why} (device {device})");
                Err(why)
            }
        }
    }

    /// Who a request is by and for, from what it says of itself (`_meta`):
    /// a sharing link's holder; in a network being built, a user it names; or, from the edge or a server acting for
    /// whoever asked, the `actor` and `subject` it passes on.
    pub fn principal(&self, meta: &Value, trusted: bool) -> Result<Principal, String> {
        let actor = if let Some(link) = meta["link"].as_str() {
            Some(link_holder(link))
        } else if let Some(name) = meta["as"].as_str() {
            if !self.config.development {
                return Err("Acting as a user is for a network being built, and this one wasn't started as one".into());
            }
            Some(format!("users/{name}"))
        } else if trusted && meta.get("actor").is_some() {
            meta["actor"].as_str().map(String::from)
        } else if let Some(user) = meta["one/user"].as_str() {
            // Whose device a request is by, as the network's edge says (`whose_request`).
            Some(user.to_string())
        } else {
            return Err(NOBODY.into());
        };
        // A sharing link's holder runs as itself: what it reaches is what the link
        // shares, never its owner's or the network's. A tool that says `byLink` and has checked the link may run for its
        // owner by asking to (`for_subject`), as the Vault's sign-in does (`Vault.SignIns.callback/2`).
        let subject = meta["subject"].as_str().map(String::from).or_else(|| actor.clone());
        if let (Some(a), Some(s)) = (&actor, &subject)
            && a != s
        {
            if is_link(a) {
                return Err("A sharing link's holder asks for nobody else".into());
            }
            if !(s == "network" || s.starts_with("groups/") || s.starts_with("users/")) {
                return Err(
                    "A request is for a user, a group or the network: users/<name>, groups/<name> or network".into()
                );
            }
        }
        let caller = match &actor {
            Some(link) if is_link(link) => json!({ "kind": "link", "link": link }),
            Some(user) => {
                let mut c = json!({ "kind": "person", "user": user });
                if let Some(device) = meta["device"].as_str() {
                    c["device"] = json!(device);
                }
                let (client, x_wing) =
                    security::client(meta, meta["one/iroh"] == true, trusted, meta["device"].as_str());
                // Their agent, where the program they called from names itself and isn't the One App, its web app or
                // `one` in a terminal, as One Core's Vault tells them apart (`Vault.SignIns.began/1`).
                let named = client["name"].as_str();
                c["agent"] = json!(named.is_some_and(|n| !["one-app", "one-web", "one-cli"].contains(&n)));
                c["client"] = client;
                if let Some(x_wing) = x_wing {
                    c["xWing"] = json!(x_wing);
                }
                c
            }
            None => json!({ "kind": "housekeeping", "permissions": [] }),
        };
        Ok(Principal { actor, subject, caller })
    }

    /// Calls an app's query or mutation by the name it's listed under, its inputs checked first, its answer checked
    /// against its `returns`: the answer, or why it failed as `failure` in `js/runtime.js` says it.
    pub async fn call(
        &self,
        app: &Served,
        tool: &str,
        args: Value,
        who: &Principal,
        internal: bool,
    ) -> Result<Value, String> {
        let name = format!("{}_{tool}", app.name);
        let refused = |why: String| json!({ "name": "RefusedError", "message": why }).to_string();
        let Some(def) = app.tool(tool).filter(|t| internal || t["internal"] != true) else {
            return Err(refused(format!("There's no tool {name}.")));
        };
        // A sharing link's holder calls only a tool that says they may; what that tool's code calls is its own, as
        // the Vault's sign-in asks its app for its client once it's checked the link (`Vault.SignIns.callback/2`).
        if !internal && who.actor.as_deref().is_some_and(is_link) && !mcp::by_link(def) {
            return Err(refused(format!("{name} isn't a tool that a sharing link's holder calls")));
        }
        let args = if args.is_null() { json!({}) } else { args };
        if let Err(why) = mcp::check(&def["args"], &args) {
            return Err(json!({ "name": "InvalidInput", "message": why }).to_string());
        }
        if !internal {
            self.may_run(app, def, who).await.map_err(refused)?;
        }
        let export = def["export"].as_str().unwrap_or(tool);
        let answer = if let Some(process) = &app.untrusted {
            if app.on_device(def) {
                return Err(refused(format!("{name} is untrusted, and an untrusted app runs on servers only")));
            }
            let (_id, answer) = process.call(export, &args, who.subject.as_deref());
            answer.await?
        } else if let Some(device) = self.runs_on(app, def, who, &name, &args).await? {
            self.device_call(&device, &format!("{}_{export}", app.name), args, who, std::time::Duration::from_secs(60))
                .await?
        } else {
            let (task, answer) = self.invoke(&app.name, export, &args, who.subject.as_deref(), Some(&who.caller));
            // Whoever asked going away, or a script that stops, drops this call: its task is killed with it.
            let mut running = KillOnDrop(task.map(|task| (&self.node, task)));
            let answer = answer.await;
            running.0 = None;
            answer?
        };
        if def["returns"].is_object() && answer.get("$file").is_none() {
            let structured = match (&answer, answer.get("$result")) {
                (_, Some(result)) => result["structuredContent"].clone(),
                (Value::String(_), _) => json!({ "text": answer }),
                _ => answer.clone(),
            };
            if let Err(wrong) = mcp::check(&def["returns"], &structured) {
                let why = format!("{name} answered what its returns don't say, which is its app's to fix:\n{wrong}");
                eprintln!("runtime: {why}");
                return Err(json!({ "name": "Error", "message": why }).to_string());
            }
        }
        Ok(answer)
    }

    /// The device a function runs on, or none where it runs on this server: one that uses a device's bindings, on one of
    /// the person's. (A `portable` one stays here until every client attaches its runtime to its client.)
    async fn runs_on(&self, app: &Served, def: &Value, who: &Principal, name: &str, args: &Value) -> Result<Option<String>, String> {
        if app.on_device(def) {
            return self.device_for(who, name, args).await.map(Some);
        }
        Ok(None)
    }

    /// The device a function that uses a device's bindings runs on for `who`, among theirs that are online: the device that asked,
    /// else the one its `device` input names, else the one they used last. Which one they're at is theirs to know,
    /// so the last used is a guess (`checks/assumptions`), and each is theirs to run it on.
    async fn device_for(&self, who: &Principal, name: &str, args: &Value) -> Result<String, String> {
        let online = self.reachable(who).await;
        let named = |d: Option<&str>| d.filter(|d| online.iter().any(|(o, _)| o == d)).map(String::from);
        named(who.caller["device"].as_str())
            .or_else(|| named(args["device"].as_str()))
            .or_else(|| online.iter().max_by_key(|(_, w)| w.seen).map(|(id, _)| id.clone()))
            .ok_or_else(|| {
                let why = format!("{name} runs on a device, and none of yours with the One App open is online.");
                json!({ "name": "RefusedError", "message": why }).to_string()
            })
    }

    /// Whether this server refuses request `message`, as one that isn't the network's active one: that one holds the
    /// network's databases, so this one takes no request but a `ping`, what a device asks for its runtime (`RUNTIME_ASK`) and
    /// what names it (`_meta.server`), and the edge, or the device, asks again elsewhere. One that took it found the database's lease held by the
    /// other, and answered that (personal network, 6 Dec: the Cloudflare server for 30 s after the main one was active
    /// again).
    pub fn refuses(&self, message: &Value) -> bool {
        let method = message["method"].as_str().unwrap_or_default();
        message.get("id").is_some()
            && method != "ping"
            && method != RUNTIME_ASK
            && message["params"]["_meta"]["server"].as_str() != Some(self.config.key.as_str())
            && !self.actors.active()
    }

    /// The answer to one JSON-RPC message, or `None` for a notification. `trusted` is whether it came from the
    /// network's edge or a server acting for whoever asked (`one-origin`).
    pub async fn handle(self: &std::sync::Arc<Self>, message: &Value, trusted: bool) -> Option<Value> {
        let method = message["method"].as_str().unwrap_or_default();
        // What the network's updater says, which the edge tells one of its servers through the tunnel (`presence`).
        if method == "notifications/one/update" && trusted {
            self.network_update.send_replace(message["params"].clone());
        }
        // What a client measured of itself, as from the device and person its request proves it is, which is all
        // that's believed of who said it: told to the apps that hear `measured`, in the background.
        if method == "notifications/one/measured" {
            if let Ok(who) = self.principal(&message["params"]["_meta"], trusted)
                && let Some(by) = who.actor.clone().filter(|a| !is_link(a))
            {
                let (server, params) = (self.clone(), message["params"].clone());
                tokio::spawn(async move { server.measured(&by, who.caller["device"].as_str(), &params).await });
            }
            return None;
        }
        let id = message.get("id")?.clone();
        let params = &message["params"];
        let meta = &params["_meta"];
        if method == "ping" {
            return Some(mcp::reply(&id, json!({})));
        }
        if meta["background"] != true {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
            self.last_call.store(now, std::sync::atomic::Ordering::Relaxed);
        }
        let who = match self.principal(meta, trusted) {
            Ok(who) => who,
            Err(why) if why == NOBODY => return Some(mcp::nobody(&id, &why)),
            Err(why) => return Some(mcp::error(&id, -32001, &why)),
        };
        if let Err(why) = self.acts(&who).await {
            return Some(mcp::error(&id, -32001, &why));
        }
        // A sharing link's holder runs for whoever the link leads to, so it asks for nothing of theirs but the tools that
        // say it may: not their events or tasks.
        if who.actor.as_deref().is_some_and(is_link)
            && !matches!(method, "initialize" | "server/discover" | "tools/list" | "tools/call" | "resources/list" | "resources/read")
        {
            return Some(mcp::error(&id, -32001, &format!("A sharing link's holder doesn't ask for {method}")));
        }
        Some(match method {
            "initialize" => mcp::reply(
                &id,
                json!({
                    "protocolVersion": params["protocolVersion"].as_str().unwrap_or(PROTOCOL_VERSION),
                    "capabilities": capabilities(),
                    "serverInfo": server_info(),
                }),
            ),
            // The spec's draft says a server MUST answer it: what it speaks and has, before any other request.
            "server/discover" => mcp::reply(
                &id,
                json!({
                    "resultType": "complete",
                    "supportedVersions": [PROTOCOL_VERSION],
                    "capabilities": capabilities(),
                    "_meta": { "io.modelcontextprotocol/serverInfo": server_info() },
                }),
            ),
            "one/token" => match self.token_for(&who, meta, &params["build"]).await {
                Ok(token) => mcp::reply(&id, token),
                Err(why) => mcp::error(&id, -32602, &why),
            },
            // What a device asks of its server, over iroh or the edge alike: the build it runs a device function from,
            // and what that function asks of the platform.
            "one/built" => match self.built_for_device(&who, params).await {
                Ok(built) => mcp::reply(&id, built),
                Err(why) => mcp::error(&id, -32000, &why),
            },
            "one/platform" => match self.platform_for_device(&who, params).await {
                Ok(answer) => mcp::reply(&id, answer),
                Err(why) => mcp::error(&id, -32000, &why),
            },
            // What the edge's Actor that keeps an app's events asks as it tells an app that hooks into one
            // (`core/edge/events/events.ts`): the answer is whether the app was told, or no longer hooks into it.
            "one/invoke" if trusted => {
                let text = |key: &str| params[key].as_str().unwrap_or_default();
                match self.invoke_hook(text("app"), text("export"), text("event"), &params["args"], params["subject"].as_str(), &params["caller"]).await {
                    Ok(hooked) => mcp::reply(&id, json!({ "hooked": hooked })),
                    Err(why) => mcp::error(&id, -32000, &why),
                }
            }
            "one/event" => match self.device_event(params, &who).await {
                Ok(answer) => mcp::reply(&id, answer),
                Err((events::NOT_FOUND, why)) => mcp::missing(&id, &why),
                Err((code, why)) => mcp::error(&id, code, &why),
            },
            "tools/list" => {
                let seen = self.seen(who.subject.as_deref()).await;
                mcp::reply(&id, json!({ "tools": self.listed(&who, meta["mode"].as_str(), &seen) }))
            }
            "tools/call" => match self.write(params, &who) {
                Some(write) => self.keyed(&id, write, self.answer_call(&id, params, &who)).await,
                None => self.answer_call(&id, params, &who).await,
            },
            "events/list" | "events/poll" | "events/subscribe" | "events/unsubscribe" => {
                let done = match method {
                    "events/list" => self.events_list(params, &self.seen(who.subject.as_deref()).await),
                    "events/poll" => self.events_poll(params, &who).await,
                    "events/subscribe" => self.events_subscribe(params, &who).await,
                    _ => self.events_unsubscribe(params, &who).await,
                };
                match done {
                    Ok(result) => mcp::reply(&id, result),
                    Err((events::NOT_FOUND, why)) => mcp::missing(&id, &why),
                    Err((code, why)) => mcp::error(&id, code, &why),
                }
            }
            "tasks/get" | "tasks/update" | "tasks/cancel" => {
                if tasks::capable(params) {
                    self.task_handle(&id, &method["tasks/".len()..], params, &who).await
                } else {
                    tasks::required(&id)
                }
            }
            "resources/list" => mcp::reply(&id, json!({ "resources": self.resources(&self.seen(who.subject.as_deref()).await) })),
            "resources/read" => match self.read(params["uri"].as_str().unwrap_or_default(), &self.seen(who.subject.as_deref()).await) {
                Some(contents) => mcp::reply(&id, json!({ "contents": [contents] })),
                None => mcp::error(&id, -32002, "There's no such resource."),
            },
            _ => mcp::error(&id, -32601, &format!("This server has no method {method}")),
        })
    }

    /// The answer to a `tools/call` request `id`.
    async fn answer_call(self: &Arc<Self>, id: &Value, params: &Value, who: &Principal) -> Value {
        let name = params["name"].as_str().unwrap_or_default();
        // A person's client that takes tasks is answered one for a tool its app made a task; one that doesn't is
        // answered as always, unless the tool needs one.
        match self.task_support(name) {
            Some(support)
                if who.actor.as_deref().is_some_and(|a| !is_link(a)) && who.caller["app"].is_null() =>
            {
                if tasks::capable(params) {
                    match self.task_start(params, who).await {
                        Ok(task) => mcp::reply(id, task),
                        Err(why) => mcp::error(id, -32603, &why),
                    }
                } else if support == "required" {
                    tasks::required(id)
                } else {
                    mcp::reply(id, self.tools_call(params, who).await)
                }
            }
            _ => mcp::reply(id, self.tools_call(params, who).await),
        }
    }

    /// The build this server is, which a screen's page is named under.
    fn build(&self) -> String {
        client::build().to_string()
    }

    /// Every tool of the apps that run for whoever asks (`seen`), as they may call them: a sharing link's holder, only those
    /// that say `byLink`.
    pub fn listed(&self, who: &Principal, mode: Option<&str>, seen: &visible::Seen) -> Vec<Value> {
        let link = who.actor.as_deref().is_some_and(is_link);
        let build = self.build();
        let mut out = vec![];
        for app in self.apps.read().unwrap().values().filter(|a| seen.contains_key(&a.name)) {
            // A screen whose name is a query's is that query's: its answer is what the screen shows.
            for tool in app.exposed().filter(|t| !link || mcp::by_link(t)) {
                let mut listed = mcp::listed_tool(&app.name, tool);
                let name = tool["name"].as_str().or(tool["export"].as_str()).unwrap_or_default();
                if let Some(route) = app.route(name) {
                    let screen = mcp::listed_route(&app.name, route, &build);
                    listed["inputSchema"]["properties"]["show"] = screen["inputSchema"]["properties"]["show"].clone();
                    for key in ["ui", "openai/outputTemplate", "path"] {
                        listed["_meta"][key] = screen["_meta"][key].clone();
                    }
                }
                out.push(listed);
            }
            if !link {
                for route in app.routes.iter().filter(|r| app.tool(&r.tool()).is_none()) {
                    out.push(mcp::listed_route(&app.name, route, &build));
                }
            }
        }
        if link {
            out.extend(tools::listed_by_link());
            return out;
        }
        // One Core's own come first, and are all there is in code mode, where a script finds the rest by searching.
        let mut all = tools::listed(mode);
        if mode != Some("code") {
            all.extend(out);
        }
        all
    }

    /// `upload`: somewhere to send a file too large to go in a call, a link that takes it once within a minute, in
    /// the app's own blobs for whoever its calls are for, under a name nobody could guess (`uploads/<32 hex>`), which
    /// the app's tool takes (`format: "upload"`) and reads with `env.BLOBS`.
    fn upload(&self, app: &str, who: &Principal) -> Result<Value, String> {
        if self.served(app).is_none() {
            return Err(format!("There's no app named {app}"));
        }
        let mut id = [0u8; 16];
        getrandom::fill(&mut id).map_err(|e| e.to_string())?;
        let name = format!("uploads/{}", hex::encode(id));
        let key = format!("{}/own/{app}/{name}", self.owner_of(app, who.subject.as_deref()));
        use rusty_s3::S3Action;
        let bucket = &self.config.bucket;
        // Written once: a second write to the name is refused.
        let mut put = bucket.bucket.put_object(Some(&bucket.credentials), &key);
        put.headers_mut().insert("if-none-match", "*");
        let url = put.sign(std::time::Duration::from_secs(60));
        Ok(json!({ "method": "PUT", "url": url.to_string(), "headers": { "if-none-match": "*" }, "upload": name }))
    }

    pub(super) async fn tools_call(self: &Arc<Self>, params: &Value, who: &Principal) -> Value {
        let name = params["name"].as_str().unwrap_or_default();
        let mut args = params["arguments"].clone();
        let show = args.as_object_mut().and_then(|a| a.remove("show"));
        // A sharing link's holder calls only a tool that says it may (`byLink`): no screen and no other core tool.
        if who.actor.as_deref().is_some_and(is_link)
            && ((tools::has(name) && !tools::by_link(name))
                || (!tools::has(name) && self.of(name).is_none_or(|(app, tool)| app.tool(&tool).is_none())))
        {
            let why = format!("{name} isn't a tool that a sharing link's holder calls");
            return mcp::failure(&json!({ "name": "RefusedError", "message": why }).to_string());
        }
        if let Some(mut result) =
            self.core_call(name, &args, who, params["_meta"]["mode"].as_str().unwrap_or("mcp")).await
        {
            if tools::no_store(name) {
                mcp::meta(&mut result).insert("noStore".into(), json!(true));
            }
            if result["isError"] != true
                && !tools::read_only(name)
                && let Some(app) = tools::app_of(name)
            {
                self.changed_by(app, &json!({ "kind": "mutation" }), who);
            }
            return result;
        }
        let Some((app, tool)) = self.of(name) else { return mcp::failed(&format!("There's no tool {name}."), 2, None) };
        // An app runs only for whoever it's deployed for (`visible`): for anyone else it isn't there.
        if self.viewer(who.subject.as_deref()).sees(&app).await.is_none() {
            return mcp::failed(&format!("There's no tool {name}."), 2, None);
        }
        let route = app.route(&tool).cloned();
        if let Some(route) = &route
            && app.tool(&tool).is_none()
        {
            return self.opened(&app, route, name, args, show);
        }
        let given = args.as_object().cloned().unwrap_or_default();
        // What a tool that says `noStore` answers, refusals too, says no device may keep it, as HTTP's
        // `Cache-Control: no-store` does: what an encrypted item holds.
        let no_store = app.tool(&tool).is_some_and(|t| t["noStore"] == true);
        let unkept = |result: &mut Value| {
            if no_store {
                mcp::meta(result).insert("noStore".into(), json!(true));
            }
        };
        let began = std::time::Instant::now();
        let called = self.call(&app, &tool, args, who, false).await;
        self.spanned(&app.name, &tool, who, &called, began.elapsed());
        match called {
            Ok(answer) => {
                if let Some(def) = app.tool(&tool) {
                    self.changed_by(&app.name, def, who);
                }
                let refresh = answer["refresh"].as_f64().filter(|r| *r > 0.0);
                let mut result = mcp::answered(answer);
                unkept(&mut result);
                let widget = app.widget(&tool);
                if route.is_none() && widget.is_none() {
                    return result;
                }
                // Which page shows it, as `paged/4` in `mcp.ex` says: a widget's layout on the Home Screen's widget
                // page, with its name and sizes; a screen's on its app's page, at its path.
                let meta = mcp::meta(&mut result);
                meta.insert("tool".into(), json!(name));
                meta.insert("show".into(), show.unwrap_or(json!(false)));
                if who.subject != who.actor {
                    meta.insert("subject".into(), json!(who.subject));
                }
                if let Some(widget) = widget {
                    meta.insert("page".into(), json!("home-screen/client/widget.html"));
                    meta.insert("widget".into(), widget);
                    if let Some(refresh) = refresh {
                        meta.insert("maxAge".into(), json!(refresh));
                    }
                } else if let Some(route) = route {
                    meta.insert("page".into(), json!(format!("{}/client/index.html", app.name)));
                    meta.insert("path".into(), json!(route.link(&given)));
                }
                result
            }
            Err(why) => {
                let mut result = match serde_json::from_str::<Value>(&why) {
                    Ok(v) if v["name"] == "InvalidInput" => mcp::invalid(v["message"].as_str().unwrap_or_default()),
                    _ => mcp::failure(&why),
                };
                unkept(&mut result);
                result
            }
        }
    }

    /// Records a call as a span, as One Core's `observed` does: the app, the tool, whose call it was (an owner, or
    /// `link`) and how it ended, never what it was given or answered. A call refused for who asked or what it was
    /// given is the caller's mistake, not the tool's: its outcome is `refused` and its span isn't an error.
    fn spanned(
        self: &Arc<Self>,
        app: &str,
        tool: &str,
        who: &Principal,
        ended: &Result<Value, String>,
        took: std::time::Duration,
    ) {
        let (outcome, error) = match ended {
            Ok(_) => ("ok", None),
            Err(why) => {
                let name = serde_json::from_str::<Value>(why).ok().and_then(|v| v["name"].as_str().map(String::from));
                match name.as_deref() {
                    Some("RefusedError" | "InvalidInput") => ("refused", None),
                    _ => ("error", Some(why.chars().take(1000).collect::<String>())),
                }
            }
        };
        let owner =
            if who.actor.as_deref().is_some_and(is_link) { "link" } else { who.subject.as_deref().unwrap_or("network") };
        let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis();
        let mut record = json!({
            "name": format!("{app} {tool}"),
            "kind": "server",
            "took": took.as_secs_f64() * 1000.0,
            "time": ms as u64,
            "attributes": { "one.app": app, "one.tool": tool, "one.for": owner, "one.outcome": outcome },
        });
        if let Some(error) = error {
            record["error"] = json!(error);
        }
        let me = self.clone();
        self.rt.spawn(async move {
            if let Err(why) = me.export(&[record], &Default::default()).await {
                eprintln!("runtime: a call's span wasn't exported: {why}");
            }
        });
    }

    /// A screen opened by its tool: where it is, its inputs as its path and query, for the router page to draw it.
    fn opened(&self, app: &Served, route: &Route, name: &str, args: Value, show: Option<Value>) -> Value {
        let given = args.as_object().cloned().unwrap_or_default();
        if let Some(schema) = &route.args
            && let Err(why) = mcp::check(schema, &Value::Object(given.clone()))
        {
            return mcp::invalid(&why);
        }
        let link = route.link(&given);
        let mut result = mcp::answered(json!({ "path": link }));
        let meta = mcp::meta(&mut result);
        meta.insert("page".into(), json!(format!("{}/client/index.html", app.name)));
        meta.insert("path".into(), json!(link));
        meta.insert("tool".into(), json!(name));
        meta.insert("show".into(), show.unwrap_or(json!(false)));
        result
    }

    /// A file of an app's, `ui://<app>/<code>/<path>`, as MCP's `resources/read` gives one.
    /// What's at `uri`, of the UI library or of an app that runs for whoever asks (`seen`).
    pub fn read(&self, uri: &str, seen: &visible::Seen) -> Option<Value> {
        if let Some(named) = uri.strip_prefix("ui://icons/") {
            let apps: Vec<Arc<Served>> =
                self.apps.read().unwrap().values().filter(|a| seen.contains_key(&a.name)).cloned().collect();
            let found = apps.iter().find_map(|app| {
                let path = app.described["app"]["icon"].as_str()?;
                let folder = app.folder.clone();
                (icon(&folder, path)?.strip_prefix("ui://icons/")? == named).then(|| folder.join(path))
            })?;
            return self.contents(uri, &std::fs::read(found).ok()?, named);
        }
        let rest = uri.strip_prefix("ui://")?;
        let (app, rest) = rest.split_once('/')?;
        let (code, path) = rest.split_once('/')?;
        if app == "ui" {
            let (data, _) = self.library_file(code, path)?;
            return self.contents(uri, &data, path);
        }
        // An App Store app's pages aren't served until it's trusted (`Server::entrypoints`).
        let served = self.served(app).filter(|s| s.code == code && seen.contains_key(&s.name) && !s.stored())?;
        if path.contains("..") {
            return None;
        }
        // Only its pages: their build, or the files beside them (a section's icon), as the runtime serves only
        // `client/` (`Version.client?`). Its server's source stays its own.
        let page = path.strip_prefix("client/")?;
        let built = served.client.as_ref().and_then(|c| std::fs::read(c.join(page)).ok());
        let data = built.or_else(|| std::fs::read(served.folder.join(path)).ok())?;
        self.contents(uri, &data, path)
    }

    fn contents(&self, uri: &str, data: &[u8], path: &str) -> Option<Value> {
        let data = data.to_vec();
        let kind = resources::kind(path);
        let mut out = json!({ "uri": uri, "mimeType": kind });
        match String::from_utf8(data) {
            Ok(text) => out["text"] = json!(text),
            Err(e) => {
                use base64::Engine;
                out["blob"] = json!(base64::engine::general_purpose::STANDARD.encode(e.into_bytes()))
            }
        }
        Some(out)
    }

    /// Serves HTTP from `listener` until `stop` ends, then takes nothing new and finishes the requests it took. Each
    /// request is a future on the server's runtime, so a call that waits (a timer, a device, a fetch) is parked until its
    /// isolate answers and holds no thread. One whose caller goes away is dropped, and its call killed with it, as one
    /// over iroh is (`KillOnDrop`).
    pub async fn serve(self: Arc<Self>, listener: tokio::net::TcpListener, stop: impl Future<Output = ()> + Send + 'static) -> Result<()> {
        eprintln!("READY http://{}", listener.local_addr()?);
        let (stopped, stopping) = tokio::sync::watch::channel(false);
        let stop = async move {
            stop.await;
            let _ = stopped.send(true);
        };
        // A request's body is read whole however big, as an upload's or a webhook's may be.
        let app = axum::Router::new()
            .fallback(Self::respond)
            .layer(axum::extract::DefaultBodyLimit::disable())
            .with_state((self, stopping));
        axum::serve(listener, app).with_graceful_shutdown(stop).await?;
        Ok(())
    }

    fn origin(&self, headers: &HeaderMap) -> bool {
        let Some(token) = &self.config.origin_token else { return false };
        let want = hex::encode(Sha256::digest(format!("one-origin\n{token}")));
        // In constant time, so how long a refusal takes says nothing of how much of the hash a guess had right.
        headers
            .get_all("one-origin")
            .iter()
            .any(|v| bool::from(subtle::ConstantTimeEq::ct_eq(v.as_bytes(), want.as_bytes())))
    }

    async fn respond(
        State((me, mut stopping)): State<(Arc<Self>, tokio::sync::watch::Receiver<bool>)>,
        method: Method,
        uri: Uri,
        headers: HeaderMap,
        body: Bytes,
    ) -> Response {
        let trusted = me.origin(&headers);
        let json_response = |status: StatusCode, body: String| (status, [(CONTENT_TYPE, "application/json")], body).into_response();
        match (&method, uri.path()) {
            (&Method::POST, "/server/call" | "/mcp") => match serde_json::from_slice::<Value>(&body) {
                // Which the edge asks again, of the tunnel's replicas (`core/edge/origin.ts`).
                Ok(message) if me.refuses(&message) => {
                    let why = "This server isn't the network's active one now, so it takes no call. Ask again in a moment.";
                    json_response(StatusCode::SERVICE_UNAVAILABLE, mcp::error(&message["id"], -32000, why).to_string())
                }
                Ok(mut message) => {
                    // Only a request over iroh says it came that way (`over_iroh`), and only the edge which device one
                    // through it is by (`whose_request`).
                    if let Some(meta) = message.get_mut("params").and_then(|p| p.get_mut("_meta")).and_then(|m| m.as_object_mut()) {
                        meta.remove("one/iroh");
                        meta.remove("one/user");
                    }
                    let answer = match if trusted { me.whose_request(&mut message).await } else { Ok(()) } {
                        Ok(()) => me.handle(&message, trusted).await,
                        Err(why) => message.get("id").map(|id| mcp::error(id, -32001, &why)),
                    };
                    match answer {
                        Some(answer) => json_response(StatusCode::OK, answer.to_string()),
                        None => json_response(StatusCode::ACCEPTED, String::new()),
                    }
                }
                Err(e) => json_response(StatusCode::BAD_REQUEST, mcp::error(&Value::Null, -32700, &e.to_string()).to_string()),
            },
            // A stream stays open as long as whoever listens does, and ends as the server stops, which waits for it.
            (&Method::GET, "/server/listen") if trusted => {
                let stopped = async move {
                    let _ = stopping.wait_for(|stopped| *stopped).await;
                };
                let events = futures::StreamExt::take_until(me.events(), stopped);
                let headers = [(CONTENT_TYPE, "text/event-stream"), (CACHE_CONTROL, "no-store")];
                (headers, Body::from_stream(events)).into_response()
            }
            (&Method::GET, "/server/listen") => StatusCode::FORBIDDEN.into_response(),
            (_, at) if at.starts_with("/webhooks/") => {
                let given: serde_json::Map<String, Value> = headers
                    .iter()
                    .map(|(k, v)| (k.as_str().to_string(), json!(v.to_str().unwrap_or_default())))
                    .collect();
                let (status, said, body) = me.webhooked(at, method.as_str(), Value::Object(given), body.to_vec()).await;
                let mut response = (StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), body).into_response();
                for (k, v) in said.as_object().into_iter().flatten() {
                    if let (Ok(k), Ok(v)) = (HeaderName::try_from(k.as_str()), HeaderValue::try_from(v.as_str().unwrap_or_default())) {
                        response.headers_mut().append(k, v);
                    }
                }
                response
            }
            _ => json_response(StatusCode::NOT_FOUND, json!({ "error": "not found" }).to_string()),
        }
    }
}

/// The address of an app's icon, the file `path` in its folder: `ui://icons/<sha256>/icon.<ext>`, named for what's in
/// it.
pub fn icon(folder: &std::path::Path, path: &str) -> Option<String> {
    if path.contains("..") {
        return None;
    }
    let data = std::fs::read(folder.join(path)).ok()?;
    let ext = path.rsplit('.').next().unwrap_or("svg");
    Some(format!("ui://icons/{}/icon.{ext}", hex::encode(Sha256::digest(&data))))
}

/// The holder of a sharing link, as tuples name it: named after whose the link leads to (what
/// it starts with) and by the link's hash, so a tuple that names the holder doesn't hold the link.
pub fn link_holder(link: &str) -> String {
    let parts: Vec<&str> = link.split('/').collect();
    let owner = match parts.as_slice() {
        ["network", ..] => Some("network".to_string()),
        [kind @ ("users" | "groups"), name, ..] => Some(format!("{kind}/{name}")),
        _ => None,
    };
    let hash = hex::encode(Sha256::digest(link.as_bytes()));
    owner.map_or_else(|| format!("links/{hash}"), |o| format!("{o}/links/{hash}"))
}

/// Whether `who` is a sharing link's holder.
pub fn is_link(who: &str) -> bool {
    who.starts_with("links/") || who.contains("/links/")
}

/// Who the sharing link `who` holds leads to, its owner, whose apps it reaches through the tools that say `byLink`, and
/// for whom such a tool's code may ask to run once it has checked the link (`for_subject`).
pub fn led(who: &str) -> Option<&str> {
    who.split_once("/links/").map(|(owner, _)| owner)
}

/// A call's task, killed if its future is dropped before it answers.
struct KillOnDrop<'a>(Option<(&'a Node, crate::scheduler::Task)>);

impl Drop for KillOnDrop<'_> {
    fn drop(&mut self) {
        if let Some((node, task)) = self.0.take() {
            node.kill(task);
        }
    }
}

/// The MCP version this server speaks: what `initialize` answers a client that names none.
const PROTOCOL_VERSION: &str = "2025-06-18";

fn capabilities() -> Value {
    json!({ "tools": {}, "resources": {}, "extensions": { tasks::EXTENSION: {}, events::EXTENSION: {} } })
}

fn server_info() -> Value {
    json!({ "name": "one-runtime", "version": env!("CARGO_PKG_VERSION") })
}
