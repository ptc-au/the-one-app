//! Soft Delete (Recently Deleted): keeps deleted artifacts and deployed apps aside for 30 days so they can be
//! restored, then purges them for good. Owned by One Core and stored in `ActorId::new("soft-delete", "network")`
//! (`<prefix>network/own/soft-delete/`, `Codec::Plain`) with the exact `items` table `apps/soft-delete` used, so
//! every item deleted before this change restores seamlessly.
//!
//! State transitions (model-checked in `core/runtime/checks/soft_delete_purge.rs`):
//!   active  ─delete─►  deleted ─30d / purge─► purging ─► purged
//!   deleted ─restore─► active (at its name, or beside it as `<name>-2` if taken)
//!   purging ─fail─►    deleted (retried the next day)
//!   purging ─stale─►   purging (resumed by daily expire)
use super::{Principal, Server, bindings, permissions};
use crate::actor::{ActorHost, ActorId};
use crate::database::bucket::{BucketStore, Codec, List};
use crate::database::lease::Seen;
use crate::database::storage::SqlTx;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

/// Exact migration of the `soft-delete` network database (`pragma user_version = 1`).
pub const SCHEMA: [&str; 1] = ["create table items (id text primary key, record text not null)"];

/// How long a deleted item can be restored before it's purged (30 days, ms).
pub const RETENTION: i64 = 30 * 86_400_000;
/// How long after a failed purge it's tried again (1 day, ms).
pub const RETRY: i64 = 86_400_000;
/// How long an in-progress move may take before it's treated as cut short (1 hour, ms).
pub const STALE: i64 = 3_600_000;
/// Daily cron schedule for expiring deleted items and finishing cut-short moves.
pub const DAILY_CRON: &str = "17 3 * * *";

static MADE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(users/[^/]+|groups/[^/]+|network)/made/([^/]+)/([A-Za-z0-9_-]+)$").unwrap());
static APP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(users/[^/]+|groups/[^/]+|network)/apps/([a-z][a-z0-9-]*)$").unwrap());
static OWN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(users/[^/]+|groups/[^/]+|network)/own/([a-z][a-z0-9-]*)$").unwrap());
static NUMBERED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(.*)-(\d+)$").unwrap());

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

fn housekeeping() -> Principal {
    Principal { actor: None, subject: Some("network".into()), caller: json!({ "kind": "housekeeping", "permissions": [] }) }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ItemApp {
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Item {
    pub owner: String,
    pub artifacts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listings: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<ItemApp>,
    pub title: String,
    pub by: String,
    #[serde(default)]
    pub agent: bool,
    pub at: i64,
    pub state: String,
    #[serde(default)]
    pub moved: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "as")]
    pub restored_as: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partly: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub erasing: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailHow {
    Partly,
    Whole,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    Delete(Item),
    Moved,
    Restore(BTreeMap<String, String>),
    Purge,
    Erasing,
    Fail { why: String, how: FailHow },
    Resume(i64),
    Purged,
}

/// Whether a deleted item is due to be purged at `now`: either past the 30-day retention window, or a failed purge
/// whose retry time (`now + 24h`) has arrived.
pub fn purge_due(item: &Item, now: i64) -> bool {
    item.state == "deleted"
        && (item.at + RETENTION <= now || item.retry.is_some())
        && item.retry.unwrap_or(0) <= now
}

/// Pure transition table: where an item goes on `event` from `was` (`None` = active) at `now`, or why it can't.
pub fn move_item(was: Option<&Item>, event: Event, now: i64) -> Result<Item, String> {
    let Some(was) = was else {
        return match event {
            Event::Delete(mut item) => {
                item.state = "deleted".into();
                item.moved = false;
                Ok(item)
            }
            _ => Err("That isn't in Recently Deleted. `soft-delete list` lists what is.".into()),
        };
    };
    match was.state.as_str() {
        "deleted" => match event {
            Event::Moved => {
                let mut next = was.clone();
                next.moved = true;
                Ok(next)
            }
            Event::Restore(as_map) => {
                if was.partly.unwrap_or(false) {
                    Err("Part of it was deleted for good already, so it can't come back as it was. It's purged tomorrow.".into())
                } else {
                    let mut next = was.clone();
                    next.state = "active".into();
                    next.restored_as = Some(as_map);
                    next.since = Some(now);
                    Ok(next)
                }
            }
            Event::Purge => {
                let mut next = was.clone();
                next.state = "purging".into();
                next.since = Some(now);
                Ok(next)
            }
            other => Err(format!("An item that's deleted can't be moved by {other:?}.")),
        },
        "purging" => match event {
            Event::Erasing => {
                let mut next = was.clone();
                next.erasing = Some(true);
                Ok(next)
            }
            Event::Resume(stale) => {
                if was.since.unwrap_or(0) < stale {
                    let mut next = was.clone();
                    next.since = Some(now);
                    Ok(next)
                } else {
                    Err("It's being deleted for good right now.".into())
                }
            }
            Event::Fail { why, how } => {
                let mut next = was.clone();
                next.erasing = None;
                next.state = "deleted".into();
                next.why = Some(why);
                next.retry = Some(now + RETRY);
                next.partly = Some(was.partly.unwrap_or(false) || how == FailHow::Partly);
                Ok(next)
            }
            Event::Purged => {
                let mut next = was.clone();
                next.state = "purged".into();
                Ok(next)
            }
            _ => Err("It's being deleted for good right now.".into()),
        },
        "active" => Err("It was restored already.".into()),
        "purged" => Err("It was deleted for good already.".into()),
        state => Err(format!("An item that's {state} can't be moved by {event:?}.")),
    }
}

/// The name of the app an artifact belongs to: the one that made it, or the app itself.
pub fn app_of(name: &str) -> Option<&str> {
    MADE.captures(name)
        .or_else(|| APP.captures(name))
        .or_else(|| OWN.captures(name))
        .and_then(|c| c.get(2).map(|m| m.as_str()))
}

pub fn owner_of(name: &str) -> String {
    permissions::owner_of(name).unwrap_or_else(|| "network".into())
}

pub fn is_app_artifact(name: &str) -> bool {
    APP.is_match(name)
}

pub fn is_made_artifact(name: &str) -> bool {
    MADE.is_match(name)
}

/// Where an app's listing among those deployed is: `network/deployed/<owner>/<name>`.
pub fn listing_key(app: &str) -> String {
    let owner = owner_of(app);
    let name = app.rsplit('/').next().unwrap_or_default();
    format!("network/deployed/{owner}/{name}")
}

/// Where an item's artifact `n` waits while it's deleted.
pub fn aside_prefix(item: &Item, id: &str, n: usize) -> String {
    format!("{}/made/soft-delete/{id}/{n}/", item.owner)
}

fn at_rest(item: &Item) -> bool {
    item.state == "deleted" && item.moved && !item.partly.unwrap_or(false)
}

/// What of the bucket may be moving at any moment (for `backups.changing`): every item's aside prefix, and for items
/// not at rest, their original and restored prefixes.
pub fn changing_prefixes(items: &[(String, Item)]) -> Vec<String> {
    let mut prefixes = BTreeSet::new();
    for (id, item) in items {
        for (n, name) in item.artifacts.iter().enumerate() {
            prefixes.insert(aside_prefix(item, id, n));
            if !at_rest(item) {
                prefixes.insert(format!("{name}/"));
                if let Some(ref as_map) = item.restored_as {
                    for target in as_map.values() {
                        prefixes.insert(format!("{target}/"));
                    }
                }
            }
        }
    }
    prefixes.into_iter().collect()
}

/// Rewrites `old` → `to` wherever a JSON record names it (as a whole string, path prefix, or `::old/`).
pub fn renamed_in(value: Value, old: &str, to: &str) -> Value {
    let rewrite = |s: &str| -> String {
        if s == old {
            to.to_string()
        } else if s.starts_with(&format!("{old}/")) {
            format!("{to}{}", &s[old.len()..])
        } else {
            s.replace(&format!("::{old}/"), &format!("::{to}/"))
        }
    };
    match value {
        Value::String(s) => Value::String(rewrite(&s)),
        Value::Array(arr) => Value::Array(arr.into_iter().map(|v| renamed_in(v, old, to)).collect()),
        Value::Object(map) => {
            Value::Object(map.into_iter().map(|(k, v)| (rewrite(&k), renamed_in(v, old, to))).collect())
        }
        other => other,
    }
}

pub fn taken(bucket: &dyn BucketStore, name: &str) -> Result<bool, String> {
    let page = bucket
        .page(&List { prefix: format!("{name}/"), limit: Some(1), ..List::default() })
        .map_err(|e| e.to_string())?;
    Ok(!page.objects.is_empty())
}

pub fn free_name(bucket: &dyn BucketStore, name: &str) -> Result<String, String> {
    let (base, from) = match NUMBERED.captures(name) {
        Some(caps) => (caps[1].to_string(), caps[2].parse::<u64>().unwrap_or(1) + 1),
        None => (name.to_string(), 2),
    };
    for n in from.. {
        let candidate = format!("{base}-{n}");
        if !taken(bucket, &candidate)? {
            return Ok(candidate);
        }
    }
    unreachable!()
}

/// Runs `work` on the network's `soft-delete` Actor database in one transaction.
pub fn in_db<T>(
    actors: &ActorHost,
    mut work: impl FnMut(&mut SqlTx<'_>) -> anyhow::Result<T>,
) -> Result<T, String> {
    let id = ActorId::new("soft-delete", "network");
    actors.call(&id, &Codec::Plain, &SCHEMA, Seen::Any, &mut work).map(|(v, _)| v).map_err(|e| e.to_string())
}

fn get_tx(tx: &mut SqlTx<'_>, id: &str) -> Result<Option<Item>, String> {
    let rows = tx.exec("select record from items where id = ?", &[json!(id)], true).map_err(|e| e.to_string())?;
    match rows.first().and_then(|r| r.get("record").and_then(Value::as_str)) {
        Some(raw) => serde_json::from_str::<Item>(raw).map(Some).map_err(|e| e.to_string()),
        None => Ok(None),
    }
}

fn all_tx(tx: &mut SqlTx<'_>) -> Result<Vec<(String, Item)>, String> {
    let rows = tx.exec("select id, record from items", &[], true).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let id = row.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        let raw = row.get("record").and_then(Value::as_str).unwrap_or_default();
        if let Ok(item) = serde_json::from_str::<Item>(raw) {
            out.push((id, item));
        }
    }
    Ok(out)
}

fn change_tx(tx: &mut SqlTx<'_>, id: &str, event: Event, now: i64) -> Result<Item, String> {
    let was = get_tx(tx, id)?;
    let next = move_item(was.as_ref(), event, now)?;
    let raw = serde_json::to_string(&next).map_err(|e| e.to_string())?;
    tx.exec("insert or replace into items (id, record) values (?, ?)", &[json!(id), json!(raw)], false)
        .map_err(|e| e.to_string())?;
    Ok(next)
}

// ---- Server integration ----

impl Server {
    async fn sd_db<T: Send + 'static>(
        &self,
        work: impl FnMut(&mut SqlTx<'_>) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let actors = self.actors.clone();
        let mut work = work;
        tokio::task::spawn_blocking(move || {
            let mut inner: Option<Result<T, String>> = None;
            let res = in_db(&actors, |tx| {
                let r = work(tx);
                let failed = r.is_err();
                inner = Some(r);
                if failed {
                    anyhow::bail!("rollback")
                }
                Ok(())
            });
            match inner {
                Some(r) => r,
                None => Err(res.err().unwrap_or_else(|| "soft-delete database error".into())),
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }

    /// What prefixes Backups should skip because Soft Delete is moving or erasing them (`backups.changing`).
    pub(super) async fn soft_delete_changing(&self) -> Result<Vec<String>, String> {
        let items = self.sd_db(all_tx).await?;
        Ok(changing_prefixes(&items))
    }

    /// Rewrites `old` → `to` across all soft-delete records (`renames.rs::rename`).
    pub(super) async fn soft_delete_renamed(&self, old: &str, to: &str) -> Result<(), String> {
        let (old_s, to_s) = (old.to_string(), to.to_string());
        self.sd_db(move |tx| {
            let rows = tx.exec("select id, record from items", &[], true).map_err(|e| e.to_string())?;
            for row in rows {
                let id = row.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
                let raw = row.get("record").and_then(Value::as_str).unwrap_or_default();
                let val: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
                let next = renamed_in(val, &old_s, &to_s).to_string();
                tx.exec("update items set record = ? where id = ?", &[json!(next), json!(id)], false)
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        })
        .await
    }

    async fn sd_owner(&self, who: &Principal, name: &str) -> Result<(), String> {
        let asker = permissions::asking(who);
        self.reaches(&asker, "owner", name).await
    }

    async fn sd_owns(&self, who: &Principal, item: &Item) -> bool {
        if item.app.is_some() {
            if who.subject.as_deref() == Some(item.owner.as_str()) {
                self.owns(who, &item.owner).await
            } else {
                self.sd_owner(who, &item.owner).await.is_ok()
            }
        } else {
            match item.artifacts.first() {
                Some(first) => self.sd_owner(who, first).await.is_ok(),
                None => false,
            }
        }
    }

    async fn sd_owned(&self, who: &Principal, id: &str) -> Result<Item, String> {
        let id_s = id.to_string();
        let one = self.sd_db(move |tx| get_tx(tx, &id_s)).await?;
        match one {
            Some(item) if self.sd_owns(who, &item).await => Ok(item),
            _ => Err(refused("That isn't in Recently Deleted.\n\n`soft-delete list` lists what is.")),
        }
    }

    async fn sd_shown(&self, who: &Principal) -> Result<Vec<(String, Item)>, String> {
        let all = self.sd_db(all_tx).await?;
        let mut out = Vec::new();
        for (id, item) in all {
            if who.subject.as_deref().is_some_and(|s| s.starts_with("groups/") && item.owner != s) {
                continue;
            }
            if self.sd_owns(who, &item).await {
                out.push((id, item));
            }
        }
        Ok(out)
    }

    async fn sd_notify(&self, item: &Item, to: &str, extra: Value) -> Result<(), String> {
        let subject_who = Principal { subject: Some(item.owner.clone()), ..housekeeping() };
        for name in &item.artifacts {
            let mut about = extra.as_object().cloned().unwrap_or_default();
            if to == "active"
                && let Some(as_name) = item.restored_as.as_ref().and_then(|m| m.get(name))
                && as_name != name
            {
                about.insert("as".into(), json!(as_name));
            }
            about.insert("artifact".into(), json!(name));
            about.insert("to".into(), json!(to));
            self.hook("collect", "soft-delete.moved", Value::Object(about), &subject_who).await?;
        }
        Ok(())
    }

    async fn sd_moved_aside(&self, item: &Item, id: &str) -> Result<(), String> {
        let bucket = self.config.bucket.clone();
        let (item, id) = (item.clone(), id.to_string());
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            for (n, name) in item.artifacts.iter().enumerate() {
                bindings::moved(&*bucket, &format!("{name}/"), &aside_prefix(&item, &id, n))?;
                if APP.is_match(name) {
                    bucket.remove(&listing_key(name)).map_err(|e| e.to_string())?;
                }
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?
    }

    async fn sd_back(&self, id: &str) -> Result<Item, String> {
        let id_s = id.to_string();
        let item = self
            .sd_db(move |tx| get_tx(tx, &id_s))
            .await?
            .ok_or_else(|| "item disappeared".to_string())?;
        let bucket = self.config.bucket.clone();
        let (item_c, id_c) = (item.clone(), id.to_string());
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let as_map = item_c.restored_as.as_ref().ok_or("missing restore target")?;
            for (n, name) in item_c.artifacts.iter().enumerate() {
                let target = as_map.get(name).map(String::as_str).unwrap_or(name.as_str());
                bindings::moved(&*bucket, &aside_prefix(&item_c, &id_c, n), &format!("{target}/"))?;
            }
            for name in item_c.artifacts.iter().filter(|a| APP.is_match(a)) {
                let target = as_map.get(name).map(String::as_str).unwrap_or(name.as_str());
                let listed = item_c
                    .listings
                    .as_ref()
                    .and_then(|l| l.get(name).cloned())
                    .or_else(|| {
                        bucket
                            .read(&format!("{target}/latest"))
                            .ok()
                            .flatten()
                            .map(|(b, _)| String::from_utf8_lossy(&b).to_string())
                    });
                if let Some(listed) = listed {
                    let _ = bucket
                        .write_if_absent(&listing_key(target), listed.as_bytes())
                        .map_err(|e| e.to_string())?;
                }
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())??;
        let id_s = id.to_string();
        self.sd_db(move |tx| {
            tx.exec("delete from items where id = ?", &[json!(id_s)], false).map_err(|e| e.to_string())?;
            Ok(())
        })
        .await?;
        self.sd_notify(&item, "active", json!({})).await?;
        Ok(item)
    }

    async fn sd_aside(&self, id: &str) -> Result<(), String> {
        let id_s = id.to_string();
        let item = self
            .sd_db(move |tx| get_tx(tx, &id_s))
            .await?
            .ok_or_else(|| "item disappeared".to_string())?;
        self.sd_moved_aside(&item, id).await?;
        let id_s = id.to_string();
        let moved = self.sd_db(move |tx| change_tx(tx, &id_s, Event::Moved, now_ms())).await;
        match moved {
            Ok(done) => {
                self.sd_notify(&done, "deleted", json!({ "item": id, "agent": done.agent })).await?;
                Ok(())
            }
            Err(why) => {
                let id_s = id.to_string();
                let current = self.sd_db(move |tx| get_tx(tx, &id_s)).await?;
                if current.is_some_and(|c| c.state == "active") {
                    self.sd_back(id).await?;
                    return Ok(());
                }
                Err(why)
            }
        }
    }

    async fn sd_gone(&self, id: &str, item: &Item) -> Result<(), String> {
        let id_s = id.to_string();
        self.sd_db(move |tx| {
            tx.exec("delete from items where id = ?", &[json!(id_s)], false).map_err(|e| e.to_string())?;
            Ok(())
        })
        .await?;
        self.sd_notify(item, "purged", json!({})).await?;
        Ok(())
    }

    async fn sd_failed(&self, id: &str, why: &str, how: FailHow) -> String {
        let (id_s, why_s) = (id.to_string(), why.to_string());
        let _ = self.sd_db(move |tx| change_tx(tx, &id_s, Event::Fail { why: why_s.clone(), how }, now_ms())).await;
        format!("It couldn't be deleted for good yet. It's tried again tomorrow.\n\n{why}")
    }

    async fn sd_purge_one(&self, id: &str, event: Event) -> Result<Vec<String>, String> {
        let id_s = id.to_string();
        let item = match self.sd_db(move |tx| change_tx(tx, &id_s, event.clone(), now_ms())).await {
            Ok(item) => item,
            Err(why) => return Err(why),
        };
        if !item.moved
            && let Err(why) = self.sd_moved_aside(&item, id).await
        {
            return Err(self.sd_failed(id, &why, FailHow::Whole).await);
        }
        let id_s = id.to_string();
        let erasing = match self.sd_db(move |tx| change_tx(tx, &id_s, Event::Erasing, now_ms())).await {
            Ok(item) => item,
            Err(why) => return Err(self.sd_failed(id, &why, FailHow::Whole).await),
        };
        let bucket = self.config.bucket.clone();
        let (item_c, id_c) = (erasing.clone(), id.to_string());
        let erased = tokio::task::spawn_blocking(move || -> Result<(), (String, FailHow)> {
            for n in 0..item_c.artifacts.len() {
                let blobs = bucket
                    .list(&aside_prefix(&item_c, &id_c, n))
                    .map_err(|e| (e.to_string(), FailHow::Partly))?;
                for blob in blobs {
                    bucket.remove(&blob).map_err(|e| (format!("{blob} wasn't removed: {e}"), FailHow::Partly))?;
                }
            }
            for name in item_c.artifacts.iter().filter(|a| APP.is_match(a)) {
                bucket.remove(&listing_key(name)).map_err(|e| (e.to_string(), FailHow::Partly))?;
            }
            Ok(())
        })
        .await
        .map_err(|e| (e.to_string(), FailHow::Partly))
        .and_then(|r| r);
        if let Err((why, how)) = erased {
            return Err(self.sd_failed(id, &why, how).await);
        }
        let id_s = id.to_string();
        let purged = match self.sd_db(move |tx| change_tx(tx, &id_s, Event::Purged, now_ms())).await {
            Ok(item) => item,
            Err(why) => return Err(self.sd_failed(id, &why, FailHow::Partly).await),
        };
        if let Err(why) = self.sd_gone(id, &purged).await {
            return Err(why);
        }
        Ok(purged.artifacts)
    }

    /// Expires items past 30 days and finishes cut-short moves (`soft-delete_expire` and daily schedule).
    pub(super) async fn soft_delete_expire_all(&self) -> Result<Vec<String>, String> {
        let all = self.sd_db(all_tx).await?;
        let now = now_ms();
        let stale = now - STALE;
        let mut purged = Vec::new();
        for (id, item) in all {
            let since = item.since.unwrap_or(0);
            let res: Result<Vec<String>, String> = match item.state.as_str() {
                "active" if since < stale => self.sd_back(&id).await.map(|_| vec![]),
                "purged" => self.sd_gone(&id, &item).await.map(|_| vec![]),
                "purging" if since < stale => self.sd_purge_one(&id, Event::Resume(stale)).await,
                "deleted" if !item.moved && item.at < stale => self.sd_aside(&id).await.map(|_| vec![]),
                "deleted" if purge_due(&item, now) => {
                    self.sd_purge_one(&id, Event::Purge).await
                }
                _ => Ok(vec![]),
            };
            match res {
                Ok(done) => purged.extend(done),
                Err(why) => eprintln!("soft-delete couldn't expire {id}: {why}"),
            }
        }
        Ok(purged)
    }

    /// Dispatches a `soft-delete_*` core tool (`tool` without the `soft-delete_` prefix).
    pub(super) async fn soft_delete_tool(
        &self,
        tool: &str,
        args: &Value,
        who: &Principal,
    ) -> Result<Value, String> {
        let text = |k: &str| args[k].as_str().unwrap_or_default().to_string();
        let (answer, mutated, refresh_listings): (Value, bool, bool) = match tool {
            "delete" => {
                let name = text("artifact");
                let app_name = app_of(&name);
                if !(APP.is_match(&name) || (MADE.is_match(&name) && app_name != Some("soft-delete"))) {
                    return Err(refused(format!(
                        "{name} isn't something an app made, or an app someone deployed, as its name says.\n\nusers/alice/made/git-repos/notes, users/alice/apps/notes"
                    )));
                }
                if APP.is_match(&name) && app_name.is_some_and(super::tools::owns_namespace) {
                    return Err(refused(format!("{name} is part of One Core and can't be deleted.")));
                }
                self.sd_owner(who, &name).await.map_err(refused)?;
                let bucket = self.config.bucket.clone();
                let name_c = name.clone();
                let exists = tokio::task::spawn_blocking(move || taken(&*bucket, &name_c))
                    .await
                    .map_err(|e| e.to_string())??;
                if !exists {
                    return Err(refused(format!(
                        "There's nothing at {name}.\n\n`soft-delete list` lists what's deleted."
                    )));
                }
                let is_app = APP.is_match(&name);
                let listings = if is_app {
                    let bucket = self.config.bucket.clone();
                    let lk = listing_key(&name);
                    let listed = tokio::task::spawn_blocking(move || bucket.read(&lk).map_err(|e| e.to_string()))
                        .await
                        .map_err(|e| e.to_string())??;
                    let mut map = BTreeMap::new();
                    if let Some((bytes, _)) = listed {
                        map.insert(name.clone(), String::from_utf8_lossy(&bytes).to_string());
                    }
                    Some(map)
                } else {
                    Some(BTreeMap::new())
                };
                let agent =
                    who.caller["kind"] == "person" && who.caller["agent"] == true && who.caller["app"].is_null();
                let by = if who.caller["kind"] == "person" {
                    who.caller["user"].as_str().unwrap_or("network").to_string()
                } else {
                    who.subject.clone().unwrap_or_else(|| "network".into())
                };
                let deployed = self.deployed();
                let title = deployed_by_name(&deployed, app_name)
                    .and_then(|d| d["title"].as_str())
                    .or(app_name)
                    .unwrap_or(&name)
                    .to_string();
                let mut random = [0u8; 12];
                getrandom::fill(&mut random).map_err(|e| e.to_string())?;
                let id = hex::encode(random);
                let item = Item {
                    owner: owner_of(&name),
                    artifacts: vec![name.clone()],
                    listings,
                    app: None,
                    title,
                    by,
                    agent,
                    at: now_ms(),
                    state: "deleted".into(),
                    moved: false,
                    since: None,
                    restored_as: None,
                    why: None,
                    retry: None,
                    partly: None,
                    erasing: None,
                };
                let id_s = id.clone();
                self.sd_db(move |tx| change_tx(tx, &id_s, Event::Delete(item.clone()), now_ms())).await?;
                self.sd_aside(&id).await?;
                (json!({ "item": id, "artifact": name }), true, is_app)
            }
            "list" => {
                let deployed = self.deployed();
                let shown = self.sd_shown(who).await?;
                let mut deleted: Vec<(i64, Value)> = shown
                    .into_iter()
                    .filter(|(_, one)| one.state == "deleted" || one.state == "purging")
                    .map(|(id, one)| {
                        let first = one.artifacts.first().map(String::as_str).unwrap_or_default();
                        let of = app_of(first);
                        let names = if one.app.is_none()
                            && one.artifacts.len() == 1
                            && deployed_by_name(&deployed, of)
                                .and_then(|d| d["tools"].as_array())
                                .is_some_and(|tools| tools.iter().any(|t| t == "names"))
                        {
                            of.map(String::from)
                        } else {
                            None
                        };
                        let icon_app = one.app.as_ref().map(|a| a.name.as_str()).or(of);
                        let icon = deployed_by_name(&deployed, icon_app).and_then(|d| d["icon"].as_str()).map(String::from);
                        let opens = app_opens(&deployed, &one);
                        let at = one.at;
                        (
                            at,
                            json!({
                                "item": id,
                                "state": one.state,
                                "artifacts": one.artifacts,
                                "app": one.app.as_ref().map(|a| a.name.as_str()),
                                "title": one.title,
                                "icon": icon,
                                "opens": opens,
                                "owner": one.owner,
                                "names": names,
                                "by": one.by,
                                "at": one.at,
                                "purges": one.at + RETENTION,
                                "why": one.why,
                            }),
                        )
                    })
                    .collect();
                deleted.sort_by(|a, b| b.0.cmp(&a.0));
                (json!({ "deleted": deleted.into_iter().map(|(_, v)| v).collect::<Vec<_>>() }), false, false)
            }
            "restore" => {
                let id = text("item");
                let item = self.sd_owned(who, &id).await?;
                let is_app = item.artifacts.iter().any(|a| APP.is_match(a));
                let bucket = self.config.bucket.clone();
                let item_c = item.clone();
                let as_map = tokio::task::spawn_blocking(move || -> Result<BTreeMap<String, String>, String> {
                    let mut map = BTreeMap::new();
                    for name in &item_c.artifacts {
                        let target = if item_c.moved && taken(&*bucket, name)? {
                            free_name(&*bucket, name)?
                        } else {
                            name.clone()
                        };
                        map.insert(name.clone(), target);
                    }
                    Ok(map)
                })
                .await
                .map_err(|e| e.to_string())??;
                let id_s = id.clone();
                let done = self
                    .sd_db(move |tx| change_tx(tx, &id_s, Event::Restore(as_map.clone()), now_ms()))
                    .await
                    .map_err(refused)?;
                let restored = if done.moved { self.sd_back(&id).await? } else { done };
                let deployed = self.deployed();
                let opens = app_opens(&deployed, &restored);
                let list: Vec<Value> = restored
                    .artifacts
                    .iter()
                    .map(|name| {
                        let target = restored
                            .restored_as
                            .as_ref()
                            .and_then(|m| m.get(name))
                            .map(String::as_str)
                            .unwrap_or(name.as_str());
                        json!({ "artifact": name, "as": target })
                    })
                    .collect();
                (json!({ "restored": list, "opens": opens, "title": restored.title }), true, is_app)
            }
            "purge" => {
                let id = text("item");
                self.sd_owned(who, &id).await?;
                let purged = self.sd_purge_one(&id, Event::Purge).await?;
                (json!({ "purged": purged }), true, false)
            }
            "purge_all" => {
                let mut purged = Vec::new();
                let mut any_failed = false;
                for (id, one) in self.sd_shown(who).await? {
                    if one.state == "deleted" {
                        match self.sd_purge_one(&id, Event::Purge).await {
                            Ok(done) => purged.extend(done),
                            Err(_) => any_failed = true,
                        }
                    }
                }
                if any_failed {
                    return Err("Some couldn't be deleted for good yet. They're tried again tomorrow.".into());
                }
                (json!({ "purged": purged }), true, false)
            }
            "expire" => {
                let purged = self.soft_delete_expire_all().await?;
                (json!({ "purged": purged }), !purged.is_empty(), false)
            }
            _ => return Err(refused(format!("There's no tool soft-delete_{tool}."))),
        };
        if refresh_listings
            && let Some(me) = self.me.get().and_then(std::sync::Weak::upgrade)
        {
            let _ = me.listings().await;
        }
        let _ = mutated;
        Ok(answer)
    }
}

fn deployed_by_name<'a>(apps: &'a [Value], name: Option<&str>) -> Option<&'a Value> {
    let name = name?;
    apps.iter().find(|one| one["app"].as_str().and_then(|a| a.rsplit('/').next()) == Some(name))
}

fn app_opens(apps: &[Value], one: &Item) -> bool {
    let name = one
        .app
        .as_ref()
        .map(|a| a.name.as_str())
        .or_else(|| one.artifacts.first().filter(|a| MADE.is_match(a)).and_then(|a| app_of(a)));
    let Some(name) = name else { return true };
    deployed_by_name(apps, Some(name))
        .and_then(|d| d["runsFor"].as_array())
        .is_some_and(|runs| runs.iter().any(|r| r == one.owner.as_str() || r == "network"))
}
