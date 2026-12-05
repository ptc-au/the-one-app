//! One Core's tools for the platform's builds (`OneCore.Tools.Builds`): which build each server and device runs and
//! the latest of each (`builds`), the latest for a kind of machine (`download`), and Software Update's Update Now
//! (`update`), as each server says what it is at the edge (`presence`) and in `servers/<key>/build`.
use super::{Principal, Server, daemon, presence};
use crate::database::bucket::BucketStore;
use serde_json::{Map, Value, json};
use std::time::Duration;

/// The kinds of machine the core's release makes builds for (`OneCore.Builds`).
const TARGETS: [&str; 4] = ["linux-x86_64", "linux-aarch64", "macos-aarch64", "windows-x86_64"];

/// How long Update Now waits for the network's update to finish: a restart is seconds, and each server restarts in turn.
const UPDATE_NOW: Duration = Duration::from_secs(600);

/// What the edge says of a server, and what a server said of its update, which isn't what it's doing once it's quiet.
const PRESENCE: [&str; 6] = ["connected", "server_membership", "server_daemon_status", "server_ready", "server_ready_reason", "last_seen"];
const UPDATE: [&str; 3] = ["server_update_status", "server_update_stage", "went_back"];

impl Server {
    /// This server's build, as the program that started it says (`ONE_BUILD`).
    pub fn build_name(&self) -> String {
        std::env::var("ONE_BUILD").unwrap_or_else(|_| concat!("runtime-", env!("CARGO_PKG_VERSION")).into())
    }

    /// Asks the network's edge `path`, signed as this server, with `body` (a POST) or none (a GET), and gives its
    /// status, its `one-version` header and what it answered.
    async fn edge_request(&self, path: &str, query: &[(&str, String)], body: Option<String>) -> Result<(u16, Option<String>, Value), String> {
        let address = self.config.address.clone().ok_or("This server has no edge address")?;
        let key = client::key(&self.config.work.join("key")).map_err(|e| e.to_string())?;
        let network = client::Network { address: address.clone(), token: presence::token("network") };
        let web = client::web().map_err(|e| e.to_string())?;
        let url = format!("{}{path}", address.trim_end_matches('/'));
        let signed_body = body.clone().unwrap_or_default();
        let mut request = match body {
            Some(body) => web.post(url).body(body),
            None => web.get(url).query(query),
        };
        for (name, value) in network.signed(&key, path, &signed_body).map_err(|e| e.to_string())? {
            request = request.header(name, value);
        }
        let response = request.timeout(Duration::from_secs(30)).send().await.map_err(|e| e.to_string())?;
        let status = response.status().as_u16();
        let version = response.headers().get("one-version").and_then(|v| v.to_str().ok()).map(String::from);
        Ok((status, version, response.json().await.unwrap_or(Value::Null)))
    }

    fn read_json(&self, blob: &str) -> Value {
        self.config.bucket.read(blob).ok().flatten().and_then(|(b, _)| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null)
    }

    /// `download`: the latest builds for the kind of machine `target`, each with its link (`OneCore.Builds.download/1`).
    pub async fn download(&self, target: &str) -> Result<Value, String> {
        daemon::released(target).await.map(Value::Object).map_err(|e| format!("The core's builds for {target} couldn't be read: {e:#}"))
    }

    /// `builds`: which build each of the network's servers and each of whoever asks' devices runs, as each said and the
    /// edge says now, the latest of each kind, and the network's update (`OneCore.Tools.Builds.list/2`).
    pub async fn builds(&self, who: &Principal) -> Result<Value, String> {
        let by = who.actor.clone().ok_or("Only a person's devices are listed")?;
        let bucket = self.config.bucket.clone();
        let devices_at = format!("{by}/devices/");
        let (keys, devices) = {
            let bucket = bucket.clone();
            tokio::task::spawn_blocking(move || {
                let keys: Vec<String> = bucket.read("network/servers").ok().flatten().and_then(|(b, _)| serde_json::from_slice(&b).ok()).unwrap_or_default();
                (keys, bucket.list(&devices_at).unwrap_or_default())
            })
            .await
            .map_err(|e| e.to_string())?
        };
        let named: Vec<String> = devices.iter().filter_map(|d| d.rsplit('/').next().map(String::from)).chain(keys.iter().cloned()).collect();
        let asked = [("keys", named.join(","))];
        let (edge, update, latest) = tokio::join!(
            self.edge_request("/presence", &asked, None),
            self.edge_request("/relay/update", &[], None),
            latest(),
        );
        let (edge_build, edge) = match edge {
            Ok((200, version, edge)) => (version, edge),
            _ => (None, json!({})),
        };
        let servers: Vec<Value> = keys
            .iter()
            .map(|key| {
                let mut server = self.read_json(&format!("servers/{key}/build"));
                if !server.is_object() {
                    server = json!({});
                }
                let at = &edge["presence"][key];
                for field in PRESENCE {
                    if !at[field].is_null() {
                        server[field] = at[field].clone();
                    }
                }
                server["server"] = json!(key);
                server["name"] = self.read_json(&format!("servers/{key}/name"));
                // One that isn't connected said its update as of when it was last seen.
                if server["connected"] == false {
                    let mut said = json!({ "at": server["last_seen"] });
                    for field in UPDATE {
                        if let Some(value) = server.as_object_mut().and_then(|s| s.remove(field)) {
                            said[field] = value;
                        }
                    }
                    server["last_said"] = said;
                }
                server
            })
            .collect();
        let devices: Vec<Value> = devices
            .iter()
            .filter_map(|blob| {
                let mut info = self.read_json(blob);
                let device = blob.rsplit('/').next()?;
                let at = &edge["presence"][device];
                info["device"] = json!(device);
                for field in ["connected", "last_seen"] {
                    if !at[field].is_null() {
                        info[field] = at[field].clone();
                    }
                }
                info.is_object().then_some(info)
            })
            .collect();
        let network = match update {
            Ok((200, _, mut network)) if network.is_object() => {
                let behind: Vec<Value> = servers
                    .iter()
                    .filter(|s| s["installed"] == true && s["connected"] == true)
                    .filter(|s| {
                        let status: client::serve::Status = serde_json::from_value((*s).clone()).unwrap_or_else(|_| empty_status());
                        let target = presence::target(&network, &status);
                        !(s["build"].as_str().map(String::from) == target.build)
                    })
                    .map(|s| s["name"].clone())
                    .collect();
                network["behind"] = json!(behind);
                network
            }
            _ => Value::Null,
        };
        let protocol: Value = serde_json::from_str(include_str!("../../../protocol.json")).expect("core/protocol.json");
        Ok(json!({
            "server": self.config.key,
            "build": self.build_name(),
            "protocol": protocol,
            "network": network,
            "edge": edge_build,
            "edge_protocol": edge["protocol"],
            "active": edge["active"],
            "latest": latest,
            "servers": servers,
            "devices": devices,
            "apps": "synced",
            "waiting": [],
        }))
    }

    /// `update`: Software Update's Update Now: tells the network's updater to take every server to the latest build,
    /// and answers once the network's update says it's up to date, or after `UPDATE_NOW` (`OneCore.Release.update_now/0`).
    pub async fn update_now(&self, who: &Principal) -> Result<Value, String> {
        if who.subject.as_deref() != Some("network") && !self.config.owners.iter().any(|o| Some(o) == who.actor.as_ref()) {
            return Err("Only the network's owners update it".into());
        }
        let mut told = self.network_update.subscribe();
        let (status, _, mut network) = self.edge_request("/relay/update", &[], Some(json!({ "now": true }).to_string())).await?;
        if status != 200 {
            return Err(format!("The network's updater wasn't told: the edge said {status}: {network}"));
        }
        let until = tokio::time::Instant::now() + UPDATE_NOW;
        while network["network_update_status"] != "up_to_date" {
            match tokio::time::timeout_at(until, told.changed()).await {
                Ok(Ok(())) => network = told.borrow_and_update().clone(),
                _ => break,
            }
        }
        let text = software_update(&network);
        Ok(json!({ "content": [{ "type": "text", "text": text }], "structuredContent": { "network": network } }))
    }
}

fn empty_status() -> client::serve::Status {
    serde_json::from_value(json!({ "server_membership": "inactive", "server_daemon_status": "starting", "server_update_status": "up_to_date" }))
        .expect("a status")
}

/// The latest build of each name, for every kind of machine, without their links (`OneCore.Builds.latest/0`).
async fn latest() -> Value {
    let lists = futures::future::join_all(TARGETS.iter().map(|t| daemon::released(t))).await;
    let mut latest = Map::new();
    for (target, list) in TARGETS.iter().zip(lists) {
        for (what, mut build) in list.unwrap_or_default() {
            if let Some(b) = build.as_object_mut() {
                b.remove("link");
            }
            latest.insert(if what == "server-code" { what } else { format!("{what}/{target}") }, build);
        }
    }
    Value::Object(latest)
}

/// The network's update as a person reads it, in Software Update's words (`OneCore.Release.software_update/1`).
pub fn software_update(update: &Value) -> String {
    if update.is_null() {
        return "This network's edge has no updater yet.".into();
    }
    let version = update["build"].as_str().unwrap_or_default().split('+').next().unwrap_or_default();
    let mut said = vec![match update["network_update_status"].as_str() {
        Some("up_to_date") => format!("Up to date · {version}"),
        _ => format!("Updating… {} of {}", update["done"], update["of"]),
    }];
    for went in update["went_back"].as_array().into_iter().flatten() {
        said.push(format!("{} didn't update: {}", went["name"].as_str().unwrap_or_default(), went["why"].as_str().unwrap_or_default()));
    }
    match (update["edge_update"]["status"].as_str(), update["edge_update"]["why"].as_str()) {
        (Some("needs_setup"), Some(why)) => said.push(format!("The network's address needs setting up to update itself: {why}")),
        (Some("failed"), Some(why)) => said.push(format!("The network's address didn't update: {why}")),
        _ => {}
    }
    said.join(" · ")
}
