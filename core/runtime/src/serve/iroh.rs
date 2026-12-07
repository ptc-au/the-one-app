//! Direct iroh listener for `one/watch` change subscriptions and server-to-server `ping`.
use super::Server;
use anyhow::Result;
use client::Reached;
use iroh::{Endpoint, EndpointAddr};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

const CONNECT: Duration = Duration::from_secs(10);
const OWNER_KEPT: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub struct Watching {
    pub user: String,
    pub address: EndpointAddr,
    pub name: String,
    pub os: String,
    pub seen: Instant,
    pub reads: Option<BTreeSet<String>>,
}

impl Server {
    pub async fn listen(self: &Arc<Self>, port: u16) -> Result<EndpointAddr> {
        let key = client::key(&self.config.work.join("key"))?;
        let network = self.config.address.clone().map(|address| client::Network { address, token: super::presence::token("network") });
        let endpoint = client::endpoint(key, network.as_ref(), port).await?;
        let address = client::address(&endpoint, network.as_ref())?;
        let _ = self.endpoint.set(endpoint.clone());
        self.join(&endpoint.id().to_string(), &address).await?;
        let me = self.clone();
        self.rt.spawn(async move {
            while let Some(incoming) = endpoint.accept().await {
                let Ok(connection) = incoming.await else { continue };
                let device = connection.remote_id().to_string();
                let me = me.clone();
                tokio::spawn(async move {
                    while let Ok((mut send, mut recv)) = connection.accept_bi().await {
                        let (me, device) = (me.clone(), device.clone());
                        tokio::spawn(async move {
                            let Ok(bytes) = recv.read_to_end(64 << 20).await else { return };
                            let answer = match serde_json::from_slice::<Value>(&bytes) {
                                Ok(message) => me.over_iroh(device, message).await,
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

    async fn over_iroh(self: &Arc<Self>, device: String, message: Value) -> Option<Value> {
        let method = message["method"].as_str().unwrap_or_default();
        if method != "one/watch" {
            return self.handle(&message, false).await;
        }
        let id = message.get("id")?.clone();
        let user = match self.whose(&device).await {
            Ok(Value::String(user)) => user,
            Ok(_) => return Some(super::mcp::error(&id, -32001, "This device isn't signed in here.")),
            Err(why) => return Some(super::mcp::error(&id, -32001, &why)),
        };
        let params = &message["params"];
        let mut devices = self.devices.lock().unwrap();
        match serde_json::from_value::<EndpointAddr>(params["address"].clone()) {
            Ok(address) => {
                let text = |key: &str| params[key].as_str().unwrap_or_default().to_string();
                let (name, os) = (text("name"), text("os"));
                self.named.lock().unwrap().insert(device.clone(), (name.clone(), os.clone()));
                let reads = params["reads"]
                    .as_array()
                    .map(|reads| reads.iter().filter_map(|r| r.as_str().map(String::from)).collect());
                devices.insert(device, Watching { user, address, name, os, seen: Instant::now(), reads });
            }
            Err(_) => {
                devices.remove(&device);
            }
        }
        Some(super::mcp::reply(&id, json!({})))
    }

    async fn whose(&self, device: &str) -> Result<Value, String> {
        if let Some(w) = self.devices.lock().unwrap().get(device) {
            return Ok(json!(w.user));
        }
        if device.len() != 64 || !device.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(Value::Null);
        }
        if let Some((user, _)) = self.owners.lock().unwrap().get(device).filter(|(_, at)| at.elapsed() < OWNER_KEPT) {
            return Ok(json!(user));
        }
        let address = self.config.address.as_deref().ok_or("This network has no address.")?;
        let key = client::key(&self.config.work.join("key")).map_err(|e| e.to_string())?;
        let owner = self.config.owners.first().map(String::as_str).unwrap_or("network");
        let body = json!({ "ask": "whose", "device": device }).to_string();
        let asked = crate::bindings::edge::ask(address, "/sign-in/ask", body, &key, owner);
        let (status, answer) = tokio::time::timeout(Duration::from_secs(2), asked)
            .await
            .map_err(|_| format!("{address} didn't answer in time"))??;
        if status != 200 {
            return Err(crate::bindings::edge::refusal(status, &answer));
        }
        if let Some(why) = answer["error"].as_str() {
            return Err(why.into());
        }
        let who = answer["who"].as_str().filter(|w| w.starts_with("users/"));
        let mut owners = self.owners.lock().unwrap();
        match who {
            Some(who) => owners.insert(device.to_string(), (who.to_string(), Instant::now())),
            None => owners.remove(device),
        };
        Ok(who.map_or(Value::Null, |w| json!(w)))
    }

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

    pub(super) async fn reach(&self, key: &str, address: &EndpointAddr) -> Result<Arc<Reached>, String> {
        if let Some(open) = self.reached.lock().unwrap().get(key).filter(|r| r.open()) {
            return Ok(open.clone());
        }
        let endpoint: &Endpoint = self.endpoint.get().ok_or("this server isn't reached over iroh")?;
        let reached = Arc::new(
            Reached::connect(endpoint, address.clone(), CONNECT)
                .await
                .map_err(|e| format!("It can't be reached: {e:?}"))?,
        );
        self.reached.lock().unwrap().insert(key.to_string(), reached.clone());
        Ok(reached)
    }
}
