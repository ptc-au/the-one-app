//! Renaming a user, `users/<old>` to `users/<new>`: everything that's theirs in the bucket goes to
//! their new prefix, what the network keeps that names them says their new name (its first owner,
//! who installed what, what's deployed for them), and the apps that hook `renamed` rename them in what they keep.
use super::{Principal, Server};
use crate::database::bucket::BucketStore;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::Arc;

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

/// `text` with `old` renamed to `new` where it names them: all of it, the start of a path, or a git remote's
/// `::users/old/…`.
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
/// most 39 of them.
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
    pub async fn rename(self: &Arc<Self>, old: &str, new: &str) -> Result<Value, String> {
        user(old)?;
        user(new)?;
        let (bucket, databases) = (self.config.bucket.clone(), self.actors.bucket.clone());
        let (from, to) = (old.to_string(), new.to_string());
        // Their databases are let go first, so nothing written to one lands at the old name.
        self.actors.release(old);
        let listed = tokio::task::spawn_blocking(move || {
            // An artifact's blobs are at the bucket's root, as One Core keeps them; the runtime's databases of theirs
            // are under its own prefix, as are their alarms' markers (`alarms/<app>/<key>/`).
            if [&*bucket, &*databases].iter().any(|b| b.list(&format!("{to}/")).is_ok_and(|l| !l.is_empty())) {
                return Err(refused(format!("{to} has things in the bucket already, so {from} isn't renamed to it")));
            }
            super::bindings::moved(&*bucket, &format!("{from}/"), &format!("{to}/")).map_err(refused)?;
            super::bindings::moved(&*databases, &format!("{from}/"), &format!("{to}/")).map_err(refused)?;
            for app in folders(&*databases, "alarms/")? {
                super::bindings::moved(&*databases, &format!("{app}{from}/"), &format!("{app}{to}/"))
                    .map_err(refused)?;
            }
            if bucket.read("network/owner").map_err(|e| e.to_string())?.is_some_and(|(o, _)| o == from.as_bytes()) {
                bucket.write("network/owner", to.as_bytes()).map_err(|e| e.to_string())?;
            }
            let mut owners = vec!["network/".to_string()];
            owners.extend(folders(&*bucket, "users/")?);
            owners.extend(folders(&*bucket, "groups/")?);
            // The blobs that say who: each owner's installs, and each of their apps' latest.
            let mut blobs: Vec<String> = owners.iter().map(|o| format!("{o}installs")).collect();
            blobs.extend(folders(&*bucket, &format!("{to}/apps/"))?.iter().map(|a| format!("{a}latest")));
            // Each is updated as it is when it's written, as another server may be writing it at once.
            for blob in blobs {
                let Some((data, _)) = bucket.read(&blob).map_err(|e| e.to_string())? else { continue };
                if !String::from_utf8_lossy(&data).contains(&from) {
                    continue;
                }
                serde_json::from_slice::<Value>(&data).map_err(|e| format!("{blob} isn't JSON: {e}"))?;
                bucket
                    .update(&blob, &|was| match was.and_then(|b| serde_json::from_slice::<Value>(b).ok()) {
                        Some(said) => value(&said, &from, &to).to_string().into_bytes(),
                        None => was.unwrap_or_default().to_vec(),
                    })
                    .map_err(|e| e.to_string())?;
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
        self.forget_reach();
        let actors = self.actors.clone();
        if let Ok(Err(e)) = tokio::task::spawn_blocking(move || actors.load_marked()).await {
            eprintln!("the alarm markers in the bucket: {e:#}");
        }
        if let Err(e) = self.listings().await {
            eprintln!("the listings of the apps deployed: {e:#}");
        }
        // Asked for them, for the network and for each group, whose apps keep what they did there too.
        let scopes = [new.to_string(), "network".to_string()]
            .into_iter()
            .chain(listed.iter().filter(|o| o.starts_with("groups/")).map(|g| g.trim_end_matches('/').to_string()));
        let mut unheard = vec![];
        if let Err(why) = self.permissions_renamed(old, new).await {
            unheard.push(json!({ "app": "permissions", "why": why }));
        }
        if let Err(why) = self.soft_delete_renamed(old, new).await {
            unheard.push(json!({ "app": "soft-delete", "why": why }));
        }
        for scope in scopes {
            if let Err(why) = self.encryption_on_renamed(&scope, old, new).await {
                if !unheard.iter().any(|u: &Value| u["app"] == "encryption") {
                    unheard.push(json!({ "app": "encryption", "why": why }));
                }
            }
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
}
