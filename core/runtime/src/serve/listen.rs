//! What the server tells the clients watching it: `notifications/one/<what>`
//! to each device that said it's watching and reads what changed (`client::watched::tells`), and to the browsers
//! listening through the network's edge as server-sent events (`GET /server/listen`, `core/edge/origin.ts`).
use super::{Principal, Server, is_link, led};
use serde_json::{Value, json};
use futures::{Stream, StreamExt, stream};
use std::convert::Infallible;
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
    pub fn tell(&self, what: &str, params: Value, whose: Option<&str>) {
        let message = json!({ "jsonrpc": "2.0", "method": format!("notifications/one/{what}"), "params": params }).to_string();
        let _ = self.told.send(message.clone());
        let Some(me) = self.me.get().and_then(Weak::upgrade) else { return };
        let tools: Option<Vec<String>> = params["tools"]
            .as_array()
            .map(|tools| tools.iter().filter_map(|t| t.as_str().map(String::from)).collect());
        let watching: Vec<_> = self.devices.lock().unwrap().iter().map(|(k, w)| (k.clone(), w.clone())).collect();
        for (key, watcher) in watching.into_iter().filter(|(_, w)| {
            client::watched::tells(Some(&w.user), w.reads.as_ref(), whose, params["app"].as_str(), tools.as_deref())
        }) {
            let (server, message) = (me.clone(), message.clone());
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
    pub fn changed_by(&self, app: &str, def: &Value, who: &Principal) {
        if def["kind"] != "mutation" {
            return;
        }
        let served = self.served(app);
        let agent_files = served.as_ref().is_some_and(|served| {
            served.described["triggers"].as_array().into_iter().flatten().any(|t| t["kind"] == "hook" && t["hook"] == "agent_files")
        });
        let own_network = served.as_ref().is_some_and(|served| served.described["app"]["own"] == "network");
        self.told_changed(&json!({ "app": app, "changes": def["changes"], "subject": who.subject, "agent_files": agent_files, "own_network": own_network }));
    }

    /// Tells the clients a call concerns that something changed, as the network's edge says after a call of an app on
    /// Workers that it answered itself (`notifications/one/changed`, `core/edge/mcp/front.ts`) and `changed_by` says after
    /// a call this server answered: `params` say the `app`, the tools it `changes` or none, whose it was (`subject`), and
    /// whether the app lists agent files (`agent_files`) and keeps the network's data apart from each person's (`own_network`).
    pub fn told_changed(&self, params: &Value) {
        let Some(app) = params["app"].as_str() else { return };
        let mut told = json!({ "library": self.code().library().code, "apps": {}, "app": app });
        if let Some(changes) = params["changes"].as_array() {
            if changes.is_empty() {
                return;
            }
            told["tools"] = changes.iter().filter_map(|c| c.as_str()).map(|c| format!("{app}_{c}")).collect();
        }
        let whose = params["subject"].as_str().and_then(|s| match led(s) {
            Some(owner) => Some(owner),
            None => (!is_link(s) && s.starts_with("users/")).then_some(s),
        });
        self.tell("changed", told, whose);
        if params["agent_files"] == true {
            let target = if params["own_network"] == true { None } else { whose };
            self.tell("changed", json!({ "library": self.code().library().code, "apps": {}, "tools": ["agent_files"] }), target);
        }
    }

    /// Tells the clients watching that the apps moved: the version each
    /// app runs at, by who it's for, so a client asks again for its files and loads the open pages that are stale.
    pub fn told_apps(&self) {
        let mut apps = serde_json::Map::new();
        for app in self.apps.read().unwrap().values() {
            apps.entry(app.owner.clone()).or_insert_with(|| json!({}))[&app.name] = json!(app.code);
        }
        self.tell("changed", json!({ "library": self.code().library().code, "apps": apps }), None);
    }

    /// The network's update, told to the clients watching as it changes, from the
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
        self.tell("changed", json!({ "library": self.code().library().code, "apps": {}, "tools": ["builds"] }), None);
    }

    /// What this server tells from now on, as the body of a server-sent events response: a comment at once, so whoever
    /// listens knows it's open, and every `KEEP` it says nothing.
    pub fn events(&self) -> impl Stream<Item = Result<Vec<u8>, Infallible>> + Send + 'static {
        let first = stream::once(async { Ok(b": listening\n\n".to_vec()) });
        let rest = stream::unfold(self.told.subscribe(), |mut told| async move {
            let chunk = match tokio::time::timeout(KEEP, told.recv()).await {
                Ok(Ok(message)) => format!("event: message\ndata: {message}\n\n").into_bytes(),
                // One that fell behind missed some, as one that connects again does: it's told nothing of it.
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => b": behind\n\n".to_vec(),
                Ok(Err(broadcast::error::RecvError::Closed)) => return None,
                Err(_) => b": listening\n\n".to_vec(),
            };
            Some((Ok(chunk), told))
        });
        first.chain(rest)
    }
}
