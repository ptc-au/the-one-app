//! Demo mode: the client answers in place of its network, from what the program ships with, so nothing leaves the device.
//! It's for whoever can't sign in to a network but must see its app work, such as an app store's reviewer. The program
//! supplies the network's answers (`Demo`), and the client then asks no server, address or relay: the requests it would
//! send are answered by `Demo::answer`, the files of apps by `Demo::file`, and every other way out (`web`, the device's
//! link and its peer endpoint) is closed until the client leaves demo mode.

use std::sync::{Arc, RwLock};

use anyhow::Result;
use serde_json::{Value, json};

use crate::Client;
use crate::state::{Connection, State};

/// What a network answers in demo mode, kept on the device.
#[async_trait::async_trait]
pub trait Demo: Send + Sync {
    /// The result of the JSON-RPC `method` with `params`, or the error it's refused with (`RpcError`'s JSON-RPC error).
    async fn answer(&self, method: &str, params: &Value) -> Result<Value, Value>;

    /// An app's file, `ui://<app>/<version>/<path>`: its type and its bytes.
    fn file(&self, uri: &str) -> Option<(String, Vec<u8>)>;
}

static DEMO: RwLock<Option<Arc<dyn Demo>>> = RwLock::new(None);

/// What answers in place of the network while the client is in demo mode.
pub fn demonstrating() -> Option<Arc<dyn Demo>> {
    DEMO.read().expect("nothing panics holding it").clone()
}

/// A JSON-RPC response to `request`, from `demo`'s answer to it: none for a notification, which has no id.
pub(crate) async fn respond(demo: &dyn Demo, request: &Value) -> Vec<u8> {
    let Some(id) = request.get("id") else { return Vec::new() };
    let method = request["method"].as_str().unwrap_or_default();
    let response = match demo.answer(method, &request["params"]).await {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
        Err(error) => json!({"jsonrpc": "2.0", "id": id, "error": error}),
    };
    response.to_string().into_bytes()
}

/// Has the clients this program opens next start in demo mode, answered by `demo`, so none asks a network as it opens.
pub fn demonstrate_from_start(demo: Arc<dyn Demo>) {
    *DEMO.write().expect("nothing panics holding it") = Some(demo);
}

impl Client {
    /// Puts this client in demo mode, answered by `demo`: it's in its network from here, whatever it was, and the
    /// answers it kept of the network aren't read, nor are the demo's kept where the network's are.
    pub fn demonstrate(&self, demo: Arc<dyn Demo>) {
        demonstrate_from_start(demo);
        let _ = std::fs::remove_dir_all(self.home.join("demo-cache"));
        self.state.send_replace(State::SignedIn { connection: Connection::Online });
        // Its endpoint, if it's up, has reached a relay.
        let peer = self.peer.clone();
        self.runtime.spawn(async move { peer.close().await });
    }

    /// Takes this client out of demo mode: it asks its network again, from where a device opens, and everything the
    /// demo answered is forgotten.
    pub fn leave_demo(&self) {
        *DEMO.write().expect("nothing panics holding it") = None;
        let _ = std::fs::remove_dir_all(self.home.join("demo-cache"));
        *self.listed.lock().expect("no ask panics") = None;
        self.state.send_replace(State::Opening { connection: Connection::Connecting });
        self.relinked.notify_one();
        self.start_peer();
    }

    /// Starts the endpoint other devices reach this one by, if this client has tools of the device's own and a
    /// network. It isn't started in demo mode, as it would reach a relay.
    pub(crate) fn start_peer(&self) {
        if self.tools.is_empty() || self.link().network.is_none() || demonstrating().is_some() {
            return;
        }
        let (peer, me) = (self.peer.clone(), self.me.clone());
        self.runtime.spawn(async move {
            if let Some(client) = me.upgrade() {
                let _ = peer.start_listener(&client).await;
            }
        });
    }
}
