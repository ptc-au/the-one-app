//! Apps whose code runs on Cloudflare Workers (all-Workers step 4). For each Actor the bucket's `network/workers`
//! lists (`{"<app>": ["<name>", ...]}`, an Actor being an app's database for one subject, named as its subject is, or
//! `network`), each call of the app's code for it is passed to the network's edge (`/network/actor`,
//! `core/edge/actor/actor.ts`), which runs the app's build as a Dynamic Worker with that Actor's data in a Durable
//! Object of its own. This server still decides who may call what, and answers what that code asks of the platform
//! (`one/platform`), until those move to the edge too. `apps_workers` moves an Actor there or back; its data stays
//! where it was, which the `data move` tool copies.
use super::{Principal, Server, Served};
use crate::database::bucket::{BucketStore, Codec, WriteStatus};
use crate::database::export;
use crate::node::Answer;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

/// Where the Actors that run on Workers are listed.
pub(super) const KEY: &str = "network/workers";

/// The Actors that run on Workers, by app.
pub type Workers = BTreeMap<String, BTreeSet<String>>;

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

/// The Actor a call of `app` for `subject` reaches: its subject's database, or the network's for an app whose data is
/// (`own: "network"`), as `core/runtime/js/runtime.js` names it.
fn actor(app: &Served, subject: Option<&str>) -> String {
    if app.described["app"]["own"] == "network" { "network".into() } else { subject.unwrap_or("network").into() }
}

/// What the bucket lists, and its tag.
fn listed(bucket: &(impl BucketStore + ?Sized)) -> anyhow::Result<(Workers, Option<String>)> {
    Ok(match bucket.read(KEY)? {
        Some((bytes, tag)) => (serde_json::from_slice(&bytes)?, Some(tag)),
        None => (Workers::new(), None),
    })
}

impl Server {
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
        let on_workers = self.served(app).map(|s| (actor(&s, subject), s)).filter(|(name, _)| {
            self.workers.read().unwrap().get(app).is_some_and(|names| names.contains(name))
        });
        let Some((name, served)) = on_workers else {
            let (task, answer) = self.node.call_as(app, export, args, subject, caller);
            return (Some(task), answer.boxed());
        };
        let body = json!({
            "app": app, "code": served.code, "name": name, "export": export, "args": args, "subject": subject, "caller": caller,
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

    /// `apps_workers`: runs `app`'s code for `subject` on Workers, or back on the network's servers (`on`), for one of
    /// the network's owners.
    pub(super) async fn workers_tool(self: &Arc<Self>, args: &Value, who: &Principal) -> Result<Value, String> {
        if !who.actor.as_deref().is_some_and(|a| self.config.owners.iter().any(|o| o == a)) {
            return Err(refused("Only the network's owners choose where its apps run"));
        }
        let (name, on) = (args["app"].as_str().unwrap_or_default(), args["on"] == true);
        let served = self.served(name).ok_or_else(|| refused(format!("There's no app {name} on this network")))?;
        if on && served.untrusted.is_some() {
            return Err(refused(format!("{name} is untrusted, and runs in its own sandbox on a server")));
        }
        let database = crate::bindings::DatabaseOf::of(&served.described["app"]).map_err(refused)?;
        if on && database.encrypted.is_some() {
            return Err(refused(format!("{name}'s database is encrypted, which Workers doesn't open yet")));
        }
        let actor = actor(&served, args["subject"].as_str().or(who.subject.as_deref()));
        let bucket = self.config.bucket.clone();
        let (app, at) = (name.to_string(), actor.clone());
        let workers = tokio::task::spawn_blocking(move || -> anyhow::Result<Workers> {
            loop {
                let (mut workers, tag) = listed(&*bucket)?;
                let names = workers.entry(app.clone()).or_default();
                if on { names.insert(at.clone()) } else { names.remove(&at) };
                workers.retain(|_, names| !names.is_empty());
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
        let names: Vec<String> = workers.get(name).into_iter().flatten().cloned().collect();
        *self.workers.write().unwrap() = workers;
        Ok(json!({ "app": name, "actor": actor, "on": on, "workers": names }))
    }

    /// `apps_move_data`: copies `app`'s database for `subject` from the bucket into its Durable Object on Workers
    /// (`core/edge/actor/move.dynamic.js`), verifies it there row by row, then runs the Actor on Workers
    /// (`apps_workers`), for one of the network's owners. The bucket's copy is never changed, so `apps_workers` with
    /// `on: false` goes back to it. A write this server's runtime logged while it copied is behind: it copies again,
    /// and says what's behind once it has switched.
    pub(super) async fn move_data_tool(self: &Arc<Self>, args: &Value, who: &Principal) -> Result<Value, String> {
        if !who.actor.as_deref().is_some_and(|a| self.config.owners.iter().any(|o| o == a)) {
            return Err(refused("Only the network's owners move its apps' data"));
        }
        let name = args["app"].as_str().unwrap_or_default();
        let served = self.served(name).ok_or_else(|| refused(format!("There's no app {name} on this network")))?;
        let database = crate::bindings::DatabaseOf::of(&served.described["app"]).map_err(refused)?;
        if database.encrypted.is_some() {
            return Err(refused(format!("{name}'s database is encrypted, which Workers doesn't open yet")));
        }
        let actor = actor(&served, args["subject"].as_str().or(who.subject.as_deref()));
        let prefix = format!("{actor}/own/{name}/");
        let bucket = Arc::new(super::platform::Prefixed(self.config.bucket.clone(), self.config.prefix.clone()));
        let (address, secret) = (self.config.address.clone(), self.secret().map_err(refused)?);
        let address = address.ok_or_else(|| refused("This network has no edge"))?;
        let post = |message: Value| {
            let (address, secret) = (address.clone(), secret.clone());
            let body = json!({ "app": name, "name": actor, "code": served.code, "subject": args["subject"].as_str().or(who.subject.as_deref()).filter(|_| actor != "network"), "message": message }).to_string();
            async move {
                let (status, answer) = crate::bindings::edge::run(&address, "/network/move", body, &secret, "network").await?;
                match (status, answer["failed"].as_str()) {
                    (200, None) => Ok(answer),
                    (_, why) => Err(format!("the network's edge answered {status}: {}", why.unwrap_or("")))
                }
            }
        };
        let mut copied = 0;
        for _ in 0..3 {
            // Reads the database as of the log's end, into a SQLite file of this server's scratch space.
            let (b, p) = (bucket.clone(), prefix.clone());
            let (read, manifest, file) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
                let file = tempfile_in_scratch();
                let read = export::read(&*b, &p, &Codec::Plain, &file)?;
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
                    return Err(format!("{name}'s copy on Workers doesn't match the bucket's: {finished}"));
                }
            }
            let _ = std::fs::remove_file(&file);
            copied = read.number;
            let (b, p) = (bucket.clone(), prefix.clone());
            let end = tokio::task::spawn_blocking(move || -> anyhow::Result<u64> {
                let file = tempfile_in_scratch();
                let end = export::read(&*b, &p, &Codec::Plain, &file)?.number;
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
        let mut switched = self.workers_tool(&json!({ "app": name, "subject": args["subject"], "on": true }), who).await?;
        switched["copied"] = json!(copied);
        Ok(switched)
    }
}

/// A file name in this server's scratch space for a database being read out.
fn tempfile_in_scratch() -> std::path::PathBuf {
    let mut id = [0u8; 8];
    getrandom::fill(&mut id).expect("the OS has randomness");
    std::env::temp_dir().join(format!("move-{}.sqlite", hex::encode(id)))
}
