//! The runtime as one of the network's servers: it joins the network as a server given the network's keys does as it
//! first starts (`OneCore.Servers.joined?/2`, `started/4`), so its key is on the network's list and acts for the
//! network. One Core's servers then believe who it says a call is by and for and which app makes it (`_meta.actor`,
//! `subject` and `caller`, `OneCore.Mcp`'s `caller/4`), and the edge takes what it signs as a server's (`/vault/fetch`,
//! `/sign-in/ask`). Another app's call it doesn't run goes to one of One Core's servers over iroh, as theirs go to
//! each other.
use super::{Principal, Server};
use crate::database::bucket::{BucketStore, WriteStatus};
use iroh::EndpointAddr;
use serde_json::{Value, json};
use std::sync::Arc;

const NETWORK: &str = "network";

impl Server {
    /// Puts this server, whose key is `key`, on the network's list, acting for the network, and says how to reach it
    /// and what it's called. One that joined before is on it already, and writes only where it's reached now.
    pub(super) async fn join(&self, key: &str, address: &EndpointAddr) -> anyhow::Result<()> {
        let bucket = self.config.bucket.clone();
        let (key, address) = (key.to_string(), serde_json::to_vec(address)?);
        let name = self.config.name.clone();
        tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
            bucket.write(&format!("servers/{key}/address"), &address)?;
            bucket.write(&format!("servers/{key}/name"), json!(name).to_string().as_bytes())?;
            if bucket.write_if_absent(&format!("servers/{key}/members"), json!([NETWORK]).to_string().as_bytes())?
                == WriteStatus::Exists
            {
                let (members, _) = bucket.read(&format!("servers/{key}/members"))?.unwrap_or_default();
                let members: Vec<String> = serde_json::from_slice(&members).unwrap_or_default();
                anyhow::ensure!(
                    members.iter().any(|m| m == NETWORK),
                    "this server's key chose {members:?} before, not the network"
                );
            }
            bucket.update(&format!("{NETWORK}/servers"), &|was| {
                let mut listed: Vec<String> = was.and_then(|w| serde_json::from_slice(w).ok()).unwrap_or_default();
                if !listed.contains(&key) {
                    listed.push(key.clone());
                }
                serde_json::to_vec(&listed).expect("a list")
            })?;
            Ok(())
        })
        .await??;
        Ok(())
    }

    /// One of One Core's servers on the network's list that acts for it and says where it's reached: the first that
    /// isn't this one.
    async fn one_core(&self) -> Result<(String, EndpointAddr), String> {
        let me = self.endpoint.get().map(|e| e.id().to_string()).ok_or("this server isn't on the network yet")?;
        let bucket = self.config.bucket.clone();
        tokio::task::spawn_blocking(move || {
            let read = |key: &str| bucket.read(key).ok().flatten().map(|(b, _)| b);
            let listed: Vec<String> =
                read(&format!("{NETWORK}/servers")).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
            listed
                .into_iter()
                .filter(|k| *k != me)
                .filter(|k| {
                    let members: Vec<String> = read(&format!("servers/{k}/members"))
                        .and_then(|b| serde_json::from_slice(&b).ok())
                        .unwrap_or_default();
                    members.iter().any(|m| m == NETWORK)
                })
                .find_map(|k| Some((k.clone(), serde_json::from_slice(&read(&format!("servers/{k}/address"))?).ok()?)))
                .ok_or_else(|| "None of One Core's servers is on the network's list".to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }

    /// Calls `app`'s `tool` on one of One Core's servers, acting for whoever `who` is, made by the app their caller
    /// names (as its artifact's name, as `OneCore.Mcp` takes `caller`), or by its person: what it answered, or why not.
    pub(super) async fn one_core_call(
        &self,
        app: &str,
        tool: &str,
        args: Value,
        who: &Principal,
    ) -> Result<Value, String> {
        let calling = who.caller["app"].as_str().map(|a| format!("network/apps/{a}"));
        let refused = |why: &str| json!({ "name": "RefusedError", "message": why }).to_string();
        let (key, address) = self.one_core().await.map_err(|e| refused(&e))?;
        let reached = self.reach(&key, &address).await.map_err(|e| refused(&e))?;
        let speaks: Value = serde_json::from_str(include_str!("../../../protocol.json")).expect("core/protocol.json");
        let mut meta = json!({ "actor": who.actor, "subject": who.subject, "caller": calling, "protocol": speaks });
        if let Some(device) = who.caller["device"].as_str() {
            meta["device"] = json!(device);
        }
        if who.caller["client"].is_object() {
            meta["client"] = who.caller["client"].clone();
        }
        let message = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": format!("{app}_{tool}"), "arguments": args, "_meta": meta },
        });
        let answer = reached.ask(message.to_string().as_bytes(), |_| {}).await.map_err(|e| {
            self.reached.lock().unwrap().remove(&key);
            refused(&format!("One Core's server can't be reached: {e:?}"))
        })?;
        let answer: Value = serde_json::from_slice(&answer).map_err(|e| e.to_string())?;
        if !answer["error"].is_null() {
            return Err(refused(answer["error"]["message"].as_str().unwrap_or("it failed")));
        }
        let result = &answer["result"];
        let text = result["content"][0]["text"].as_str().unwrap_or_default();
        if result["isError"] == true {
            return Err(refused(text));
        }
        Ok(match &result["structuredContent"] {
            Value::Null => serde_json::from_str(text).unwrap_or(Value::String(text.into())),
            Value::Object(o) if o.len() == 1 && o.contains_key("text") => o["text"].clone(),
            v => v.clone(),
        })
    }

    /// Sets the network up as its first server starts, as One Core's `Lifecycle.found/1` did: given its first owner
    /// where it has none yet, its apps are deployed for the network (a network being built's from its checkout, any
    /// other's the core's at this build) and the owner is written (`network/owner`, once). Then, as at each start, the
    /// apps that hook `owner` are told who it is, so Permissions' tuple that makes them its owner is there. A collect
    /// leaves out an app that couldn't answer, as One Core's does (`OneCore.Hooks.collect`): one whose database another
    /// server holds, as the network's fallback does while it's active, is told at the next start. Gives its first owner.
    pub(super) async fn set_up(self: &Arc<Self>) -> anyhow::Result<Value> {
        if let Some(owner) = &self.config.first_owner
            && self.network_owner().await.map_err(anyhow::Error::msg)?.is_null()
        {
            match &self.config.apps {
                Some(apps) => self.deploy_folders(apps).await?,
                None => self.update_core_apps().await.map_err(anyhow::Error::msg)?,
            }
            let (bucket, owner) = (self.config.bucket.clone(), owner.clone());
            tokio::task::spawn_blocking(move || bucket.write_if_absent("network/owner", owner.as_bytes())).await??;
        }
        let who = self.network_owner().await.map_err(anyhow::Error::msg)?;
        if who.is_null() {
            return Ok(who);
        }
        let network = Principal {
            actor: None,
            subject: Some(NETWORK.into()),
            caller: json!({ "kind": "housekeeping", "permissions": [] }),
        };
        if let Err(why) = self.hook("collect", "owner", json!({ "who": who }), &network).await {
            eprintln!("Couldn't tell every app who the network's first owner is, so it's told at the next start: {why}");
        }
        Ok(who)
    }
}
