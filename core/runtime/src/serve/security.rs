//! What the security apps (Sign-In, Encryption, the Vault) are given beyond every app's bindings: the network's edge,
//! asked as this server (`env.EDGE`, `env.NETWORK.edge()`), the network's servers by name (`env.NETWORK.servers()`),
//! its first owner (`env.USERS`), and who called by the program they called from (`ctx.caller.client`, `xWing`).
use super::{Principal, Server};
use crate::bindings::{PlatformAnswer, PlatformCall};
use crate::database::bucket::BucketStore;
use crate::bindings::edge;
use serde_json::{Value, json};

/// The bindings this module answers.
pub fn answers(what: &str) -> bool {
    ["network.edge", "network.servers", "edge.fetch", "users.firstOwner"].contains(&what)
}

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

/// Who called, as `ctx.caller` says it of a person: the program they called from by its MCP `clientInfo`, whether it
/// came over the web (not over iroh, as an app's device asks), and the call their device signed (`one/signed`), as
/// One Core's `Mcp.client/2` has it; and the X-Wing key their device published, where its signature is the device's
/// (`OneCore.User.x_wing/2`). A server passing a call on says its client as it was (`_meta.client`).
pub fn client(meta: &Value, iroh: bool, trusted: bool, device: Option<&str>) -> (Value, Option<String>) {
    let client = if trusted && meta.get("actor").is_some() && meta["client"].is_object() {
        meta["client"].clone()
    } else {
        let said = &meta["io.modelcontextprotocol/clientInfo"];
        json!({ "name": said["name"], "web": !iroh, "signed": meta["one/signed"].as_object() })
    };
    let x_wing = (|| {
        let device: iroh::PublicKey = device?.parse().ok()?;
        let published = meta["x_wing"].as_str()?;
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD.decode(published).ok()?;
        let (public, signature) = bytes.split_at_checked(1216)?;
        let signature: [u8; 64] = signature.try_into().ok()?;
        let signed = [b"one/encryption/2/x-wing\n".as_slice(), public].concat();
        device.verify(&signed, &iroh::Signature::from_bytes(&signature)).ok()?;
        Some(published.to_string())
    })();
    (client, x_wing)
}

impl Server {
    pub(super) async fn security(&self, call: &PlatformCall, _who: &Principal) -> PlatformAnswer {
        let args = &call.args;
        let answer = match call.what.as_str() {
            "network.servers" => self.servers().await?,
            "users.firstOwner" => self.network_owner().await?,
            "network.edge" => {
                // The edge's key and the X-Wing key it published, signed by it (`apps/encryption/edge/worker.ts`).
                let (status, edge) = self.ask_edge("/encryption/keys/edge", "{}".into()).await?;
                match (status, edge["edge"].as_str(), edge["x_wing"].as_str()) {
                    (200, Some(key), Some(x_wing)) => json!({ "key": key, "xWing": x_wing }),
                    _ => Value::Null,
                }
            }
            "edge.fetch" => {
                let path = args["path"].as_str().unwrap_or_default();
                if !path.starts_with('/') {
                    return Err(refused(format!("{path} isn't a path at the network's edge")));
                }
                let (status, body) = self.ask_edge(path, args["body"].as_str().unwrap_or_default().to_string()).await?;
                json!({ "status": status, "body": body })
            }
            what => return Err(format!("this server has no {what}")),
        };
        Ok((answer, None))
    }

    /// POSTs `body` to the network's edge at `path`, signed as this server, which it believes as one of the network's
    /// own (`env.EDGE`): the status and the JSON it answered, never asked again by itself.
    async fn ask_edge(&self, path: &str, body: String) -> Result<(u16, Value), String> {
        let address = self.config.address.as_deref().ok_or_else(|| refused("This network has no edge"))?;
        edge::ask(address, path, body, &self.secret().map_err(refused)?, "network").await
    }

    /// `env.NETWORK.servers()`: the network's own servers, as its list says them, each acting for it (`members`), with
    /// what its machine is called.
    async fn servers(&self) -> Result<Value, String> {
        let bucket = self.config.bucket.clone();
        tokio::task::spawn_blocking(move || {
            let read = |key: &str| bucket.read(key).ok().flatten().and_then(|(b, _)| serde_json::from_slice::<Value>(&b).ok());
            let listed = read("network/servers").and_then(|l| serde_json::from_value::<Vec<String>>(l).ok()).unwrap_or_default();
            let own = listed.into_iter().filter(|k| read(&format!("servers/{k}/members")).is_some_and(|m| m.as_array().is_some_and(|m| m.iter().any(|m| m == "network"))));
            Value::Array(own.map(|k| json!({ "key": k, "device": null, "name": read(&format!("servers/{k}/name")) })).collect())
        })
        .await
        .map_err(|e| e.to_string())
    }
}
