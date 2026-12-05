//! Renaming a user, `users/<old>` to `users/<new>`, as `OneCore.Renames` does: everything that's theirs in the bucket goes to
//! their new prefix, what the network keeps that names them says their new name (its first owner, its servers' members,
//! who installed what, what's deployed for them), and the apps that hook `renamed` rename them in what they keep.
use super::{Principal, Server};
use crate::database::bucket::BucketStore;
use serde_json::{Value, json};
use std::collections::BTreeSet;

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

/// `text` with `old` renamed to `new` where it names them: all of it, the start of a path, or a git remote's
/// `::users/old/…` (`OneCore.User.renamed_in/3`).
fn text(text: &str, old: &str, new: &str) -> String {
    if text == old {
        new.to_string()
    } else if text.starts_with(&format!("{old}/")) {
        format!("{new}{}", &text[old.len()..])
    } else {
        text.replace(&format!("::{old}/"), &format!("::{new}/"))
    }
}

/// `value`, with `old` renamed to `new` in each string and key of it.
fn value(value: &Value, old: &str, new: &str) -> Value {
    match value {
        Value::String(s) => Value::String(text(s, old, new)),
        Value::Array(a) => Value::Array(a.iter().map(|v| self::value(v, old, new)).collect()),
        Value::Object(o) => {
            Value::Object(o.iter().map(|(k, v)| (text(k, old, new), self::value(v, old, new))).collect())
        }
        other => other.clone(),
    }
}

/// The names one folder deep under `prefix` (`users/`): `users/alice/`.
fn folders(bucket: &dyn BucketStore, prefix: &str) -> Result<BTreeSet<String>, String> {
    let keys = bucket.list(prefix).map_err(|e| e.to_string())?;
    Ok(keys.iter().filter_map(|k| k[prefix.len()..].split_once('/').map(|(f, _)| format!("{prefix}{f}/"))).collect())
}

/// A username, as GitHub's: lowercase letters, digits, dots and hyphens, starting and ending with a letter or a digit, at
/// most 39 of them (`OneCore.User.named/1`).
fn user(who: &str) -> Result<(), String> {
    let named = who.strip_prefix("users/").is_some_and(|name| {
        !name.is_empty()
            && name.len() <= 39
            && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
            && !name.starts_with(['.', '-'])
            && !name.ends_with(['.', '-'])
    });
    if named {
        Ok(())
    } else {
        Err(refused(format!(
            "{who:?} isn't a user, users/<name>: a username is lowercase letters, digits, dots and hyphens, starting and ending with a letter or a digit"
        )))
    }
}

impl Server {
    /// `env.USERS.rename`: moves everything of `old`'s to `new`, then has the apps that hook `renamed` rename them, and
    /// says which didn't hear (`unheard`).
    pub async fn rename(&self, old: &str, new: &str) -> Result<Value, String> {
        user(old)?;
        user(new)?;
        let bucket = self.config.bucket.clone();
        let (from, to) = (old.to_string(), new.to_string());
        let listed = tokio::task::spawn_blocking(move || {
            // An artifact's blobs are at the bucket's root, as One Core keeps them.
            if bucket.list(&format!("{to}/")).is_ok_and(|l| !l.is_empty()) {
                return Err(refused(format!("{to} has things in the bucket already, so {from} isn't renamed to it")));
            }
            super::bindings::moved(&*bucket, &format!("{from}/"), &format!("{to}/")).map_err(refused)?;
            if bucket.read("network/owner").map_err(|e| e.to_string())?.is_some_and(|(o, _)| o == from.as_bytes()) {
                bucket.write("network/owner", to.as_bytes()).map_err(|e| e.to_string())?;
            }
            let mut owners = vec!["network/".to_string()];
            owners.extend(folders(&*bucket, "users/")?);
            owners.extend(folders(&*bucket, "groups/")?);
            // The blobs that say who: its servers' members, each owner's installs, and each of their apps' latest.
            let servers: Vec<String> = bucket
                .read("network/servers")
                .map_err(|e| e.to_string())?
                .and_then(|(b, _)| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
            let mut blobs: Vec<String> = servers.iter().map(|k| format!("servers/{k}/members")).collect();
            blobs.extend(owners.iter().map(|o| format!("{o}installs")));
            blobs.extend(folders(&*bucket, &format!("{to}/apps/"))?.iter().map(|a| format!("{a}latest")));
            for blob in blobs {
                let Some((data, _)) = bucket.read(&blob).map_err(|e| e.to_string())? else { continue };
                if String::from_utf8_lossy(&data).contains(&from) {
                    let renamed = value(
                        &serde_json::from_slice(&data).map_err(|e| format!("{blob} isn't JSON: {e}"))?,
                        &from,
                        &to,
                    )
                    .to_string();
                    bucket.write(&blob, renamed.as_bytes()).map_err(|e| e.to_string())?;
                }
            }
            // What names them in its blob's name: that an app is installed for them, and what they deployed.
            let mut apps = vec![];
            for owner in &owners {
                apps.extend(folders(&*bucket, &format!("{owner}apps/"))?);
            }
            let mut renamed: Vec<(String, String)> =
                apps.iter().map(|a| (format!("{a}installed/{from}"), format!("{a}installed/{to}"))).collect();
            for key in bucket.list(&format!("network/deployed/{from}/")).map_err(|e| e.to_string())? {
                let at = key.replacen(&format!("network/deployed/{from}/"), &format!("network/deployed/{to}/"), 1);
                renamed.push((key, at));
            }
            for (at, then) in &renamed {
                if let Some((data, _)) = bucket.read(at).map_err(|e| e.to_string())? {
                    let data = text(&String::from_utf8_lossy(&data), &from, &to);
                    bucket.write(then, data.as_bytes()).map_err(|e| e.to_string())?;
                    bucket.remove(at).map_err(|e| e.to_string())?;
                }
            }
            Ok(owners)
        })
        .await
        .map_err(|e| e.to_string())??;
        self.forget_deployed(old, new).map_err(|e| e.to_string())?;
        self.forget_reach();
        // Asked for them, for the network and for each group, whose apps keep what they did there too.
        let scopes = [new.to_string(), "network".to_string()]
            .into_iter()
            .chain(listed.iter().filter(|o| o.starts_with("groups/")).map(|g| g.trim_end_matches('/').to_string()));
        let mut unheard = vec![];
        for scope in scopes {
            let who = Principal {
                actor: None,
                subject: Some(scope),
                caller: json!({ "kind": "housekeeping", "permissions": [] }),
            };
            let (_heard, failed) = self.heard("collect", "renamed", json!({ "who": old, "to": new }), &who).await?;
            for (app, why) in failed {
                if !unheard.iter().any(|u: &Value| u["app"] == app.as_str()) {
                    unheard.push(json!({ "app": app, "why": why }));
                }
            }
        }
        Ok(json!({ "unheard": unheard }))
    }

    /// The apps deployed here for `old` are listed under `new` now.
    fn forget_deployed(&self, old: &str, new: &str) -> std::io::Result<()> {
        let file = self.config.work.join("deployed.json");
        let mut deployed: serde_json::Map<String, Value> = match std::fs::read(&file) {
            Ok(b) => serde_json::from_slice(&b)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        for entry in deployed.values_mut() {
            if let Some(listing) = entry["listing"].as_str() {
                entry["listing"] = json!(listing.replacen(
                    &format!("network/deployed/{old}/"),
                    &format!("network/deployed/{new}/"),
                    1
                ));
            }
        }
        std::fs::write(&file, serde_json::to_vec(&deployed)?)
    }
}
