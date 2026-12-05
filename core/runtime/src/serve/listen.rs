//! What the server tells the clients watching it, as One Core's `OneCore.Server.tell/3` does: `notifications/one/<what>`
//! to each device that said it's watching and reads what changed (`client::watched::tells`), and to the browsers
//! listening through the network's edge as server-sent events (`GET /server/listen`, `core/edge/origin.ts`).
use super::{Principal, Server, is_link, led};
use serde_json::{Value, json};
use std::io::Read;
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::broadcast;

/// How often a listening stream says something when the server doesn't: Cloudflare ends a response that sends nothing
/// for 100 seconds.
const KEEP: Duration = Duration::from_secs(30);

/// How many of what it tells wait for a stream that's behind; one further behind misses them, as one that connects
/// again does.
pub const TOLD: usize = 64;

impl Server {
    /// Tells every client watching this server that it concerns `notifications/one/<what>`, with `params`: a change
    /// to `whose` data, a user's, or with `None`, everyone's, to `app`'s tools or only the `tools` it names, or with
    /// neither, anything.
    pub fn tell(self: &Arc<Self>, what: &str, params: Value, whose: Option<&str>) {
        let message = json!({ "jsonrpc": "2.0", "method": format!("notifications/one/{what}"), "params": params }).to_string();
        let _ = self.told.send(message.clone());
        let tools: Option<Vec<String>> = params["tools"]
            .as_array()
            .map(|tools| tools.iter().filter_map(|t| t.as_str().map(String::from)).collect());
        let watching: Vec<_> = self.devices.lock().unwrap().iter().map(|(k, w)| (k.clone(), w.clone())).collect();
        for (key, watcher) in watching.into_iter().filter(|(_, w)| {
            client::watched::tells(Some(&w.user), w.reads.as_ref(), whose, params["app"].as_str(), tools.as_deref())
        }) {
            let (server, message) = (self.clone(), message.clone());
            self.rt.spawn(async move {
                if let Ok(reached) = server.reach(&key, &watcher.address).await {
                    client::notify(reached.connection(), message.as_bytes()).await;
                }
            });
        }
    }

    /// After a call that isn't `internal`, the clients it concerns are told something changed, as One Core's `Mcp`
    /// does after a tool that doesn't only read: the tool's app, or only the reads its tool says it changes
    /// (`changes`, none tells nobody), and for an app that keeps each person's data apart, only whoever it was for.
    pub fn changed_by(self: &Arc<Self>, app: &str, def: &Value, who: &Principal) {
        if def["kind"] != "mutation" {
            return;
        }
        let mut params = json!({ "library": self.library().code, "apps": {}, "app": app });
        if let Some(changes) = def["changes"].as_array() {
            if changes.is_empty() {
                return;
            }
            params["tools"] = changes.iter().filter_map(|c| c.as_str()).map(|c| format!("{app}_{c}")).collect();
        }
        let whose = who.subject.as_deref().and_then(|s| match led(s) {
            Some(owner) => Some(owner),
            None => (!is_link(s) && s.starts_with("users/")).then_some(s),
        });
        self.tell("changed", params, whose);
    }

    /// Tells the clients watching that the apps moved, as One Core's `OneCore.Apps.changed/5` does: the version each
    /// app runs at, by who it's for, so a client asks again for its files and loads the open pages that are stale.
    pub fn told_apps(self: &Arc<Self>) {
        let mut apps = serde_json::Map::new();
        for app in self.apps.read().unwrap().values() {
            apps.entry(app.owner.clone()).or_insert_with(|| json!({}))[&app.name] = json!(app.code);
        }
        self.tell("changed", json!({ "library": self.library().code, "apps": apps }), None);
    }

    /// The network's update, told to the clients watching as it changes (`OneCore.Release.instructed/1`), from the
    /// edge or as it says this server's status.
    pub fn tell_updates(self: &Arc<Self>) {
        let (mut updates, server) = (self.network_update.subscribe(), Arc::downgrade(self));
        self.rt.spawn(async move {
            let mut told = Value::Null;
            while updates.changed().await.is_ok() {
                let update = updates.borrow_and_update().clone();
                if update.is_null() || update == told {
                    continue;
                }
                let Some(server) = Weak::upgrade(&server) else { return };
                server.tell("update", update.clone(), None);
                told = update;
            }
        });
    }

    /// Tells the clients watching that this server's build or status changed: what only `builds` answers.
    pub fn tell_built(self: &Arc<Self>) {
        self.tell("changed", json!({ "library": self.library().code, "apps": {}, "tools": ["builds"] }), None);
    }

    /// What this server tells from now on, as the body of a server-sent events response: a comment at once, so whoever
    /// listens knows it's open, and every `KEEP` it says nothing.
    pub fn events(self: &Arc<Self>) -> Events {
        Events { told: self.told.subscribe(), rt: self.rt.clone(), pending: b": listening\n\n".to_vec(), at: 0 }
    }
}

pub struct Events {
    told: broadcast::Receiver<String>,
    rt: tokio::runtime::Handle,
    pending: Vec<u8>,
    at: usize,
}

impl Read for Events {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if self.at == self.pending.len() {
            let next = self.rt.block_on(async { tokio::time::timeout(KEEP, self.told.recv()).await });
            self.pending = match next {
                Ok(Ok(message)) => format!("event: message\ndata: {message}\n\n").into_bytes(),
                // One that fell behind missed some, as one that connects again does: it's told nothing of it.
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => b": behind\n\n".to_vec(),
                Ok(Err(broadcast::error::RecvError::Closed)) => return Ok(0),
                Err(_) => b": listening\n\n".to_vec(),
            };
            self.at = 0;
        }
        let n = out.len().min(self.pending.len() - self.at);
        out[..n].copy_from_slice(&self.pending[self.at..self.at + n]);
        self.at += n;
        Ok(n)
    }
}
