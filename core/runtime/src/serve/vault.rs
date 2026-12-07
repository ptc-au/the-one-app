//! One Core's Vault runs on Workers: each owner's is a Durable Object (`core/edge/vault/vault.ts`), which this server
//! passes each call of a Vault tool to (`edge_service`) once it has decided who may make it. Two things it does first,
//! because only it can: reads what a person's browser sent for an item (`save_from_browser`, or a handle of what a
//! browser shows), which is encrypted with the Vault's key, and asks Sign-In which device a person's call is from
//! (`calling`), which the edge can't tell from what it's passed. It answers the edge's `vault.apps`: the apps, and the
//! item types they keep, and `vault.contents`: re-seals contents an item kept before Vault was folded into One Core.
use super::{Principal, Server};
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use crate::database::bucket::BucketStore;
use base64::Engine as _;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

/// The tools where whether a person's call is from their own screen, or `one`, matters (`calling` in `core/edge/vault/tools.ts`).
const CALLING: [&str; 7] = ["set", "save_from_browser", "answer", "access", "remove_field", "request", "sign_in"];

/// The app that makes the call, or `None` for its person themselves (`appOf` in `core/edge/vault/tools.ts`).
fn app_of(who: &Principal) -> Option<&str> {
    if who.caller["kind"] == "link" {
        return None;
    }
    who.caller["app"].as_str().filter(|a| *a != "vault")
}

/// Whose a sign-in is, by its `state`: the owner it was begun for, as `stateOwner` in `core/edge/vault/sign_in.ts` reads it.
fn state_owner(state: &str) -> Option<String> {
    let part = state.split('.').next()?;
    let engine = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let bytes = engine.decode(part).or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(part)).ok()?;
    String::from_utf8(bytes).ok()
}

impl Server {
    /// Any of Vault's tools (public or internal), by its name without `vault_`, or `moved`, Soft Delete's hook.
    pub(crate) async fn vault_tool(&self, tool: &str, args: &Value, who: &Principal) -> Option<Result<Value, String>> {
        Some(self.vault_call(tool, args, who).await)
    }

    pub(super) async fn vault_call(&self, tool: &str, args: &Value, who: &Principal) -> Result<Value, String> {
        // A sign-in comes back for the owner it was begun for, as its link's holder or its person, which Vault checks.
        let subject = if tool == "oauth_callback" {
            state_owner(args["state"].as_str().unwrap_or_default()).ok_or_else(|| refused("This sign-in isn't one this network began."))?
        } else {
            who.subject.clone().ok_or_else(|| refused("A Vault is someone's: this call is nobody's."))?
        };
        // What a browser sent is only ever what this server read of it.
        let mut args = if args.is_object() { args.clone() } else { json!({}) };
        args.as_object_mut().map(|a| a.remove("browser"));
        let mut caller = who.caller.clone();
        if CALLING.contains(&tool) && app_of(who).is_none() && who.caller["kind"] == "person" && who.caller["agent"] != true {
            let mut asking = who.clone();
            asking.caller["app"] = json!("vault");
            let calling = self.apps_call("sign-in", "calling_device", json!({}), &asking).await?;
            caller["calling"] = json!({ "screen": calling["screen"] == true, "cli": calling["cli"] == true });
        }
        let browsed = match tool {
            "save_from_browser" => Some(Value::Object(
                args["fields"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .map(|(name, about)| (name.clone(), json!({ "target": about["target"], "json": about["json"] })))
                    .collect(),
            )),
            "handle" if args["session"].is_string() && !(args["item"].is_string() && args["field"].is_string()) => {
                Some(json!({ "value": { "target": args["target"], "json": args["json"] } }))
            }
            _ => None,
        };
        if let Some(fields) = browsed {
            if app_of(who).is_some() {
                return Err(refused(format!("vault_{tool} is its person's, not an app's.")));
            }
            if subject.starts_with("users/") && who.caller["kind"] == "person" && who.caller["user"].as_str() != Some(subject.as_str()) {
                return Err(refused(format!("{subject}'s Vault is theirs alone.")));
            }
            let fields = strip_nulls(fields);
            let session = args["session"].as_str().unwrap_or_default().to_string();
            let (site, values) = self.from_browser(&subject, who, &session, &fields, args["download"].as_str()).await?;
            args["browser"] = json!({ "site": site, "values": values });
        }
        self.edge_service("vault", tool, &args, &subject, Some(&caller)).await
    }

    /// Reads values captured from a person's browser by Chrome's `upload`, into a blob its device encrypted with their Vault's
    /// key under `<subject>/own/vault/saving/<id>`, which that device opens (no server has the key), then deletes the blob.
    async fn from_browser(
        &self,
        subject: &str,
        who: &Principal,
        session: &str,
        fields: &Value,
        download: Option<&str>,
    ) -> Result<(String, BTreeMap<String, String>), String> {
        if who.caller["kind"] != "person" {
            return Err(refused("A browser is a person's: nobody is asking."));
        }
        let user = who.caller["user"].as_str().unwrap_or_default().to_string();
        let artifact = format!("{subject}/own/vault");
        let mut id = [0u8; 12];
        getrandom::fill(&mut id).map_err(|e| e.to_string())?;
        let key = format!("saving/{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(id));
        let full = format!("{artifact}/{key}");
        let chrome = self.served("chrome").map_or_else(|| "network/apps/chrome".to_string(), |a| format!("{}/apps/chrome", a.owner));
        let mut sharing = who.clone();
        sharing.subject = Some(subject.to_string());
        sharing.caller["app"] = json!("vault");
        self.apps_call("permissions", "share", json!({ "artifact": artifact, "relation": "editor", "who": chrome }), &sharing).await?;
        let mut upload = json!({ "session": session, "artifact": artifact, "key": key, "fields": fields });
        if let Some(download) = download {
            upload["download"] = json!(download);
        }
        let mut browsing = who.clone();
        browsing.subject = Some(user);
        browsing.caller["app"] = json!("vault");
        let result = async {
            let uploaded = self.apps_call("chrome", "upload", upload, &browsing).await?;
            let (bucket, at) = (self.config.bucket.clone(), full.clone());
            let raw = tokio::task::spawn_blocking(move || bucket.read(&at)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
            let Some((bytes, _)) = raw else { return Err("The browser sent nothing.".to_string()) };
            let device = uploaded["device"].as_str().ok_or_else(|| refused("Chrome didn't say which device its browser is on."))?;
            let b64 = base64::engine::general_purpose::STANDARD;
            let asked = json!({ "app": "chrome", "what": "keys.open", "args": { "artifact": artifact, "name": full }, "body": b64.encode(&bytes) });
            let opened = self.device_call(device, "runtime_op", asked, &browsing, std::time::Duration::from_secs(60)).await?;
            let plain = b64.decode(opened["body"].as_str().unwrap_or_default()).map_err(|e| e.to_string())?;
            let sent: Value = serde_json::from_slice(&plain).map_err(|e| e.to_string())?;
            let values: BTreeMap<String, String> = sent["values"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_string()))
                .collect();
            Ok((sent["site"].as_str().unwrap_or_default().to_string(), values))
        }
        .await;
        let (bucket, at) = (self.config.bucket.clone(), full);
        let _ = tokio::task::spawn_blocking(move || bucket.remove(&at)).await;
        result
    }

    /// `vault.apps`, which the edge's Vault asks: every app this server serves, by name, with its title, icon, trust,
    /// owner, whether it uses the Vault, the hooks it hears, and whose it is for the call's subject (`for`, none where they
    /// don't see it); and the item types of the apps they see (`vault.types`).
    pub(super) async fn vault_apps(&self, who: &Principal) -> Result<Value, String> {
        let (types, seen) = tokio::join!(self.vault_types(who), self.seen(who.subject.as_deref()));
        let types = types?;
        let apps: Vec<_> = self.apps.read().unwrap().values().cloned().collect();
        let mut out = Map::new();
        for app in apps {
            let m = &app.described["app"];
            let hooks: Vec<&Value> = app.described["triggers"].as_array().into_iter().flatten().filter(|t| t["kind"] == "hook").map(|t| &t["hook"]).collect();
            out.insert(
                app.name.clone(),
                json!({
                    "title": m["title"].as_str().filter(|t| !t.is_empty()).unwrap_or(&app.name),
                    "icon": self.file(&app, m["icon"].as_str()),
                    "trusted": app.trusted,
                    "owner": app.owner,
                    "vault": m["vault"] == true || m["requires"].get("vault").is_some_and(Value::is_string),
                    "hooks": hooks,
                    "for": seen.get(app.name.as_str()),
                }),
            );
        }
        Ok(json!({ "apps": out, "types": types }))
    }

    /// `vault.contents`, which the edge's Vault asks for an item's contents kept before Vault was folded into One Core,
    /// whose key is an AES key rather than a blob's (`vault.sql` copied it so): opens the blob with it, has a device of the
    /// subject's seal it with the Vault's key (no server holds it) at `<item>/contents/<id>`, deletes the old one, and gives
    /// the new key and size, so no key to it is left in the Vault's plain text. `gone` where no blob it opens is left,
    /// `pending` where none of their devices is online to seal it.
    pub(super) async fn vault_contents(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = who.subject.clone().ok_or_else(|| refused("Whose Vault is it?"))?;
        // The call their person signed that this is done for: a device acts only for one.
        let mut who = who.clone();
        who.caller["client"]["signed"] = args["signed"].clone();
        let who = &who;
        let (id, name, key) = (args["item"].as_str().unwrap_or_default(), args["name"].as_str().unwrap_or_default(), args["key"].as_str().unwrap_or_default());
        let artifact = format!("{subject}/made/vault/{id}");
        let bucket = self.config.bucket.clone();
        let (b64, listed) = (base64::engine::general_purpose::STANDARD, artifact.clone());
        // Where Elixir's item said it is (`$.contents.<name>.blob`), else whatever is under the item's `contents/`.
        let mut candidates = Vec::new();
        let item = format!("{artifact}/item");
        let (read, at) = (bucket.clone(), item.clone());
        let sealed_item = tokio::task::spawn_blocking(move || read.read(&at)).await.map_err(|e| e.to_string())?.ok().flatten();
        let Some(device) = self.device_for(who, "vault", args).await.ok() else { return Ok(json!({ "pending": true })) };
        let sealing = |what: &str, artifact: &str, name: &str, body: &[u8]| {
            json!({ "app": "vault", "what": what, "args": { "artifact": artifact, "name": name }, "body": b64.encode(body) })
        };
        let device = &device;
        let call = |asked: Value| async move {
            let answer = self.device_call(device, "runtime_op", asked, who, std::time::Duration::from_secs(60)).await?;
            base64::engine::general_purpose::STANDARD.decode(answer["body"].as_str().unwrap_or_default()).map_err(|e| e.to_string())
        };
        if let Some((raw, _)) = sealed_item
            && let Ok(plain) = call(sealing("keys.open", &format!("{subject}/made/vault/items"), &item, &raw)).await
            && let Ok(v) = serde_json::from_slice::<Value>(&plain)
            && let Some(blob) = v["contents"][name]["blob"].as_str()
        {
            candidates.push(format!("{subject}/made/vault/{blob}"));
        }
        let read = bucket.clone();
        candidates.extend(tokio::task::spawn_blocking(move || read.list(&format!("{listed}/contents/")).unwrap_or_default()).await.map_err(|e| e.to_string())?);
        let mut fresh = [0u8; 12];
        getrandom::fill(&mut fresh).map_err(|e| e.to_string())?;
        let new_key = format!("contents/{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(fresh));
        let new_full = format!("{artifact}/{new_key}");
        for old in candidates {
            let (read, at, key) = (bucket.clone(), old.clone(), key.to_string());
            let opened = tokio::task::spawn_blocking(move || read.read(&at).ok().flatten().and_then(|(raw, _)| open_chunked(&raw, &key).ok())).await.map_err(|e| e.to_string())?;
            let Some(plain) = opened else { continue };
            let sealed = call(sealing("keys.seal", &format!("{subject}/made/vault/items"), &new_full, &plain)).await?;
            let size = plain.len();
            let (write, at) = (bucket.clone(), new_full.clone());
            tokio::task::spawn_blocking(move || write.write(&at, &sealed).and_then(|_| write.remove(&old))).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
            return Ok(json!({ "key": new_key, "size": size }));
        }
        Ok(json!({ "gone": true }))
    }

    /// The item types of the apps whoever this runs for has (`vault.types`).
    async fn vault_types(&self, who: &Principal) -> Result<Vec<Value>, String> {
        let (parts, seen) = tokio::join!(self.hook("collect", "vault.types", json!({}), who), self.seen(who.subject.as_deref()));
        let parts = parts?;
        let mut names: Vec<String> = parts.as_object().into_iter().flatten().map(|(k, _)| k.clone()).filter(|k| seen.contains_key(k.as_str())).collect();
        names.sort();
        let mut out = Vec::new();
        for name in names {
            let Some(app) = self.served(&name) else { continue };
            let m = &app.described["app"];
            let entries: Vec<&Value> = match &parts[&name] {
                Value::Array(a) => a.iter().collect(),
                other => vec![other],
            };
            for entry in entries {
                let (Some(type_name), Some(prefix), Some(section)) =
                    (entry["name"].as_str(), entry["prefix"].as_str().filter(|s| !s.is_empty()), entry["section"].as_str())
                else {
                    continue;
                };
                out.push(json!({
                    "id": format!("{name}/{type_name}"),
                    "app": name,
                    "title": m["title"].as_str(),
                    "icon": self.file(&app, m["icon"].as_str()).as_str(),
                    "trusted": app.trusted,
                    "name": type_name,
                    "prefix": prefix,
                    "section": section,
                    "component": entry["component"].as_str(),
                    "create": entry.get("create").filter(|v| v.is_object()),
                }));
            }
        }
        Ok(out)
    }
}

/// Opens contents kept before Vault was folded into One Core (7 Dec): Elixir's `sealed.rs` format, a version byte `1`, then
/// 1 MiB AES-256-GCM chunks with the big-endian chunk number in nonce bytes 4..12 and `"last"` as the final chunk's AAD.
fn open_chunked(raw: &[u8], key: &str) -> Result<Vec<u8>, String> {
    const CHUNK: usize = 1024 * 1024;
    const TAG: usize = 16;
    let key = base64::engine::general_purpose::STANDARD.decode(key).map_err(|_| "The contents' key isn't base64".to_string())?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "The contents' key isn't AES-256".to_string())?;
    if raw.len() < 1 + TAG || raw[0] != 1 {
        return Err("These contents aren't Elixir's chunked AES".into());
    }
    let nonce = |n: u64| {
        let mut bytes = [0u8; 12];
        bytes[4..].copy_from_slice(&n.to_be_bytes());
        Nonce::from(bytes)
    };
    let (mut rest, mut n, mut out) = (&raw[1..], 0u64, Vec::with_capacity(raw.len()));
    while rest.len() > CHUNK + TAG {
        let (chunk, tail) = rest.split_at(CHUNK + TAG);
        out.extend(cipher.decrypt(&nonce(n), Payload { msg: chunk, aad: b"" }).map_err(|_| "A chunk of the contents didn't open".to_string())?);
        (rest, n) = (tail, n + 1);
    }
    out.extend(cipher.decrypt(&nonce(n), Payload { msg: rest, aad: b"last" }).map_err(|_| "The contents' last chunk didn't open".to_string())?);
    Ok(out)
}

/// `fields` without what isn't said, as Chrome's `upload` takes them.
fn strip_nulls(fields: Value) -> Value {
    match fields {
        Value::Object(map) => Value::Object(map.into_iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k, strip_nulls(v))).collect()),
        other => other,
    }
}
