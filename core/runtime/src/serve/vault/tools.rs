//! One Core's Vault tools (19 public + 10 internal), alarm expiration, `soft-delete.moved` hook, and pre-cutover
//! chunked-AES contents conversion.
use super::items::{
    Added, Caller, Changes, Field, Given, Item, ItemTypeRef, Made, OWN, accounts_section, app_of, artifact_of, by_id,
    dedup_strings, encode_uri_component, everything, field, field_name, find, found, holds, kept_by, listed_item, may,
    now_secs, password_made, picked, random_id, sha256_short, sites_of, status_set, still_sealed, taken, type_of,
    whose, write_item,
};
use super::refused;
use super::sign_in::parse_service;
use crate::database::bucket::BucketStore;
use crate::database::storage::SqlTx;
use crate::serve::{Principal, Server};
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub const WAITS: i64 = 7 * 86_400;
pub const KEPT: i64 = 30 * 86_400;
pub const LASTS: i64 = 300;
const MOST: usize = 256 * 1024;

fn for_app<'a>(who: &'a Principal, tool: &str) -> Result<&'a str, String> {
    app_of(who).ok_or_else(|| refused(format!("vault_{tool} is for an app's code, and acts for the app that calls it.")))
}

fn for_person(who: &Principal, tool: &str) -> Result<(), String> {
    if app_of(who).is_some() {
        return Err(refused(format!(
            "vault_{tool} is its person's, not an app's. An app calls fetch, items, sign_in, state, access, redeem."
        )));
    }
    Ok(())
}

fn string_vec(val: &Value) -> Vec<String> {
    val.as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(String::from))
        .collect()
}

/// Pure alarm-time calculation over `(requests, handles)` in SQLite: returns next due time in ms, or `None`.
pub fn next_alarm_ms(tx: &mut SqlTx<'_>) -> Result<Option<i64>, String> {
    let rows = tx
        .exec(
            "select min(next) as next from (\
               select min(case when state = 'waiting' then at + ?1 else at + ?2 end) as next from requests \
               union all select min(case when value is not null then expires else at + ?2 end) from handles)",
            &[json!(WAITS), json!(KEPT)],
            true,
        )
        .map_err(|e| e.to_string())?;
    Ok(rows.first().and_then(|r| r["next"].as_i64()).map(|s| s * 1000))
}

/// Sets or clears the Vault actor's alarm to the earliest waiting request / expiring handle / 30-day cleanup time.
pub fn arm_in_tx(tx: &mut SqlTx<'_>) -> Result<(), String> {
    let next = next_alarm_ms(tx)?;
    tx.set_alarm(next).map_err(|e| e.to_string())
}

#[derive(Clone, Debug)]
pub struct ExpiredRequest {
    pub title: String,
    pub app: Option<String>,
    pub by: Option<String>,
}

/// Marks waiting requests past `WAITS` as `expired`, clears expired handle values, and purges entries past `KEPT`.
pub fn expire_in_tx(tx: &mut SqlTx<'_>, t: i64) -> Result<Vec<ExpiredRequest>, String> {
    tx.exec("update handles set value = null where value is not null and expires <= ?1", &[json!(t)], false)
        .map_err(|e| e.to_string())?;
    tx.exec("delete from handles where at < ?1", &[json!(t - KEPT)], false)
        .map_err(|e| e.to_string())?;
    let rows = tx
        .exec(
            "update requests set state = 'expired' where state = 'waiting' and at < ?1 returning title, app, by",
            &[json!(t - WAITS)],
            false,
        )
        .map_err(|e| e.to_string())?;
    tx.exec("delete from requests where state != 'waiting' and at < ?1", &[json!(t - KEPT)], false)
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|r| ExpiredRequest {
            title: r["title"].as_str().unwrap_or_default().to_string(),
            app: r["app"].as_str().map(String::from),
            by: r["by"].as_str().map(String::from),
        })
        .collect())
}

/// Decrypts a pre-cutover Elixir Vault contents blob (`sealed.rs` format: version byte `1`, then 1 MiB AES-256-GCM
/// chunks with big-endian nonce `n` in bytes 4..12 and `"last"` AAD on the final chunk).
pub fn decrypt_legacy_chunked_aes(raw: &[u8], key_b64: &str) -> Result<Vec<u8>, String> {
    const CHUNK: usize = 1024 * 1024;
    const TAG: usize = 16;
    let key_bytes = base64::engine::general_purpose::STANDARD
        .decode(key_b64)
        .map_err(|_| "legacy contents key isn't base64".to_string())?;
    let cipher = Aes256Gcm::new_from_slice(&key_bytes)
        .map_err(|_| "legacy contents key isn't 32-byte AES-256".to_string())?;
    if raw.len() < 1 + TAG || raw[0] != 1 {
        return Err("legacy contents blob isn't version-1 chunked AES".into());
    }
    let mut rest = &raw[1..];
    let mut n = 0u64;
    let mut out = Vec::with_capacity(raw.len());
    while rest.len() > CHUNK + TAG {
        let (chunk, tail) = rest.split_at(CHUNK + TAG);
        let mut nonce_bytes = [0u8; 12];
        nonce_bytes[4..].copy_from_slice(&n.to_be_bytes());
        let plain = cipher
            .decrypt(&Nonce::from(nonce_bytes), Payload { msg: chunk, aad: b"" })
            .map_err(|_| "legacy contents chunk failed AES-GCM decryption".to_string())?;
        out.extend_from_slice(&plain);
        rest = tail;
        n += 1;
    }
    let mut nonce_bytes = [0u8; 12];
    nonce_bytes[4..].copy_from_slice(&n.to_be_bytes());
    let plain = cipher
        .decrypt(&Nonce::from(nonce_bytes), Payload { msg: rest, aad: b"last" })
        .map_err(|_| "legacy contents final chunk failed AES-GCM decryption".to_string())?;
    out.extend_from_slice(&plain);
    Ok(out)
}

impl Server {
    fn app_title(&self, name: &str) -> String {
        self.served(name)
            .and_then(|s| s.described["app"]["title"].as_str().map(String::from))
            .unwrap_or_else(|| name.to_string())
    }

    fn app_artifact(&self, name: &str) -> String {
        self.served(name)
            .map_or_else(|| format!("network/apps/{name}"), |a| format!("{}/apps/{name}", a.owner))
    }

    fn asker(&self, app: Option<&str>, by: Option<&str>) -> String {
        if let Some(a) = app.filter(|a| *a != "agents") {
            return self.app_title(a);
        }
        by.unwrap_or("An agent").to_string()
    }

    async fn new_hosts(&self, who: &Principal, there: Option<&Item>, given: &[String]) -> Result<(), String> {
        let Some(there) = there else { return Ok(()) };
        let more: Vec<String> = sites_of(given)?
            .into_iter()
            .filter(|h| !there.hosts.contains(h))
            .collect();
        if !more.is_empty() {
            self.vault_person(who, &format!("Sending {}'s secrets to {}", there.name, more.join(", ")))
                .await?;
        }
        Ok(())
    }

    async fn notify_replaced(
        &self,
        subject: &str,
        who: &Principal,
        there: &Item,
        field_name: &str,
        what: &str,
    ) -> Result<(), String> {
        let (is_screen, is_cli) = self.vault_calling(who).await?;
        if !is_screen && !is_cli {
            let section = accounts_section(subject, &there.name);
            self.vault_notify(
                subject,
                who,
                &format!("An agent changed {}", there.name),
                &format!("It {what} {field_name}."),
                Some(&section),
                "settings",
            )
            .await?;
        }
        Ok(())
    }

    /// Reads values captured from a person's browser via Chrome's `upload` into an encrypted blob under
    /// `<subject>/own/vault/saving/<id>`, then deletes the blob.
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
        let blob_artifact = format!("{subject}/own/vault");
        let key = format!("saving/{}", random_id(12));
        let full_key = format!("{blob_artifact}/{key}");
        let chrome_artifact = self.app_artifact("chrome");
        let mut perm_who = who.clone();
        perm_who.subject = Some(subject.to_string());
        perm_who.caller["app"] = json!("vault");
        self.apps_call(
            "permissions",
            "share",
            json!({ "artifact": blob_artifact, "relation": "editor", "who": chrome_artifact }),
            &perm_who,
        )
        .await?;

        let mut upload_args = json!({ "session": session, "artifact": blob_artifact, "key": key, "fields": fields });
        if let Some(dl) = download {
            upload_args["download"] = json!(dl);
        }
        let mut chrome_who = who.clone();
        chrome_who.subject = Some(user);
        chrome_who.caller["app"] = json!("vault");
        let result = async {
            self.apps_call("chrome", "upload", upload_args, &chrome_who).await?;
            let bucket = self.config.bucket.clone();
            let fk = full_key.clone();
            let raw = tokio::task::spawn_blocking(move || bucket.read(&fk))
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;
            let Some((bytes, _)) = raw else {
                return Err("The browser sent nothing.".into());
            };
            let (codec, _) = self.open_encrypted(&format!("{subject}/made/vault/items"), who).await?;
            let plain = codec.open(&full_key, &bytes).map_err(|e| e.to_string())?;
            let sent: Value = serde_json::from_slice(&plain).map_err(|e| e.to_string())?;
            let site = sent["site"].as_str().unwrap_or_default().to_string();
            let values: BTreeMap<String, String> = sent["values"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_string()))
                .collect();
            let mut got_keys: Vec<&str> = values.keys().map(String::as_str).collect();
            got_keys.sort();
            let mut wanted_keys: Vec<&str> = fields.as_object().into_iter().flatten().map(|(k, _)| k.as_str()).collect();
            wanted_keys.sort();
            if got_keys != wanted_keys {
                return Err(refused("The browser sent other fields than were asked for."));
            }
            Ok((site, values))
        }
        .await;

        let bucket = self.config.bucket.clone();
        let fk = full_key.clone();
        let _ = tokio::task::spawn_blocking(move || bucket.remove(&fk)).await;
        result
    }

    async fn contents_artifact(&self, subject: &str, who: &Principal, item: &Item, apps: &[String]) -> Result<String, String> {
        let name = artifact_of(subject, &item.id);
        let mut perm_who = who.clone();
        perm_who.subject = Some(subject.to_string());
        perm_who.caller["app"] = json!("vault");
        for app_name in apps {
            let app_art = self.app_artifact(app_name);
            self.apps_call(
                "permissions",
                "share",
                json!({ "artifact": name, "relation": "editor", "who": app_art }),
                &perm_who,
            )
            .await?;
        }
        Ok(name)
    }

    /// `vault_list`
    pub(super) async fn vault_list(&self, who: &Principal) -> Result<Value, String> {
        for_person(who, "list")?;
        let subject = whose(who)?;
        let (kinds, seen) = tokio::join!(self.vault_types(who), self.seen(who.subject.as_deref()));
        let kinds = kinds?;
        let (items, requests, handles) = self
            .vault_db(&subject, who, |tx| {
                let items = everything(tx)?;
                let requests = tx
                    .exec("select * from requests order by at", &[], true)
                    .map_err(|e| e.to_string())?;
                let handles = tx
                    .exec("select * from handles order by at desc", &[], true)
                    .map_err(|e| e.to_string())?;
                Ok((items, requests, handles))
            })
            .await?;

        let access_apps: BTreeSet<String> = items
            .iter()
            .flat_map(|i| i.access.iter().filter(|a| !OWN.contains(&a.as_str())).cloned())
            .collect();
        let hook_type_apps: BTreeSet<String> = kinds.iter().map(|k| k.app.clone()).collect();
        let mut titles = BTreeMap::new();
        let mut apps_out: Vec<Value> = Vec::new();
        {
            let apps_guard = self.apps.read().unwrap();
            for (name, app) in apps_guard.iter() {
                if !seen.contains_key(name.as_str()) {
                    continue;
                }
                let m = &app.described["app"];
                let title = m["title"].as_str().filter(|t| !t.is_empty()).unwrap_or(name).to_string();
                titles.insert(name.clone(), title.clone());
                let uses_vault = m["vault"] == true
                    || m["requires"].get("vault").is_some_and(Value::is_string)
                    || hook_type_apps.contains(name)
                    || access_apps.contains(name);
                if uses_vault {
                    apps_out.push(json!({
                        "name": name,
                        "title": title,
                        "icon": self.file(app, m["icon"].as_str()),
                    }));
                }
            }
        }
        apps_out.sort_by(|a, b| {
            a["title"]
                .as_str()
                .unwrap_or_default()
                .to_lowercase()
                .cmp(&b["title"].as_str().unwrap_or_default().to_lowercase())
        });

        let t = now_secs();
        let reqs_out: Vec<Value> = requests
            .into_iter()
            .map(|r| {
                let app_field = match r["app"].as_str().filter(|a| *a != "agents") {
                    Some(a) => json!({ "name": a, "title": titles.get(a).cloned().unwrap_or_else(|| a.to_string()) }),
                    None => Value::Null,
                };
                let fields: Value = r["fields"].as_str().and_then(|s| serde_json::from_str(s).ok()).unwrap_or_else(|| json!([]));
                let hosts: Value = r["hosts"].as_str().and_then(|s| serde_json::from_str(s).ok()).unwrap_or_else(|| json!([]));
                json!({
                    "id": r["id"],
                    "title": r["title"],
                    "state": r["state"],
                    "fields": fields,
                    "hosts": hosts,
                    "app": app_field,
                    "by": r["by"],
                    "why": r["why"],
                    "item": r["item"],
                })
            })
            .collect();
        let handles_out: Vec<Value> = handles
            .into_iter()
            .map(|h| {
                let state = if !h["used"].is_null() {
                    "used"
                } else if h["expires"].as_i64().unwrap_or(0) > t {
                    "made"
                } else {
                    "expired"
                };
                json!({
                    "handle": h["id"],
                    "item": h["item"],
                    "field": h["field"],
                    "site": h["site"],
                    "by": h["by"],
                    "at": h["at"],
                    "state": state,
                    "used": h["used"],
                    "where": h["used_by"],
                })
            })
            .collect();
        let items_out: Vec<Value> = items.iter().map(|i| listed_item(&subject, i, &kinds)).collect();
        Ok(json!({
            "items": items_out,
            "requests": reqs_out,
            "handles": handles_out,
            "apps": apps_out,
            "types": kinds,
        }))
    }

    /// `vault_badge`
    pub(super) async fn vault_badge(&self, who: &Principal) -> Result<Value, String> {
        let subject = whose(who)?;
        match self
            .vault_db(&subject, who, |tx| {
                let rows = tx
                    .exec("select count(*) as n from requests where state = 'waiting'", &[], true)
                    .map_err(|e| e.to_string())?;
                Ok(rows.first().and_then(|r| r["n"].as_i64()).unwrap_or(0))
            })
            .await
        {
            Ok(n) => Ok(json!({ "count": n })),
            Err(why) => {
                if let Ok(parsed) = serde_json::from_str::<Value>(&why)
                    && parsed["name"] == "StatusError"
                    && parsed["reason"] == "KEY_NOT_SET_UP"
                {
                    return Ok(json!({ "count": 0 }));
                }
                Err(why)
            }
        }
    }

    /// `vault_set`
    pub(super) async fn vault_set(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        for_person(who, "set")?;
        let subject = whose(who)?;
        let item_name = args["item"].as_str().unwrap_or_default().to_string();
        let fname = args["field"].as_str().unwrap_or_default().to_string();
        let value_raw = args["value"].as_str().unwrap_or_default().to_string();
        let secret = args["secret"].as_bool().unwrap_or(true);
        let given_hosts = string_vec(&args["hosts"]);
        let if_unmodified_since = args["if_unmodified_since"].as_i64();

        let item_c = item_name.clone();
        let there = self.vault_db(&subject, who, move |tx| find(tx, &item_c)).await?;
        self.new_hosts(who, there.as_ref(), &given_hosts).await?;
        let id = there.as_ref().map(|i| i.id.clone()).unwrap_or_else(|| random_id(9));
        let made = password_made(&given_hosts)?;
        let item_art = artifact_of(&subject, &id);
        let (more_hosts, more_fields) = match &there {
            Some(t) => self.vault_resealed(t, &item_art, &given_hosts, who).await?,
            None => (made.hosts.clone(), vec![]),
        };
        let sealed_vec = self
            .vault_sealed_fields(&item_art, &more_hosts, &[(fname.clone(), Given::Typed(value_raw), secret)], who)
            .await?;
        let kept = sealed_vec.into_iter().next().unwrap();

        let (id_c, item_c, fname_c, given_c, more_hosts_c, more_fields_c, kept_c) = (
            id.clone(),
            item_name.clone(),
            fname.clone(),
            given_hosts.clone(),
            more_hosts.clone(),
            more_fields.clone(),
            kept.clone(),
        );
        let replacing = self
            .vault_db(&subject, who, move |tx| {
                let curr = still_sealed(tx, there.as_ref(), Some(&more_hosts_c), &more_fields_c)?;
                if let Some(ref c) = curr
                    && holds(c, &kept_c, &given_c)?
                {
                    return Ok(None);
                }
                if let Some(ref c) = curr
                    && let Some(since) = if_unmodified_since
                    && field(c, &fname_c).is_some()
                    && c.changed > since
                {
                    return Err(refused(format!(
                        "{item_c} was changed in the Vault after {since}, so {fname_c} isn't replaced."
                    )));
                }
                let was_replacing = match &curr {
                    Some(c) if field(c, &fname_c).is_some() && !holds(c, &kept_c, &[])? => Some(c.clone()),
                    _ => None,
                };
                let mut all_fields = more_fields_c.clone();
                all_fields.push(kept_c.clone());
                write_item(
                    tx,
                    &id_c,
                    &item_c,
                    Some(&made),
                    Changes { fields: all_fields, hosts: Some(more_hosts_c.clone()), set: vec![] },
                )?;
                Ok(Some(was_replacing))
            })
            .await?;

        let Some(was_replacing) = replacing else {
            return Ok(json!({ "item": item_name, "field": fname }));
        };
        if let Some(prev) = was_replacing {
            self.notify_replaced(&subject, who, &prev, &fname, "replaced").await?;
        }
        self.vault_made_artifact(&subject, &id, who).await?;
        Ok(json!({ "item": item_name, "field": fname }))
    }

    /// `vault_save_from_browser`
    pub(super) async fn vault_save_from_browser(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        for_person(who, "save_from_browser")?;
        let subject = whose(who)?;
        let item_name = args["item"].as_str().unwrap_or_default().to_string();
        let session = args["session"].as_str().unwrap_or_default();
        let download = args["download"].as_str();
        let by = args["by"].as_str().map(String::from);
        let given_hosts = string_vec(&args["hosts"]);

        let asked = args["fields"].as_object().cloned().unwrap_or_default();
        let mut secrets_flag = BTreeMap::new();
        let mut taking = Map::new();
        for (name, about) in &asked {
            let fname = field_name(name)?;
            secrets_flag.insert(fname.clone(), about["secret"].as_bool().unwrap_or(true));
            let mut spec = Map::new();
            if let Some(t) = about["target"].as_str() {
                spec.insert("target".into(), json!(t));
            }
            if let Some(j) = about["json"].as_str() {
                spec.insert("json".into(), json!(j));
            }
            taking.insert(fname, Value::Object(spec));
        }

        let item_c = item_name.clone();
        let there = self.vault_db(&subject, who, move |tx| find(tx, &item_c)).await?;
        if let Some(ref t) = there
            && t.added.is_none()
        {
            return Err(refused(format!(
                "{} is in the Vault already, made by its person. Save to a new item, or ask them, with request.",
                t.name
            )));
        }
        self.new_hosts(who, there.as_ref(), &given_hosts).await?;
        let (site, values) = self
            .from_browser(&subject, who, session, &Value::Object(taking), download)
            .await?;
        let id = there.as_ref().map(|i| i.id.clone()).unwrap_or_else(|| random_id(9));
        let made = password_made(&given_hosts)?;
        let all_hosts = dedup_strings(
            there
                .as_ref()
                .map(|i| i.hosts.clone())
                .unwrap_or_default()
                .into_iter()
                .chain(made.hosts.iter().cloned()),
        );
        let to_seal: Vec<(String, Given, bool)> = values
            .iter()
            .map(|(n, v)| (n.clone(), Given::Plain(v.clone()), *secrets_flag.get(n).unwrap_or(&true)))
            .collect();
        let sealed_fields = self
            .vault_sealed_fields(&artifact_of(&subject, &id), &all_hosts, &to_seal, who)
            .await?;

        let (id_c, item_c, all_c, by_c, site_c) =
            (id.clone(), item_name.clone(), all_hosts.clone(), by.clone(), site.clone());
        let saved = self
            .vault_db(&subject, who, move |tx| {
                still_sealed(tx, there.as_ref(), Some(&all_c), &[])?;
                let added = Added { by: by_c.clone(), from: site_c.clone(), at: now_secs() };
                write_item(
                    tx,
                    &id_c,
                    &item_c,
                    Some(&made),
                    Changes {
                        fields: sealed_fields.clone(),
                        hosts: Some(made.hosts.clone()),
                        set: vec![("added", serde_json::to_value(added).unwrap())],
                    },
                )
            })
            .await?;
        self.vault_made_artifact(&subject, &id, who).await?;
        self.changed_by("vault", &json!({ "kind": "mutation" }), who);

        let by_suffix = by.as_deref().map(|b| format!(" on {b}")).unwrap_or_default();
        self.vault_notify(
            &subject,
            who,
            &format!("An agent{by_suffix} saved {} to your Vault", saved.name),
            &format!("From {site}. Delete it in Vault if you didn't want it."),
            None,
            "settings",
        )
        .await?;

        let kept: Vec<Value> = values
            .iter()
            .map(|(n, v)| {
                json!({
                    "name": n,
                    "secret": *secrets_flag.get(n).unwrap_or(&true),
                    "length": v.chars().count(),
                    "sha256": sha256_short(v),
                })
            })
            .collect();
        Ok(json!({ "item": saved.name, "site": site, "fields": kept }))
    }

    /// `vault_handle`
    pub(super) async fn vault_handle(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        for_person(who, "handle")?;
        let subject = whose(who)?;
        let id = random_id(18);
        let t = now_secs();
        let expires = t + LASTS;
        let by = args["by"].as_str().map(String::from);

        let item_arg = args["item"].as_str();
        let field_arg = args["field"].as_str();
        let session_arg = args["session"].as_str();

        if item_arg.is_some() && field_arg.is_some() && session_arg.is_some() {
            return Err(refused(format!(
                "A handle is of an item's field ({}, {}) or of what a browser shows, not both.",
                item_arg.unwrap(),
                field_arg.unwrap()
            )));
        }
        if let (Some(item_name), Some(fname)) = (item_arg, field_arg) {
            let (id_c, item_s, field_s, by_c) =
                (id.clone(), item_name.to_string(), fname.to_string(), by.clone());
            self.vault_db(&subject, who, move |tx| {
                let there = found(tx, &item_s)?;
                may(&there, Caller::Commands)?;
                if field(&there, &field_s).is_none() {
                    return Err(refused(format!("{} has no field named {field_s}.", there.name)));
                }
                tx.exec(
                    "insert into handles (id, item, field, site, value, by, at, expires) values (?1, ?2, ?3, null, null, ?4, ?5, ?6)",
                    &[json!(id_c), json!(there.name), json!(field_s), json!(by_c), json!(t), json!(expires)],
                    false,
                )
                .map_err(|e| e.to_string())?;
                arm_in_tx(tx)?;
                Ok(())
            })
            .await?;
            return Ok(json!({ "handle": id, "expires": expires }));
        }
        if let Some(session) = session_arg {
            let mut spec = Map::new();
            if let Some(target) = args["target"].as_str() {
                spec.insert("target".into(), json!(target));
            }
            if let Some(j) = args["json"].as_str() {
                spec.insert("json".into(), json!(j));
            }
            let (site, values) = self
                .from_browser(&subject, who, session, &json!({ "value": Value::Object(spec) }), args["download"].as_str())
                .await?;
            let value = values.get("value").cloned().unwrap_or_default();
            let len = value.chars().count();
            let digest = sha256_short(&value);
            let (id_c, site_c, val_c, by_c) = (id.clone(), site.clone(), value, by);
            self.vault_db(&subject, who, move |tx| {
                tx.exec(
                    "insert into handles (id, item, field, site, value, by, at, expires) values (?1, null, null, ?2, ?3, ?4, ?5, ?6)",
                    &[json!(id_c), json!(site_c), json!(val_c), json!(by_c), json!(t), json!(expires)],
                    false,
                )
                .map_err(|e| e.to_string())?;
                arm_in_tx(tx)?;
                Ok(())
            })
            .await?;
            return Ok(json!({ "handle": id, "expires": expires, "site": site, "length": len, "sha256": digest }));
        }
        Err(refused("Say what it's a handle to: an item and its field, or a browser's session with a target or a download."))
    }

    /// `vault_redeem`
    pub(super) async fn vault_redeem(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = whose(who)?;
        let handle = args["handle"].as_str().unwrap_or_default().to_string();
        let to_device = args["to"]["device"].as_str().unwrap_or_default().to_string();
        let to_x_wing = args["to"]["x_wing"].as_str().unwrap_or_default().to_string();
        let caller = app_of(who).map(String::from);

        let where_used = if let Some(ref c) = caller {
            let trusted = self.served(c).is_some_and(|s| s.untrusted.is_none());
            if !trusted {
                return Err(refused("A handle's secret is handed only to a trusted app's code, which runs a command with it."));
            }
            c.clone()
        } else {
            let devices = self.devices_list(who, None).await?;
            let device = devices
                .as_array()
                .into_iter()
                .flatten()
                .find(|d| d["id"].as_str() == Some(to_device.as_str()));
            if who.caller["kind"] != "person"
                || who.caller["device"].as_str() != Some(to_device.as_str())
                || device.is_none_or(|d| d["os"].as_str() == Some("web"))
            {
                return Err(refused(
                    "A handle is used on a device of yours (`one vault run`), or by Remote Shell or Containers: never over the web.",
                ));
            }
            args["by"]
                .as_str()
                .or_else(|| device.and_then(|d| d["name"].as_str()))
                .unwrap_or("a device")
                .to_string()
        };

        let t = now_secs();
        let (h_c, w_c) = (handle.clone(), where_used);
        let made = self
            .vault_db(&subject, who, move |tx| {
                let rows = tx
                    .exec(
                        "select item, field, value from handles where id = ?1 and used is null and expires > ?2",
                        &[json!(h_c), json!(t)],
                        true,
                    )
                    .map_err(|e| e.to_string())?;
                let Some(row) = rows.first() else {
                    return Err(refused(format!(
                        "That handle was used already, or its {} minutes are over: make another.",
                        LASTS / 60
                    )));
                };
                tx.exec(
                    "update handles set used = ?1, used_by = ?2, value = null where id = ?3",
                    &[json!(t), json!(w_c), json!(h_c)],
                    false,
                )
                .map_err(|e| e.to_string())?;
                let item = row["item"].as_str().map(String::from);
                let field_n = row["field"].as_str().map(String::from);
                let value = row["value"].as_str().map(String::from);
                let item_row = match &item {
                    Some(name) => {
                        let there = found(tx, name)?;
                        may(&there, Caller::Commands)?;
                        Some(there)
                    }
                    None => None,
                };
                Ok((item_row, field_n, value))
            })
            .await?;

        let (item_row, field_n, value) = made;
        let Some(there) = item_row else {
            let pk: iroh::PublicKey = to_device
                .parse()
                .map_err(|_| refused("A device is named by its key."))?;
            let sealed_bytes = encryption::cipher::seal(
                &pk,
                &to_x_wing,
                &format!("one/vault/1/handle\n{handle}"),
                value.unwrap_or_default().as_bytes(),
            )
            .map_err(|e| refused(format!("{e:#}")))?;
            return Ok(json!({ "sealed": base64::engine::general_purpose::STANDARD.encode(sealed_bytes) }));
        };
        let fname = field_n.unwrap_or_default();
        let kept_sealed = field(&there, &fname)
            .and_then(|f| f.sealed.clone())
            .ok_or_else(|| refused(format!("{} has no field named {fname}.", there.name)))?;
        let art = artifact_of(&subject, &there.id);
        let sealed = self
            .vault_away(
                &subject,
                who,
                &there,
                self.secrets_hand_over(&art, &fname, &kept_sealed, &to_device, &to_x_wing, &handle, who),
                |_| None,
            )
            .await?;
        Ok(json!({ "sealed": sealed }))
    }

    /// `vault_request`
    pub(super) async fn vault_request(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        for_person(who, "request")?;
        let subject = whose(who)?;
        let title = args["title"].as_str().unwrap_or_default().to_string();
        let app_arg = args["app"].as_str();
        let seen = self.seen(who.subject.as_deref()).await;
        let installed_for = match app_arg {
            None | Some("agents") => None,
            Some(name) => {
                let Some(whose_app) = seen.get(name) else {
                    return Err(refused(format!("There's no app named {name}.")));
                };
                Some((name.to_string(), whose_app.clone()))
            }
        };
        let kinds = self.vault_types(who).await?;
        let found_type = installed_for
            .as_ref()
            .and_then(|(name, _)| type_of(&kinds, name, &title).cloned());
        if let Some((_, ref app_for)) = installed_for
            && found_type.is_none()
            && app_for != &subject
        {
            let target_who = self.for_subject(who, Some(app_for)).await?;
            return Box::pin(self.vault_request(args, &target_who)).await;
        }

        let mut fields_out = Vec::new();
        for (name, about) in args["fields"].as_object().into_iter().flatten() {
            let fname = field_name(name)?;
            let secret = about["secret"].as_bool().unwrap_or(true);
            if let Some(val) = about.get("value").filter(|v| !v.is_null()) {
                if secret {
                    return Err(refused(format!(
                        "{name} is a secret, so you can't give its value: an agent never handles one. Leave it out, and its person types it."
                    )));
                }
                let s = val.as_str().map(String::from).unwrap_or_else(|| val.to_string());
                fields_out.push(json!({ "name": fname, "secret": false, "value": s }));
            } else {
                fields_out.push(json!({ "name": fname, "secret": secret }));
            }
        }
        if fields_out.is_empty() {
            return Err(refused("A request names the fields it needs."));
        }
        let hosts = sites_of(&string_vec(&args["hosts"]))?;
        let from = self.sign_in_began(who).await?;
        let agent = from["agent"].as_str().map(String::from);
        let id = random_id(9);
        let req_app = installed_for.as_ref().map(|(n, _)| n.clone()).or_else(|| app_arg.map(String::from));
        let req_type = found_type.map(|t| json!({ "app": t.app, "name": t.name }).to_string());
        let why_arg = args["why"].as_str().map(String::from);

        let (id_c, title_c, fields_s, hosts_s, req_app_c, agent_c, why_c) = (
            id.clone(),
            title.clone(),
            json!(fields_out).to_string(),
            json!(hosts).to_string(),
            req_app.clone(),
            agent.clone(),
            why_arg.clone(),
        );
        self.vault_db(&subject, who, move |tx| {
            tx.exec(
                "insert into requests (id, title, fields, hosts, app, type, by, why, state, at) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'waiting', ?9)",
                &[
                    json!(id_c),
                    json!(title_c),
                    json!(fields_s),
                    json!(hosts_s),
                    json!(req_app_c),
                    json!(req_type),
                    json!(agent_c),
                    json!(why_c),
                    json!(now_secs()),
                ],
                false,
            )
            .map_err(|e| e.to_string())?;
            arm_in_tx(tx)?;
            Ok(())
        })
        .await?;
        self.changed_by("vault", &json!({ "kind": "mutation" }), who);

        let asker_name = self.asker(installed_for.as_ref().map(|(n, _)| n.as_str()), agent.as_deref());
        let section = format!("accounts#request={id}&owner={}", encode_uri_component(&subject));
        self.vault_notify(
            &subject,
            who,
            &format!("{asker_name} asks for {title}"),
            why_arg.as_deref().unwrap_or("Open Vault to allow it or not."),
            Some(&section),
            "settings",
        )
        .await?;

        let link = self.config.address.as_deref().map(|addr| {
            format!("{addr}/settings/settings/accounts?request={id}&owner={}", encode_uri_component(&subject))
        });
        let where_text = match &link {
            Some(l) => format!("Give them this link: {l}. It"),
            None => "Ask them to open Vault on a device of theirs: it".into(),
        };
        Ok(json!({
            "id": id,
            "link": link,
            "message": format!("{where_text} shows the request, to answer on their own device. You never see what they type."),
        }))
    }

    /// `vault_answer`
    pub(super) async fn vault_answer(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        self.vault_person(who, "Answering a request").await?;
        let subject = whose(who)?;
        let req_id = args["id"].as_str().unwrap_or_default().to_string();

        let req_id_c = req_id.clone();
        let asked = self
            .vault_db(&subject, who, move |tx| {
                let rows = tx
                    .exec(
                        "select title, fields, hosts, app, type from requests where id = ?1 and state = 'waiting'",
                        &[json!(req_id_c)],
                        true,
                    )
                    .map_err(|e| e.to_string())?;
                let Some(r) = rows.first() else {
                    return Err(refused("That request isn't waiting any more."));
                };
                Ok((
                    r["title"].as_str().unwrap_or_default().to_string(),
                    r["fields"].as_str().unwrap_or("[]").to_string(),
                    r["hosts"].as_str().unwrap_or("[]").to_string(),
                    r["app"].as_str().map(String::from),
                    r["type"].as_str().map(String::from),
                ))
            })
            .await?;
        let (req_title, req_fields_s, req_hosts_s, req_app, req_type_s) = asked;

        if args["decline"] == true {
            let req_id_c = req_id.clone();
            self.vault_db(&subject, who, move |tx| {
                let rows = tx
                    .exec(
                        "update requests set state = 'declined', item = null where id = ?1 and state = 'waiting' returning id",
                        &[json!(req_id_c)],
                        false,
                    )
                    .map_err(|e| e.to_string())?;
                if rows.is_empty() {
                    return Err(refused("That request isn't waiting any more."));
                }
                Ok(())
            })
            .await?;
            return Ok(json!({ "state": "declined" }));
        }

        let hosts_asked: Vec<String> = serde_json::from_str(&req_hosts_s).unwrap_or_default();
        let grantee = req_app.unwrap_or_else(|| "agents".into());

        let (id, name, fields, made, more_hosts, there) = if let Some(item_name) = args["item"].as_str() {
            let item_s = item_name.to_string();
            let there = self.vault_db(&subject, who, move |tx| found(tx, &item_s)).await?;
            let (more, fields) = self
                .vault_resealed(&there, &artifact_of(&subject, &there.id), &hosts_asked, who)
                .await?;
            (there.id.clone(), there.name.clone(), fields, None, more, Some(there))
        } else if args["values"].is_object() || args["secrets"].is_object() {
            let values = args["values"].as_object().cloned().unwrap_or_default();
            let secrets = args["secrets"].as_object().cloned().unwrap_or_default();
            let wanted: Vec<Value> = serde_json::from_str(&req_fields_s).unwrap_or_default();
            let mut missing = Vec::new();
            let mut to_seal = Vec::new();
            for w in &wanted {
                let wname = w["name"].as_str().unwrap_or_default().to_string();
                let is_sec = w["secret"] == true;
                let got = if is_sec { secrets.get(&wname) } else { values.get(&wname) }.and_then(Value::as_str);
                match got.filter(|v| !v.is_empty()) {
                    Some(v) => {
                        let given = if is_sec { Given::Typed(v.to_string()) } else { Given::Plain(v.to_string()) };
                        to_seal.push((wname, given, is_sec));
                    }
                    None => missing.push(wname),
                }
            }
            if !missing.is_empty() {
                return Err(refused(format!("It needs {} too.", missing.join(", "))));
            }
            let title_c = req_title.clone();
            let name = self
                .vault_db(&subject, who, move |tx| {
                    let mut candidate = title_c.clone();
                    let mut n = 2usize;
                    while taken(tx, &candidate, None)? {
                        candidate = format!("{title_c} {n}");
                        n += 1;
                    }
                    Ok(candidate)
                })
                .await?;
            let id = random_id(9);
            let made = match req_type_s.as_deref().and_then(|s| serde_json::from_str::<ItemTypeRef>(s).ok()) {
                Some(t) => Made {
                    kind: "app_item".into(),
                    app: Some(t.app.clone()),
                    access: vec![t.app.clone()],
                    r#type: Some(t),
                    hosts: hosts_asked.clone(),
                },
                None => password_made(&hosts_asked)?,
            };
            let more = made.hosts.clone();
            let fields = self
                .vault_sealed_fields(&artifact_of(&subject, &id), &more, &to_seal, who)
                .await?;
            (id, name, fields, Some(made), more, None)
        } else {
            return Err(refused("Answer with one of your items, with values, or by declining."));
        };

        let (req_id_c, id_c, name_c, grantee_c) = (req_id.clone(), id.clone(), name.clone(), grantee);
        self.vault_db(&subject, who, move |tx| {
            let still_waiting = !tx
                .exec("select id from requests where id = ?1 and state = 'waiting'", &[json!(req_id_c)], true)
                .map_err(|e| e.to_string())?
                .is_empty();
            if !still_waiting {
                return Err(refused("That request isn't waiting any more."));
            }
            still_sealed(tx, there.as_ref(), None, &fields)?;
            let base_access = by_id(tx, &id_c)?
                .map(|i| i.access)
                .or_else(|| made.as_ref().map(|m| m.access.clone()))
                .unwrap_or_default();
            let access = dedup_strings(base_access.into_iter().chain([grantee_c.clone()]));
            write_item(
                tx,
                &id_c,
                &name_c,
                made.as_ref(),
                Changes { fields: fields.clone(), hosts: Some(more_hosts.clone()), set: vec![("access", json!(access))] },
            )?;
            let updated = tx
                .exec(
                    "update requests set state = 'allowed', item = ?1 where id = ?2 and state = 'waiting' returning id",
                    &[json!(name_c), json!(req_id_c)],
                    false,
                )
                .map_err(|e| e.to_string())?;
            if updated.is_empty() {
                return Err(refused("That request isn't waiting any more."));
            }
            Ok(())
        })
        .await?;
        self.vault_made_artifact(&subject, &id, who).await?;
        Ok(json!({ "state": "allowed", "item": name }))
    }

    /// `vault_fetch` (also called directly by `Server::vault_fetch` for `env.FETCH({ vault })`).
    pub(crate) async fn vault_fetch_tool(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = whose(who)?;
        let caller = app_of(who).map(String::from);
        let item_arg = args["item"].as_str().unwrap_or_default().to_string();
        let account_arg = args["account"].as_str().map(String::from);
        let url_str = args["url"].as_str().unwrap_or_default();

        let (item_c, acct_c, caller_c) = (item_arg.clone(), account_arg.clone(), caller.clone());
        let (named, account) = self
            .vault_db(&subject, who, move |tx| picked(tx, &item_c, acct_c.as_deref(), caller_c.as_deref()))
            .await?;

        let plugs_in = account.is_some()
            && caller.as_deref().is_some_and(|c| {
                self.served(c).is_some_and(|s| {
                    s.described["triggers"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|t| t["kind"] == "hook" && t["hook"].as_str().is_some_and(|h| h.starts_with(&format!("{item_arg}."))))
                })
            });
        let there = if plugs_in {
            named
        } else {
            may(
                &named,
                match caller.as_deref() {
                    Some(c) => Caller::App(c),
                    None => Caller::Agents,
                },
            )?;
            named
        };

        if url::Url::parse(url_str).is_err() {
            return Err(refused("That isn't a web address."));
        }
        let mut headers = args["headers"].as_object().cloned().unwrap_or_default();
        if there.oauth.is_some() && !headers.keys().any(|k| k.eq_ignore_ascii_case("authorization")) {
            headers.insert("authorization".into(), json!("Bearer {{access_token}}"));
        }
        let mut request = json!({
            "url": url_str,
            "method": args["method"].as_str().unwrap_or("GET"),
            "headers": Value::Object(headers),
            "timeout": args["timeout"].as_u64().unwrap_or(15),
        });
        if let Some(b64) = args["body_base64"].as_str() {
            request["body_base64"] = json!(b64);
        } else if let Some(body) = args["body"].as_str() {
            request["body"] = json!(body);
        }

        let (status, mut resp_headers, bytes, _) = self
            .vault_away(
                &subject,
                who,
                &there,
                self.sign_in_used(&subject, who, &there, &request),
                |res| res.3.as_deref(),
            )
            .await?;

        let shown = if caller.is_none() && bytes.len() > MOST { &bytes[..MOST] } else { &bytes[..] };
        let cut = if shown.len() < bytes.len() {
            Value::String(format!("{} more bytes were left out", bytes.len() - shown.len()))
        } else {
            Value::Null
        };
        if let Some(acct) = account {
            resp_headers.insert("one-vault-account".into(), json!(acct));
        }
        let mut out = json!({ "status": status, "headers": Value::Object(resp_headers), "cut": cut });
        match std::str::from_utf8(shown) {
            Ok(text) => out["body"] = json!(text),
            Err(_) => out["body_base64"] = json!(base64::engine::general_purpose::STANDARD.encode(shown)),
        }
        Ok(out)
    }

    /// `vault_items`
    pub(super) async fn vault_items(&self, who: &Principal) -> Result<Value, String> {
        let caller = for_app(who, "items")?.to_string();
        let subject = whose(who)?;
        let items = self.vault_db(&subject, who, everything).await?;
        let out: Vec<Value> = items
            .into_iter()
            .filter(|i| i.access.iter().any(|a| a == &caller))
            .map(|i| {
                let contents: Map<String, Value> = i
                    .contents
                    .into_iter()
                    .map(|(n, c)| (n, json!({ "at": c.at, "size": c.size })))
                    .collect();
                json!({
                    "name": i.name,
                    "sign_in": i.oauth.as_ref().map(|o| o.name.as_str()),
                    "hosts": i.hosts,
                    "artifact": artifact_of(&subject, &i.id),
                    "state": i.status,
                    "contents": Value::Object(contents),
                })
            })
            .collect();
        Ok(json!({ "items": out }))
    }

    /// `vault_sign_in`
    pub(super) async fn vault_sign_in(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let caller = for_app(who, "sign_in")?.to_string();
        let subject = whose(who)?;
        let s = parse_service(&args["service"])?;
        let apps = match args["apps"].as_array() {
            Some(_) => string_vec(&args["apps"]),
            None => vec![self.app_title(&caller)],
        };
        let item = args["item"].as_str().unwrap_or(&s.name).to_string();
        let from = self.sign_in_began(who).await?;
        let url = self.sign_in_start(&subject, who, s, &caller, &item, from, apps).await?;
        Ok(json!({ "url": url }))
    }

    /// `vault_state`
    pub(super) async fn vault_state(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let caller = for_app(who, "state")?.to_string();
        let subject = whose(who)?;
        let item_name = args["item"].as_str().unwrap_or_default().to_string();
        let state = args["state"].as_str().unwrap_or_default().to_string();
        let message = args["message"].as_str().map(String::from);
        let action = args.get("action").filter(|v| v.is_object()).cloned();
        let (item_c, state_c) = (item_name.clone(), state.clone());
        self.vault_db(&subject, who, move |tx| {
            let there = found(tx, &item_c)?;
            status_set(tx, &there, &caller, &state_c, message.as_deref(), action.as_ref())
        })
        .await?;
        Ok(json!({ "item": item_name, "state": state }))
    }

    /// `vault_names`
    pub(super) async fn vault_names(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        for_person(who, "names")?;
        let subject = whose(who)?;
        let kinds = self.vault_types(who).await?;
        let wanted: BTreeSet<String> = string_vec(&args["artifacts"]).into_iter().collect();
        let rows = self
            .vault_db(&subject, who, |tx| {
                tx.exec("select id, name from items", &[], true).map_err(|e| e.to_string())
            })
            .await?;
        let names: Vec<Value> = rows
            .into_iter()
            .filter_map(|r| {
                let id = r["id"].as_str()?;
                let raw_name = r["name"].as_str()?;
                let art = artifact_of(&subject, id);
                if !wanted.contains(&art) {
                    return None;
                }
                let t = kinds.iter().find(|k| raw_name.starts_with(&k.prefix));
                let display = t.map_or(raw_name, |k| &raw_name[k.prefix.len()..]);
                Some(json!({ "artifact": art, "name": display, "kind": t.map(|k| k.name.as_str()) }))
            })
            .collect();
        Ok(json!({ "names": names }))
    }

    /// `vault_access`
    pub(super) async fn vault_access(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = whose(who)?;
        let caller = app_of(who).map(String::from);
        let on = args["on"].as_bool().unwrap_or(true);
        if caller.is_some() && on {
            return Err(refused("An app is given access by its person, in the Vault, not by itself."));
        }
        let target = caller.unwrap_or_else(|| args["who"].as_str().unwrap_or_default().to_string());
        let item_name = args["item"].as_str().unwrap_or_default().to_string();
        if on {
            self.vault_person(who, &format!("Letting {target} use {item_name}")).await?;
            if !OWN.contains(&target.as_str()) {
                let seen = self.seen(who.subject.as_deref()).await;
                if !seen.contains_key(&target) {
                    return Err(refused(format!("There's no app named {target}.")));
                }
            }
        }
        let (item_c, target_c) = (item_name.clone(), target.clone());
        self.vault_db(&subject, who, move |tx| {
            let there = found(tx, &item_c)?;
            let next_access = if on {
                dedup_strings(there.access.into_iter().chain([target_c.clone()]))
            } else {
                there.access.into_iter().filter(|a| a != &target_c).collect()
            };
            write_item(
                tx,
                &there.id,
                &there.name,
                None,
                Changes { set: vec![("access", json!(next_access))], ..Default::default() },
            )?;
            Ok(())
        })
        .await?;
        Ok(json!({ "item": item_name, "who": target, "on": on }))
    }

    /// `vault_remove_field`
    pub(super) async fn vault_remove_field(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        for_person(who, "remove_field")?;
        let subject = whose(who)?;
        let item_name = args["item"].as_str().unwrap_or_default().to_string();
        let fname = args["field"].as_str().unwrap_or_default().to_string();
        let (item_c, fname_c) = (item_name.clone(), fname.clone());
        let there = self
            .vault_db(&subject, who, move |tx| {
                let there = found(tx, &item_c)?;
                if field(&there, &fname_c).is_none() {
                    return Err(refused(format!("{item_c} has no field named {fname_c}.")));
                }
                tx.exec(
                    "delete from fields where item = ?1 and name = ?2",
                    &[json!(there.id), json!(fname_c)],
                    false,
                )
                .map_err(|e| e.to_string())?;
                write_item(tx, &there.id, &there.name, None, Changes::default())?;
                Ok(there)
            })
            .await?;
        self.notify_replaced(&subject, who, &there, &fname, "removed").await?;
        Ok(json!({ "item": item_name, "field": fname }))
    }

    /// `vault_expire`
    pub(super) async fn vault_expire(&self, who: &Principal) -> Result<Value, String> {
        for_person(who, "expire")?;
        let subject = whose(who)?;
        let gone = self
            .vault_db(&subject, who, |tx| {
                let expired = expire_in_tx(tx, now_secs())?;
                arm_in_tx(tx)?;
                Ok(expired)
            })
            .await?;
        if !gone.is_empty() {
            self.changed_by("vault", &json!({ "kind": "mutation" }), who);
        }
        for r in &gone {
            let asker = self.asker(r.app.as_deref(), r.by.as_deref());
            self.vault_notify(
                &subject,
                who,
                &format!("{asker}'s request for {} expired", r.title),
                &format!("Nobody answered it in a week. {asker} can ask again."),
                Some("accounts"),
                "settings",
            )
            .await?;
        }
        Ok(json!({ "expired": gone.len() }))
    }

    /// `vault_sign_in_state`
    pub(super) async fn vault_sign_in_state(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = whose(who)?;
        self.sign_in_state_query(&subject, who, args["state"].as_str().unwrap_or_default())
            .await
    }

    /// `vault_security`
    pub(super) async fn vault_security(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        for_person(who, "security")?;
        let subject = whose(who)?;
        let key_args = match args.get("device").filter(|d| !d.is_null()) {
            Some(d) => json!({ "device": d }),
            None => json!({}),
        };
        let art_args = json!({ "artifact": format!("{subject}/made/vault/items") });
        let (key, opened) = tokio::join!(
            self.encryption_tool("key", &key_args, who),
            self.encryption_tool("unlocked_on", &art_args, who),
        );
        let key = key.expect("encryption has key")?;
        let opened = opened.expect("encryption has unlocked_on")?;
        let servers_empty = opened["servers"].as_array().is_none_or(|a| a.is_empty());
        let readiness = if key["check"].is_null() {
            "not_set_up"
        } else if servers_empty {
            "no_server"
        } else if !key["device"].is_null() && key["slot"].is_null() {
            "device_lacks_key"
        } else {
            "ready"
        };
        let mut out = opened;
        out["readiness"] = json!(readiness);
        out["owner"] = key["owner"].clone();
        out["holds"] = json!(!key["slot"].is_null());
        out["device"] = key["device"].clone();
        out["devices"] = key["devices"].clone();
        out["asking"] = key["asking"].clone();
        Ok(out)
    }

    /// `vault_oauth_callback`
    pub(super) async fn vault_oauth_callback(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        self.sign_in_callback(args, who).await
    }

    // ---- Internal tools for apps' own server code ----

    async fn kept_field(&self, subject: &str, who: &Principal, tool: &str, name: &str, fname: &str) -> Result<(Item, Field), String> {
        let caller = for_app(who, tool)?.to_string();
        let (name_s, fname_s) = (name.to_string(), fname.to_string());
        self.vault_db(subject, who, move |tx| {
            let there = found(tx, &name_s)?;
            may(&there, Caller::App(&caller))?;
            let k = field(&there, &fname_s)
                .cloned()
                .ok_or_else(|| refused(format!("{} has no field named {fname_s}.", there.name)))?;
            Ok((there, k))
        })
        .await
    }

    /// Internal `vault_value`
    pub(super) async fn vault_value(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = whose(who)?;
        let fname = args["field"].as_str().unwrap_or_default();
        let (there, k) = self
            .kept_field(&subject, who, "value", args["item"].as_str().unwrap_or_default(), fname)
            .await?;
        if k.secret {
            return Err(refused(format!(
                "{fname} of {} is secret, so no app's code reads it: the edge uses it where it goes.",
                there.name
            )));
        }
        Ok(json!({ "value": k.value }))
    }

    /// Internal `vault_jwt`
    pub(super) async fn vault_jwt(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = whose(who)?;
        let fname = args["field"].as_str().unwrap_or_default();
        let (there, k) = self
            .kept_field(&subject, who, "jwt", args["item"].as_str().unwrap_or_default(), fname)
            .await?;
        let Some(sealed) = k.sealed else {
            return Err(refused(format!("{fname} of {} isn't a secret key.", there.name)));
        };
        let art = artifact_of(&subject, &there.id);
        let token = self
            .vault_away(&subject, who, &there, self.secrets_jwt(&art, &k.name, &sealed, &args["claims"], who), |_| None)
            .await?;
        Ok(json!({ "jwt": token }))
    }

    /// Internal `vault_encrypt` / `vault_decrypt`
    pub(super) async fn vault_crypt(&self, op: &str, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = whose(who)?;
        let fname = args["field"].as_str().unwrap_or_default();
        let (there, k) = self
            .kept_field(&subject, who, op, args["item"].as_str().unwrap_or_default(), fname)
            .await?;
        let Some(sealed) = k.sealed else {
            return Err(refused(format!("{fname} of {} isn't a secret key.", there.name)));
        };
        let art = artifact_of(&subject, &there.id);
        let data = args["data"].as_str().unwrap_or_default();
        let aad = args["aad"].as_str().unwrap_or_default();
        let out = self
            .vault_away(&subject, who, &there, self.secrets_crypt(op, &art, &k.name, &sealed, data, aad, who), |_| None)
            .await?;
        Ok(json!({ "data": out }))
    }

    /// Internal `vault_keep`
    pub(super) async fn vault_keep(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let caller = for_app(who, "keep")?.to_string();
        let subject = whose(who)?;
        let item_name = args["item"].as_str().unwrap_or_default().to_string();
        let item_c = item_name.clone();
        let there = self.vault_db(&subject, who, move |tx| find(tx, &item_c)).await?;
        if let Some(ref t) = there {
            may(t, Caller::App(&caller))?;
        }
        let id = there.as_ref().map(|i| i.id.clone()).unwrap_or_else(|| random_id(9));
        let kinds = self.vault_types(who).await?;
        let made = kept_by(&kinds, &caller, &item_name, &string_vec(&args["hosts"]))?;
        let mut values = Map::new();
        for (name, val) in args["fields"].as_object().into_iter().flatten() {
            let fname = field_name(name)?;
            values.insert(fname, json!({ "value": val.as_str().unwrap_or_default() }));
        }
        for name in string_vec(&args["random"]) {
            let fname = field_name(&name)?;
            values.insert(fname, json!({ "random": 32 }));
        }
        let all_hosts = match &there {
            Some(t) => dedup_strings(t.hosts.iter().cloned().chain(made.hosts.iter().cloned())),
            None => made.hosts.clone(),
        };
        let sealed_map = self
            .secrets_seal(&artifact_of(&subject, &id), values, &all_hosts, who)
            .await?;
        let fields: Vec<Field> = sealed_map
            .into_iter()
            .map(|(name, s)| Field {
                name,
                secret: true,
                value: None,
                sealed: s["sealed"].as_str().map(String::from),
                length: s["length"].as_i64(),
                sha256: s["sha256"].as_str().map(String::from),
            })
            .collect();
        let (id_c, item_c, all_c) = (id.clone(), item_name, all_hosts);
        self.vault_db(&subject, who, move |tx| {
            still_sealed(tx, there.as_ref(), Some(&all_c), &[])?;
            write_item(
                tx,
                &id_c,
                &item_c,
                Some(&made),
                Changes {
                    fields: fields.clone(),
                    hosts: (!made.hosts.is_empty()).then(|| made.hosts.clone()),
                    set: vec![],
                },
            )?;
            Ok(())
        })
        .await?;
        self.vault_made_artifact(&subject, &id, who).await?;
        Ok(json!({}))
    }

    /// Internal `vault_remove`
    pub(super) async fn vault_remove(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let caller = for_app(who, "remove")?.to_string();
        let subject = whose(who)?;
        let item_name = args["item"].as_str().unwrap_or_default().to_string();
        let item_c = item_name.clone();
        let target = self
            .vault_db(&subject, who, move |tx| {
                let Some(there) = find(tx, &item_c)? else { return Ok(None) };
                may(&there, Caller::App(&caller))?;
                Ok(Some(there.id))
            })
            .await?;
        if let Some(id) = target {
            let mut del_who = who.clone();
            del_who.subject = Some(subject.clone());
            del_who.caller["app"] = json!("vault");
            self.apps_call("soft-delete", "delete", json!({ "artifact": artifact_of(&subject, &id) }), &del_who)
                .await?;
        }
        Ok(json!({}))
    }

    /// Internal `vault_rename`
    pub(super) async fn vault_rename(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let caller = for_app(who, "rename")?.to_string();
        let subject = whose(who)?;
        let item_name = args["item"].as_str().unwrap_or_default().to_string();
        let to = args["to"].as_str().unwrap_or_default().to_string();
        self.vault_db(&subject, who, move |tx| {
            let there = found(tx, &item_name)?;
            may(&there, Caller::App(&caller))?;
            if to.trim().is_empty() {
                return Err(refused("An item has a name."));
            }
            if taken(tx, &to, Some(&there.id))? {
                return Err(refused(format!("There's an item named {to} already.")));
            }
            write_item(
                tx,
                &there.id,
                &there.name,
                None,
                Changes { set: vec![("name", json!(to))], ..Default::default() },
            )?;
            Ok(())
        })
        .await?;
        Ok(json!({}))
    }

    /// Internal `vault_contents_write`
    pub(super) async fn vault_contents_write(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let caller = for_app(who, "contents_write")?.to_string();
        let subject = whose(who)?;
        let item_name = args["item"].as_str().unwrap_or_default().to_string();
        let caller_c = caller.clone();
        let there = self
            .vault_db(&subject, who, move |tx| {
                let there = found(tx, &item_name)?;
                may(&there, Caller::App(&caller_c))?;
                Ok(there)
            })
            .await?;
        let mut apps = vec![caller];
        apps.extend(string_vec(&args["with"]));
        let art = self.contents_artifact(&subject, who, &there, &apps).await?;
        Ok(json!({ "artifact": art, "key": format!("contents/{}", random_id(16)) }))
    }

    /// Internal `vault_contents_keep`
    pub(super) async fn vault_contents_keep(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let caller = for_app(who, "contents_keep")?.to_string();
        let subject = whose(who)?;
        let item_name = args["item"].as_str().unwrap_or_default().to_string();
        let cname = args["name"].as_str().unwrap_or_default().to_string();
        let art_arg = args["artifact"].as_str().unwrap_or_default().to_string();
        let key_arg = args["key"].as_str().unwrap_or_default().to_string();
        let size = args["size"].as_i64().unwrap_or(0);
        let subj_c = subject.clone();
        let key_c = key_arg.clone();
        let old_key = self
            .vault_db(&subject, who, move |tx| {
                let there = found(tx, &item_name)?;
                may(&there, Caller::App(&caller))?;
                let valid_key = key_c
                    .strip_prefix("contents/")
                    .is_some_and(|r| !r.is_empty() && r.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
                if art_arg != artifact_of(&subj_c, &there.id) || !valid_key {
                    return Err(refused("Those aren't contents of this item."));
                }
                let was = there.contents.get(&cname).map(|c| c.key.clone());
                tx.exec(
                    "insert into contents (item, name, key, size, at) values (?1, ?2, ?3, ?4, ?5) \
                     on conflict (item, name) do update set key = excluded.key, size = excluded.size, at = excluded.at",
                    &[json!(there.id), json!(cname), json!(key_c), json!(size), json!(now_secs())],
                    false,
                )
                .map_err(|e| e.to_string())?;
                write_item(tx, &there.id, &there.name, None, Changes::default())?;
                Ok(was.filter(|k| k != &key_c).map(|k| format!("{art_arg}/{k}")))
            })
            .await?;
        if let Some(old_full) = old_key {
            let bucket = self.config.bucket.clone();
            let _ = tokio::task::spawn_blocking(move || bucket.remove(&old_full)).await;
        }
        Ok(json!({ "size": size }))
    }

    /// Internal `vault_contents_read`
    pub(super) async fn vault_contents_read(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let caller = for_app(who, "contents_read")?.to_string();
        let subject = whose(who)?;
        let item_name = args["item"].as_str().unwrap_or_default().to_string();
        let cname = args["name"].as_str().unwrap_or_default().to_string();
        let caller_c = caller.clone();
        let there = self
            .vault_db(&subject, who, move |tx| {
                let there = found(tx, &item_name)?;
                may(&there, Caller::App(&caller_c))?;
                Ok(there)
            })
            .await?;
        let Some(c) = there.contents.get(&cname) else {
            return Ok(Value::Null);
        };
        let mut apps = vec![caller];
        apps.extend(string_vec(&args["with"]));
        let art = self.contents_artifact(&subject, who, &there, &apps).await?;
        let key = if c.key.starts_with("contents/") {
            c.key.clone()
        } else {
            // One-time upgrade for pre-cutover Elixir contents rows where `vault.sql` copied the 32-byte AES-256-GCM
            // key (`$.key`) instead of `$.blob`, and left the blob encrypted in Elixir's chunked-AES format.
            self.upgrade_legacy_contents(&subject, who, &there.id, &cname, &c.key).await?
        };
        Ok(json!({ "artifact": art, "key": key }))
    }

    async fn upgrade_legacy_contents(
        &self,
        subject: &str,
        who: &Principal,
        item_id: &str,
        cname: &str,
        aes_key_b64: &str,
    ) -> Result<String, String> {
        let (codec, _) = self.open_encrypted(&format!("{subject}/made/vault/items"), who).await?;
        let bucket = self.config.bucket.clone();
        let art = artifact_of(subject, item_id);
        let item_blob_key = format!("{art}/item");
        let new_rel_key = format!("contents/{}", random_id(16));
        let new_full_key = format!("{art}/{new_rel_key}");
        let (subj_s, cname_s, key_b64, art_c, new_full_c) = (
            subject.to_string(),
            cname.to_string(),
            aes_key_b64.to_string(),
            art.clone(),
            new_full_key.clone(),
        );
        let (size, old_full_opt) = tokio::task::spawn_blocking(move || -> Result<(i64, Option<String>), String> {
            // Locate the pre-cutover chunked-AES blob from the original Elixir item JSON (`$.contents.<name>.blob`),
            // falling back to scanning `<art>/contents/` if `item` was overwritten.
            let mut candidates = Vec::new();
            if let Ok(Some((raw_item, _))) = bucket.read(&item_blob_key)
                && let Ok(plain_item) = codec.open(&item_blob_key, &raw_item)
                && let Ok(v) = serde_json::from_slice::<Value>(&plain_item)
                && let Some(blob_path) = v["contents"][&cname_s]["blob"].as_str()
            {
                candidates.push(format!("{subj_s}/made/vault/{blob_path}"));
            }
            if let Ok(listed) = bucket.list(&format!("{art_c}/contents/")) {
                for k in listed {
                    if !candidates.contains(&k) {
                        candidates.push(k);
                    }
                }
            }
            for cand in candidates {
                let Ok(Some((raw, _))) = bucket.read(&cand) else { continue };
                if let Ok(plaintext) = decrypt_legacy_chunked_aes(&raw, &key_b64) {
                    let sealed = codec.seal(&new_full_c, &plaintext).map_err(|e| e.to_string())?;
                    bucket.write(&new_full_c, &sealed).map_err(|e| e.to_string())?;
                    return Ok((plaintext.len() as i64, Some(cand)));
                }
            }
            Err(refused("The user data dir to start from isn't where it was kept."))
        })
        .await
        .map_err(|e| e.to_string())??;

        let (id_c, cname_c, new_rel_c) = (item_id.to_string(), cname.to_string(), new_rel_key.clone());
        self.vault_db(subject, who, move |tx| {
            tx.exec(
                "update contents set key = ?1, size = ?2 where item = ?3 and name = ?4",
                &[json!(new_rel_c), json!(size), json!(id_c), json!(cname_c)],
                false,
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .await?;
        if let Some(old_full) = old_full_opt {
            let bucket = self.config.bucket.clone();
            let _ = tokio::task::spawn_blocking(move || bucket.remove(&old_full)).await;
        }
        Ok(new_rel_key)
    }

    /// Alarm handler for `ActorId::new("vault", subject)` (invoked directly by `timer.rs`).
    pub(crate) async fn vault_alarm(&self, subject: &str) -> Result<(), String> {
        let who = Principal {
            actor: None,
            subject: Some(subject.to_string()),
            caller: json!({ "kind": "housekeeping", "permissions": [] }),
        };
        let expired = self
            .vault_db(subject, &who, |tx| {
                let gone = expire_in_tx(tx, now_secs())?;
                arm_in_tx(tx)?;
                Ok(gone)
            })
            .await?;
        for r in &expired {
            if subject.starts_with("users/") {
                let asker = self.asker(r.app.as_deref(), r.by.as_deref());
                self.vault_notify(
                    subject,
                    &who,
                    &format!("{asker}'s request for {} expired", r.title),
                    &format!("Nobody answered it in a week. {asker} can ask again."),
                    Some("accounts"),
                    "settings",
                )
                .await?;
            }
        }
        Ok(())
    }

    /// Hook handler for `soft-delete.moved` (invoked by `Server::heard`).
    pub(crate) async fn vault_on_moved(&self, about: &Value, who: &Principal) -> Result<(), String> {
        let subject = whose(who)?;
        let prefix = format!("{subject}/made/vault/");
        let Some(artifact_str) = about["artifact"].as_str() else { return Ok(()) };
        let Some(id) = artifact_str.strip_prefix(&prefix) else { return Ok(()) };
        let to = about["to"].as_str().unwrap_or_default().to_string();
        let id_s = id.to_string();
        let row_name = self
            .vault_db(&subject, who, move |tx| {
                let rows = tx
                    .exec("select name from items where id = ?1", &[json!(id_s)], true)
                    .map_err(|e| e.to_string())?;
                let Some(name) = rows.first().and_then(|r| r["name"].as_str().map(String::from)) else {
                    return Ok(None);
                };
                match to.as_str() {
                    "deleted" => {
                        tx.exec("update items set deleted = ?1 where id = ?2", &[json!(now_secs()), json!(id_s)], false)
                            .map_err(|e| e.to_string())?;
                    }
                    "active" => {
                        let mut candidate = name.clone();
                        let mut n = 2usize;
                        while taken(tx, &candidate, Some(&id_s))? {
                            candidate = format!("{name} {n}");
                            n += 1;
                        }
                        tx.exec(
                            "update items set deleted = null, name = ?1 where id = ?2",
                            &[json!(candidate), json!(id_s)],
                            false,
                        )
                        .map_err(|e| e.to_string())?;
                    }
                    _ => {
                        tx.exec("delete from fields where item = ?1", &[json!(id_s)], false)
                            .map_err(|e| e.to_string())?;
                        tx.exec("delete from contents where item = ?1", &[json!(id_s)], false)
                            .map_err(|e| e.to_string())?;
                        tx.exec("delete from items where id = ?1", &[json!(id_s)], false)
                            .map_err(|e| e.to_string())?;
                    }
                }
                Ok(Some(name))
            })
            .await?;

        let Some(name) = row_name else { return Ok(()) };
        if about["to"] == "deleted" && about["agent"] == true {
            let section = match about["item"].as_str() {
                Some(it) => format!("deleted#item={}", encode_uri_component(it)),
                None => "deleted".into(),
            };
            self.vault_notify(
                &subject,
                who,
                &format!("An agent deleted {name}"),
                "It's in Recently Deleted for 30 days. Restore it there if you want it back.",
                Some(&section),
                "settings",
            )
            .await?;
        }
        self.changed_by("vault", &json!({ "kind": "mutation" }), who);
        Ok(())
    }
}
