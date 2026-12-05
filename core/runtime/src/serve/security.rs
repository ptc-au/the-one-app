//! What the security apps (Sign-In, Encryption, the Vault) are given beyond every app's bindings: the network's edge,
//! asked as this server (`env.EDGE`, `env.NETWORK.edge()`), the network's servers by name (`env.NETWORK.servers()`),
//! its first owner (`env.USERS`), who called by the program they called from (`ctx.caller.client`, `xWing`), and the
//! Vault's secrets, which only the network's edge opens (`env.SECRETS`).
use super::{Principal, Server};
use crate::bindings::edge;
use crate::bindings::{PlatformAnswer, PlatformCall};
use crate::database::bucket::BucketStore;
use serde_json::{Value, json};

/// What the call that asks shows of its person's asking: what their device signed, which the edge checks.
fn signed(who: &Principal) -> Value {
    who.caller["client"]["signed"].clone()
}

/// The bindings this module answers.
pub fn answers(what: &str) -> bool {
    ["network.edge", "network.servers", "edge.fetch", "users.firstOwner", "users.rename"].contains(&what)
        || what.starts_with("secrets.")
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
    pub(super) async fn security(&self, call: &PlatformCall, who: &Principal) -> PlatformAnswer {
        let args = &call.args;
        let answer = match call.what.as_str() {
            "network.servers" => self.servers().await?,
            "users.firstOwner" => self.network_owner().await?,
            "users.rename" => {
                self.rename(args["from"].as_str().unwrap_or_default(), args["to"].as_str().unwrap_or_default()).await?
            }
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
            "secrets.seal" => {
                // Each field given as its value, as its person's device sealed it to the edge (`typed`, which no
                // server opens; `secret: false` where their device signed that it isn't one, which comes back as it
                // is), as one sealed already (`from` another item of its owner's, as a sign-in's tokens move), or as a
                // key made at the edge.
                let fields: serde_json::Map<String, Value> = args["fields"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .map(|(field, given)| {
                        let given = match given {
                            Value::String(value) => json!({ "value": value }),
                            given if given["random"] == 32 => json!({ "random": 32 }),
                            given if given["typed"].is_string() => json!({ "typed": given["typed"], "secret": given["secret"] }),
                            given if given["from"].is_string() => json!({ "sealed": given["sealed"], "artifact": given["from"] }),
                            given => json!({ "sealed": given["sealed"] }),
                        };
                        (field.clone(), given)
                    })
                    .collect();
                if fields.is_empty() {
                    return Ok((json!({}), None));
                }
                let body = json!({ "artifact": args["item"], "fields": fields, "hosts": args["hosts"], "signed": signed(who) });
                self.vault("seal", body).await?["sealed"].take()
            }
            "secrets.handOver" => {
                let (secret, to) = (&args["secret"], &args["to"]);
                let to = json!({ "device": to["device"], "x_wing": to["xWing"], "about": to["handle"] });
                let artifact = secret["item"]
                    .as_str()
                    .ok_or_else(|| refused("Only a Vault item's secret is handed to a device"))?;
                let body = json!({ "artifact": artifact, "field": secret["field"], "sealed": secret["sealed"], "to": to, "signed": signed(who) });
                self.vault("open", body).await?["sealed"].take()
            }
            "secrets.jwt" => {
                let key = &args["key"];
                let body = json!({ "artifact": key["item"], "field": key["field"], "sealed": key["sealed"], "claims": args["claims"], "signed": signed(who) });
                self.vault("jwt", body).await?["jwt"].take()
            }
            "secrets.crypt" => {
                let (what, key) = (args["op"].as_str().unwrap_or_default(), &args["key"]);
                if !matches!(what, "encrypt" | "decrypt") {
                    return Err(refused(format!("A key encrypts or decrypts, not {what}")));
                }
                let body = json!({
                    "artifact": key["item"], "field": key["field"], "key": { "sealed": key["sealed"] },
                    "data": args["data"], "aad": args["aad"], "signed": signed(who),
                });
                self.vault(what, body).await?["data"].take()
            }
            "secrets.fetch" => {
                // A web request with the item's fields filled in where it says `{{field}}`, made by the edge
                // (`Vault.Secrets.fetch/4`): what the site said, any secret it said back blotted out, and why the edge
                // opened a secret for nobody's asking, where it did.
                let body = json!({ "artifact": args["item"], "fields": args["fields"], "request": args["request"], "signed": signed(who) });
                let answer = self.vault("fetch", body).await?;
                let bytes = match answer["body_base64"].as_str() {
                    Some(b64) => {
                        use base64::Engine;
                        base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?
                    }
                    None => answer["body"].as_str().unwrap_or_default().as_bytes().to_vec(),
                };
                let said =
                    json!({ "status": answer["status"], "headers": answer["headers"], "unproven": answer["unproven"] });
                return Ok((said, Some(bytes.into())));
            }
            "secrets.token" => {
                let asked = &args["request"];
                let secret: serde_json::Map<String, Value> = asked["secret"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    // Another item's may give one, as the person's own OAuth client gives its client_secret: the edge
                    // opens it as that item's field (`artifact`, `field`), which it was sealed as.
                    .map(|(field, kept)| {
                        let mut given = json!({ "sealed": kept["sealed"] });
                        if kept["item"].is_string() {
                            given["artifact"] = kept["item"].clone();
                            given["field"] = kept["field"].clone();
                        }
                        (field.clone(), given)
                    })
                    .collect();
                let body = json!({
                    "artifact": args["item"], "url": asked["url"], "form": asked["form"], "secret": secret,
                    "hosts": asked["hosts"], "signed": signed(who),
                });
                let answer = self.vault("token", body).await?;
                let mut given = json!({ "status": answer["status"] });
                for (from, to) in [
                    ("error", "error"),
                    ("sealed", "sealed"),
                    ("expires_in", "expiresIn"),
                    ("claims", "claims"),
                    ("unproven", "unproven"),
                ] {
                    if !answer[from].is_null() {
                        given[to] = answer[from].clone();
                    }
                }
                given
            }
            what => return Err(format!("this server has no {what}")),
        };
        Ok((answer, None))
    }

    /// Asks the Vault's edge to do `what` with an item's secrets (`apps/vault/edge/secrets.ts`), signed as this server,
    /// with a nonce it spends once, as One Core's `Vault.Secrets.ask!/2`: its answer, or what it refused, which never
    /// holds a secret. One it refused for want of a call its person's device signed, or a grant of theirs, is
    /// `VAULT_AWAY`.
    async fn vault(&self, what: &str, mut body: Value) -> Result<Value, String> {
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
        body["nonce"] = json!(hex::encode(nonce));
        if !self.config.outside.is_empty() {
            body["outside"] = json!(self.config.outside);
        }
        match self.ask_edge(&format!("/vault/secrets/{what}"), body.to_string()).await? {
            (200, answer) => Ok(answer),
            (422, answer) => Err(match answer["unproven"].as_str() {
                Some(why) => json!({ "name": "StatusError", "code": "permission_denied", "reason": "VAULT_AWAY", "message": why }).to_string(),
                None => refused(answer["error"].as_str().unwrap_or("The network's edge refused that")),
            }),
            (status, _) => Err(format!("The network's edge couldn't do that with the Vault's secrets ({status}).")),
        }
    }

    /// POSTs `body` to the network's edge at `path`, signed as this server, which it believes as one of the network's
    /// own (`env.EDGE`): the status and the JSON it answered, never asked again by itself.
    pub(super) async fn ask_edge(&self, path: &str, body: String) -> Result<(u16, Value), String> {
        let address = self.config.address.as_deref().ok_or_else(|| refused("This network has no edge"))?;
        edge::ask(address, path, body, &self.secret().map_err(refused)?, "network").await
    }

    /// `env.NETWORK.servers()`: the network's own servers, as its list says them, each acting for it (`members`), with
    /// what its machine is called.
    pub(super) async fn servers(&self) -> Result<Value, String> {
        let bucket = self.config.bucket.clone();
        tokio::task::spawn_blocking(move || {
            let read =
                |key: &str| bucket.read(key).ok().flatten().and_then(|(b, _)| serde_json::from_slice::<Value>(&b).ok());
            let listed =
                read("network/servers").and_then(|l| serde_json::from_value::<Vec<String>>(l).ok()).unwrap_or_default();
            let own = listed.into_iter().filter(|k| {
                read(&format!("servers/{k}/members"))
                    .is_some_and(|m| m.as_array().is_some_and(|m| m.iter().any(|m| m == "network")))
            });
            Value::Array(
                own.map(|k| json!({ "key": k, "device": null, "name": read(&format!("servers/{k}/name")) })).collect(),
            )
        })
        .await
        .map_err(|e| e.to_string())
    }
}
