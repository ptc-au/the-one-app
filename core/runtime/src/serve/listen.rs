//! What the server tells the clients watching it: `notifications/one/<what>`
//! to each device that said it's watching and reads what changed (`client::watched::tells`), and to the browsers
//! listening through the network's edge as server-sent events (`GET /server/listen`, `core/edge/origin.ts`).
use super::{Server, is_link, led};
use futures::{Stream, StreamExt, stream};
use serde_json::{Value, json};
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
    /// Broadcasts `notifications/one/<what>` to SSE listeners and matching iroh watchers.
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

    /// Fans out a `notifications/one/changed` message from the edge to connected clients.
    pub fn told_changed(&self, params: &Value) {
        let Some(app) = params["app"].as_str() else { return };
        let mut told = json!({ "apps": {}, "app": app });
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
            self.tell("changed", json!({ "apps": {}, "tools": ["agent_files"] }), target);
        }
    }

    /// Broadcasts network update status changes to watching clients.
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

    /// Tells watching clients that this server's build or status changed.
    pub fn tell_built(self: &Arc<Self>) {
        self.tell("changed", json!({ "apps": {}, "tools": ["builds"] }), None);
    }

    /// SSE stream of notifications for `/server/listen`.
    pub fn events(&self) -> impl Stream<Item = Result<Vec<u8>, Infallible>> + Send + 'static {
        let first = stream::once(async { Ok(b": listening\n\n".to_vec()) });
        let rest = stream::unfold(self.told.subscribe(), |mut told| async move {
            let chunk = match tokio::time::timeout(KEEP, told.recv()).await {
                Ok(Ok(message)) => format!("event: message\ndata: {message}\n\n").into_bytes(),
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => b": behind\n\n".to_vec(),
                Ok(Err(broadcast::error::RecvError::Closed)) => return None,
                Err(_) => b": listening\n\n".to_vec(),
            };
            Some((Ok(chunk), told))
        });
        first.chain(rest)
    }
}
