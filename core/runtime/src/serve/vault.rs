//! One Core's Vault runs on Workers: each owner's is a Durable Object (`core/edge/vault/vault.ts`), which this server
//! passes each call of a Vault tool to (`edge_service`) once it has decided who may make it. Two things it does first,
//! because only it can: reads what a person's browser sent for an item (`save_from_browser`, or a handle of what a
//! browser shows), which is encrypted with the Vault's key, and asks Sign-In which device a person's call is from
//! (`calling`), which the edge can't tell from what it's passed.
use super::{Principal, Server};
use crate::database::bucket::BucketStore;
use base64::Engine as _;
use serde_json::{Value, json};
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
}

/// `fields` without what isn't said, as Chrome's `upload` takes them.
fn strip_nulls(fields: Value) -> Value {
    match fields {
        Value::Object(map) => Value::Object(map.into_iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k, strip_nulls(v))).collect()),
        other => other,
    }
}
