//! Apps whose code runs on Cloudflare Workers (all-Workers step 4). For each app the bucket's `network/workers` lists
//! (`["<app>", ...]`), every call of the app's code, for any Actor (an app's database for one subject, named as its
//! subject is, or `network`), is passed to the network's edge (`/network/actor`, `core/edge/actor/actor.ts`), which runs the
//! app's build as a Dynamic Worker with that Actor's data in a Durable Object of its own. This server still decides who
//! may call what, and answers what that code asks of the platform (`one/platform`), until those move to the edge too.
//! `apps_move_data` copies an app's Actors there from the bucket and lists it: an app that runs on Workers has no
//! server path. The edge keeps each Actor's snapshot in the bucket (`apps_snapshot`, `apps_restore`).
use super::{Principal, Server, Served};
use crate::database::bucket::{BucketStore, Codec, WriteStatus};
use crate::database::export;
use crate::node::Answer;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::Arc;

/// Where the Actors that run on Workers are listed.
pub(super) const KEY: &str = "network/workers";

/// The apps that run on Workers.
pub type Workers = BTreeSet<String>;

/// The network's own services that run on Workers, which `apps_move_data` takes by name as an app's, and lists in the same
/// record: Encryption's bookkeeping (`core/edge/encryption/keeper.ts`), a Durable Object for each subject, and Permissions
/// and Soft Delete (`core/edge/permissions/`, `core/edge/soft-delete/`), one for the network, and Vault (`core/edge/vault/`),
/// one for each owner.
pub(super) const SERVICES: [&str; 4] = ["encryption", "permissions", "soft-delete", "vault"];

/// What `apps_move_data` and `apps_snapshot` act on: an app, with its build, or a service of the network's own (`SERVICES`).
struct Target {
    name: String,
    code: Option<String>,
}

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

/// The Actor a call of `app` for `subject` reaches: its subject's database, or the network's for an app whose data is
/// (`own: "network"`), as `core/runtime/js/runtime.js` names it.
fn actor(app: &Served, subject: Option<&str>) -> String {
    if app.described["app"]["own"] == "network" { "network".into() } else { subject.unwrap_or("network").into() }
}

/// What the bucket lists, and its tag. The record the first build wrote, `{"<app>": ["<name>", ...]}`, names the apps by its keys.
fn listed(bucket: &(impl BucketStore + ?Sized)) -> anyhow::Result<(Workers, Option<String>)> {
    Ok(match bucket.read(KEY)? {
        Some((bytes, tag)) => (
            match serde_json::from_slice::<Value>(&bytes)? {
                Value::Object(apps) => apps.into_iter().map(|(app, _)| app).collect(),
                apps => serde_json::from_value(apps)?,
            },
            Some(tag),
        ),
        None => (Workers::new(), None),
    })
}

impl Server {
    /// Asks the edge's Encryption for its `tool`, for `subject`, as `caller` makes the call (none: housekeeping).
    pub(super) async fn encryption_service(
        &self,
        tool: &str,
        args: &Value,
        subject: &str,
        caller: Option<&Value>,
    ) -> Result<Value, String> {
        self.edge_service("encryption", tool, args, subject, caller).await
    }

    /// `encryption_check` and its 10-minute scheduled check, for `subject`.
    pub(crate) async fn encryption_checking(&self, subject: &str, caller: Option<&Value>) -> Result<Value, String> {
        self.encryption_service("check", &json!({}), subject, caller).await
    }

    /// Updates Encryption's tables when `who` is renamed to `to` (run for `to`, `network`, and each group).
    pub(crate) async fn encryption_on_renamed(&self, scope: &str, who: &str, to: &str) -> Result<(), String> {
        let args = json!({ "scope": scope, "who": who, "to": to });
        self.encryption_service("renamed", &args, scope, None).await.map(|_| ())
    }

    /// One of Encryption's tools (public or internal `unlocked_on`), which the edge answers for whoever asks.
    pub(crate) async fn encryption_tool(&self, tool: &str, args: &Value, who: &super::Principal) -> Option<Result<Value, String>> {
        if !["key", "unlocked_on", "store", "hand_over", "ask", "revoke", "check"].contains(&tool) {
            return None;
        }
        Some(match who.subject.as_deref() {
            Some(subject) if !subject.starts_with("links/") => self.encryption_service(tool, args, subject, Some(&who.caller)).await,
            _ => Err(refused("A key is a person's, a group's or the network's.")),
        })
    }

    /// Asks the edge's service `name` for its `tool`, for `subject`, as `caller` makes the call, or housekeeping where none
    /// does: its answer, or the error its tools give a refusal as (`core/edge/network.ts`'s `/network/service`).
    pub(super) async fn edge_service(
        &self,
        name: &str,
        tool: &str,
        args: &Value,
        subject: &str,
        caller: Option<&Value>,
    ) -> Result<Value, String> {
        if !self.workers.read().unwrap().contains(name) {
            return Err(refused(format!("{name} isn't on Workers yet: an owner of the network moves it with apps_move_data.")));
        }
        let housekeeping = json!({ "kind": "housekeeping", "permissions": [] });
        let caller = caller.unwrap_or(&housekeeping);
        let mut body = json!({ "service": name, "tool": tool, "args": args, "subject": subject, "caller": caller, "prefix": self.config.prefix });
        // The emulators of a network being built, which the Vault's outside requests go to.
        if !self.config.outside.is_empty() {
            body["outside"] = json!(self.config.outside);
        }
        let body = body.to_string();
        let address = self.config.address.clone().ok_or_else(|| refused("This network has no edge"))?;
        let (status, answer) =
            crate::bindings::edge::run(&address, "/network/service", body, &self.secret().map_err(refused)?, "network").await?;
        if status != 200 {
            return Err(format!("the network's edge answered {status}: {answer}"));
        }
        match answer["error"].as_str() {
            Some(why) => Err(why.to_string()),
            None => Ok(answer["value"].clone()),
        }
    }

    /// Reads which Actors run on Workers, as `listings` reads the apps.
    pub(super) async fn read_workers(&self) -> anyhow::Result<()> {
        let bucket = self.config.bucket.clone();
        let (workers, _) = tokio::task::spawn_blocking(move || listed(&*bucket)).await??;
        *self.workers.write().unwrap() = workers;
        Ok(())
    }

    /// Calls the function `export` of `app` for `subject`: on Workers where its Actor runs there, else in this server's
    /// runtime, whose task it gives too.
    pub(super) fn invoke(
        &self,
        app: &str,
        export: &str,
        args: &Value,
        subject: Option<&str>,
        caller: Option<&Value>,
    ) -> (Option<crate::scheduler::Task>, BoxFuture<'static, Answer>) {
        let on_workers = self.served(app).map(|s| (actor(&s, subject), s)).filter(|_| self.workers.read().unwrap().contains(app));
        let Some((name, served)) = on_workers else {
            let (task, answer) = self.node.call_as(app, export, args, subject, caller);
            return (Some(task), answer.boxed());
        };
        let body = json!({
            "app": app, "code": served.commit, "name": name, "prefix": self.config.prefix, "export": export, "args": args,
            "subject": subject, "caller": caller,
        })
        .to_string();
        let (address, secret) = (self.config.address.clone(), self.secret());
        let answer = async move {
            let address = address.ok_or_else(|| refused("This network has no edge"))?;
            let (status, answer) =
                crate::bindings::edge::run(&address, "/network/actor", body, &secret.map_err(refused)?, "network").await?;
            if status != 200 {
                return Err(format!("the network's edge answered {status}: {answer}"));
            }
            match answer["error"].as_str() {
                Some(why) => Err(why.to_string()),
                None => Ok(answer["value"].clone()),
            }
        };
        (None, answer.boxed())
    }

    /// Lists `app` as running on Workers, for good.
    async fn list_on_workers(&self, app: &str) -> Result<(), String> {
        let bucket = self.config.bucket.clone();
        let app = app.to_string();
        let workers = tokio::task::spawn_blocking(move || -> anyhow::Result<Workers> {
            loop {
                let (mut workers, tag) = listed(&*bucket)?;
                workers.insert(app.clone());
                let body = serde_json::to_vec(&workers)?;
                let written = match &tag {
                    Some(tag) => bucket.write_if_match(KEY, &body, Some(tag))?,
                    None => bucket.write_if_absent(KEY, &body)?,
                };
                if matches!(written, WriteStatus::Ok) {
                    return Ok(workers);
                }
            }
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))?;
        *self.workers.write().unwrap() = workers;
        Ok(())
    }

    /// The Actors of `app` the tools below act on, for one of the network's owners: `subject`'s, or every one the bucket
    /// has a folder of for the app (the edge makes one of its own, `workers/snapshot`, for an Actor that began on Workers).
    async fn actors_of(self: &Arc<Self>, args: &Value, who: &Principal) -> Result<(Target, Vec<String>), String> {
        self.owns_network(who).await?;
        let name = args["app"].as_str().unwrap_or_default();
        let folder = format!("/own/{name}/");
        let bucket = Arc::new(super::platform::Prefixed(self.config.bucket.clone(), self.config.prefix.clone()));
        // A service has no build, and its database is kept for each subject as an app's that isn't the network's.
        if SERVICES.contains(&name) {
            let target = Target { name: name.to_string(), code: None };
            if let Some(subject) = args["subject"].as_str() {
                return Ok((target, vec![subject.to_string()]));
            }
            let found = tokio::task::spawn_blocking(move || export::actors(&*bucket, "")).await.map_err(|e| e.to_string())?.map_err(|e| format!("{e:#}"))?;
            // Encryption and Vault keep one for each owner; Permissions and Soft Delete only the network's (a `schedules`
            // folder beside it is the timer's, which a server keeps).
            let kept = |actor: &&str| matches!(name, "encryption" | "vault") || *actor == "network";
            return Ok((target, found.iter().filter_map(|prefix| prefix.strip_suffix(&folder)).filter(kept).map(String::from).collect()));
        }
        let served = self.served(name).ok_or_else(|| refused(format!("There's no app {name} on this network")))?;
        if !served.trusted {
            return Err(refused(format!("{name} is untrusted, and runs in its own Dynamic Worker isolate")));
        }
        let database = crate::bindings::DatabaseOf::of(&served.described["app"]).map_err(refused)?;
        if database.encrypted.is_some() {
            return Err(refused(format!("{name}'s database is encrypted, which Workers doesn't open yet")));
        }
        if let Some(subject) = args["subject"].as_str() {
            return Ok((Target { name: served.name.clone(), code: Some(served.code.clone()) }, vec![actor(&served, Some(subject))]));
        }
        let found = tokio::task::spawn_blocking(move || export::actors(&*bucket, "")).await.map_err(|e| e.to_string())?.map_err(|e| format!("{e:#}"))?;
        // A `schedules` folder beside an app's Actors is the server timer's DB, not an app Actor (`Schedules` DO owns Workers schedules).
        let names = found.iter().filter_map(|prefix| prefix.strip_suffix(&folder)).filter(|actor| *actor != "schedules").map(String::from).collect();
        Ok((Target { name: served.name.clone(), code: Some(served.code.clone()) }, names))
    }

    /// One message to the edge about an Actor's data (`/network/move`).
    async fn post_move(&self, target: &Target, actor: &str, subject: Option<&str>, message: Value) -> Result<Value, String> {
        let address = self.config.address.clone().ok_or_else(|| refused("This network has no edge"))?;
        let secret = self.secret().map_err(refused)?;
        let (path, body) = match &target.code {
            Some(code) => (
                "/network/move",
                json!({
                    "app": target.name, "name": actor, "prefix": self.config.prefix, "code": code,
                    "subject": subject.filter(|_| actor != "network"), "message": message,
                }),
            ),
            // A service's object keeps its snapshot where this server kept its data (`prefix`), under the subject's name.
            None => {
                let mut message = message;
                message["prefix"] = json!(self.config.prefix);
                message["name"] = json!(actor);
                ("/network/service/move", json!({ "service": target.name, "subject": actor, "message": message }))
            }
        };
        let (status, answer) = crate::bindings::edge::run(&address, path, body.to_string(), &secret, "network").await?;
        match (status, answer["failed"].as_str()) {
            (200, None) => Ok(answer),
            (_, why) => Err(format!("the network's edge answered {status}: {}", why.unwrap_or(""))),
        }
    }

    /// `apps_snapshot` and `apps_restore`: the edge keeps an Actor's database in the bucket now, or puts the one it kept
    /// last back in the database's place, for every Actor of `app` (or `subject`'s), for one of the network's owners.
    pub(super) async fn snapshot_tool(self: &Arc<Self>, args: &Value, who: &Principal, restore: bool) -> Result<Value, String> {
        let (served, names) = self.actors_of(args, who).await?;
        if !self.workers.read().unwrap().contains(&served.name) {
            return Err(refused(format!("{} doesn't run on Workers, so it has no snapshot", served.name)));
        }
        let mut done = Vec::new();
        for name in names {
            let subject = Some(name.as_str());
            let answer = self.post_move(&served, &name, subject, json!({ "op": if restore { "restore" } else { "snapshot" } })).await?;
            done.push(json!({ "actor": name, "answer": answer }));
        }
        Ok(json!({ "app": served.name, "actors": done }))
    }

    /// `apps_move_data`: copies `app`'s databases, every Actor's, from the bucket into their Durable Objects on Workers
    /// (`core/edge/actor/move.js`), verifies each there row by row, then lists the app as running on Workers
    /// (`list_on_workers`), for one of the network's owners. The bucket's copy is never changed, and a Backups keeps it.
    /// A write this server's runtime logged while an Actor was copied is behind: it copies again, and says what's behind
    /// once it has switched.
    pub(super) async fn move_data_tool(self: &Arc<Self>, args: &Value, who: &Principal) -> Result<Value, String> {
        let (served, names) = self.actors_of(args, who).await?;
        // What's on Workers is the data now: a second move would put the bucket's copy, which is behind, over it.
        if self.workers.read().unwrap().contains(&served.name) {
            return Err(refused(format!("{} runs on Workers already, so its data there is live: restore it with apps_restore", served.name)));
        }
        let bucket = Arc::new(super::platform::Prefixed(self.config.bucket.clone(), self.config.prefix.clone()));
        let mut copied = serde_json::Map::new();
        for name in &names {
            copied.insert(name.clone(), json!(self.move_actor(&served, name, &bucket).await?));
        }
        self.list_on_workers(&served.name).await?;
        Ok(json!({ "app": served.name, "actors": copied }))
    }

    /// `events_move_data`: copies every app's events, each app's and subject's database in the bucket (`events/<subject>/own/<app>/`),
    /// into the Actor of the edge that keeps them now (`core/edge/events/events.ts`), for one of the network's owners.
    /// The bucket's copies are never changed.
    pub(super) async fn move_events_tool(self: &Arc<Self>, who: &Principal) -> Result<Value, String> {
        self.owns_network(who).await?;
        let bucket = Arc::new(super::platform::Prefixed(self.config.bucket.clone(), self.config.prefix.clone()));
        let listing = bucket.clone();
        let keys = tokio::task::spawn_blocking(move || listing.list("events/")).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
        // `events/<subject>/own/<app>/log/<n>` and `snapshot/<n>`, where the subject is `network`, `users/<name>` or `groups/<name>`.
        let mut found = BTreeSet::new();
        for key in keys {
            if let Some((subject, rest)) = key.strip_prefix("events/").and_then(|k| k.split_once("/own/"))
                && let Some((app, _)) = rest.split_once('/')
            {
                found.insert((subject.to_string(), app.to_string()));
            }
        }
        let mut moved = vec![];
        for (subject, app) in found {
            let target = Target { name: app.clone(), code: Some("events".into()) };
            let copied = self.move_actor(&target, &format!("events/{subject}"), &bucket).await?;
            moved.push(json!({ "app": app, "subject": subject, "copied": copied }));
        }
        Ok(json!({ "moved": moved }))
    }

    /// Copies one Actor's database to its Durable Object, and gives the log's entry it's as of.
    async fn move_actor(self: &Arc<Self>, served: &Target, actor: &str, bucket: &Arc<super::platform::Prefixed>) -> Result<u64, String> {
        let prefix = format!("{actor}/own/{}/", served.name);
        let post = |message: Value| self.post_move(served, actor, Some(actor), message);
        let codec = Codec::Plain;
        let mut copied = 0;
        for _ in 0..3 {
            // Reads the database as of the log's end, into a SQLite file of this server's scratch space.
            let (b, p, c) = (bucket.clone(), prefix.clone(), codec.clone());
            let (read, manifest, file) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
                let file = tempfile_in_scratch();
                let read = export::read(&*b, &p, &c, &file)?;
                let db = rusqlite::Connection::open(&file)?;
                let manifest = export::manifest(&db)?;
                export::check(&manifest)?;
                Ok((read, manifest, file))
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("{e:#}"))?;
            let from = format!("{prefix}@{}:{}", read.number, &manifest.schema_sha256[..16]);
            let began = post(json!({ "op": "begin", "from": from, "manifest": manifest })).await?;
            if began["done"] != true {
                let (sender, mut messages) = tokio::sync::mpsc::channel::<Value>(4);
                let (manifest, next, path) = (Arc::new(manifest), began["next"].clone(), file.clone());
                let producer = tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
                    let db = rusqlite::Connection::open(&path)?;
                    for table in &manifest.tables {
                        let first = next[&table.name].as_u64().unwrap_or(0);
                        export::rows(&db, table, first, |m| Ok(sender.blocking_send(m)?))?;
                    }
                    Ok(())
                });
                while let Some(message) = messages.recv().await {
                    post(json!({ "op": "rows", "from": from, "message": message })).await?;
                }
                producer.await.map_err(|e| e.to_string())?.map_err(|e| format!("{e:#}"))?;
                let finished = post(json!({ "op": "finish", "from": from })).await?;
                if finished["ok"] != true {
                    return Err(format!("{}'s copy of {actor} on Workers doesn't match the bucket's: {finished}", served.name));
                }
            }
            let _ = std::fs::remove_file(&file);
            copied = read.number;
            let (b, p, c) = (bucket.clone(), prefix.clone(), codec.clone());
            let end = tokio::task::spawn_blocking(move || -> anyhow::Result<u64> {
                let file = tempfile_in_scratch();
                let end = export::read(&*b, &p, &c, &file)?.number;
                let _ = std::fs::remove_file(&file);
                Ok(end)
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("{e:#}"))?;
            if end == copied {
                break;
            }
        }
        Ok(copied)
    }
}

/// A file name in this server's scratch space for a database being read out.
fn tempfile_in_scratch() -> std::path::PathBuf {
    let mut id = [0u8; 8];
    getrandom::fill(&mut id).expect("the OS has randomness");
    std::env::temp_dir().join(format!("move-{}.sqlite", hex::encode(id)))
}
