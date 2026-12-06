//! Permissions: Zanzibar-style relation tuples (`artifact`, `relation`, `who`) owned by One Core, answering `reach`,
//! group membership, ownership transfers, sharing links, and all `permissions_*` tools directly in Rust with no hook
//! round-trip to an app.
//!
//! Stored in `ActorId::new("permissions", "network")` (`<prefix>network/own/permissions/`, `Codec::Plain`) with the
//! exact schema `apps/permissions` used, so existing networks keep every tuple, group name, transfer and redirect
//! untouched.
use super::{Principal, Server, bindings, link_holder};
use crate::actor::{ActorHost, ActorId};
use crate::database::bucket::{BucketStore, Codec};
use crate::database::lease::Seen;
use crate::database::storage::SqlTx;
use base64::Engine as _;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::{BTreeSet, HashSet, VecDeque};
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

/// Exact 6 migrations of the `permissions` network database (`pragma user_version = 6`).
pub const SCHEMA: [&str; 6] = [
    "create table tuples (
       artifact text not null, relation text not null, who text not null, primary key (artifact, relation, who)
     ) without rowid",
    "create index tuples_by_who on tuples (who, relation)",
    "create table names (artifact text primary key, called text not null) without rowid",
    "create table transfers (artifact text primary key, receiver text not null, sender text not null, at integer not null) without rowid",
    "create table moved (old text primary key, new text not null) without rowid",
    "create table moving (artifact text primary key, receiver text not null, sender text not null) without rowid",
];

static MADE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(users/[^/]+|groups/[^/]+|network)/made/([^/]+)/([A-Za-z0-9_-]+)$").unwrap());
static GROUP_ARTIFACT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^groups/[^/]+$").unwrap());
static USER_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^users/[a-z0-9][a-z0-9.-]*$").unwrap());

const GROUPS_SQL: &str = "select artifact as next from tuples where relation = 'member' and who = ?";
const PARENTS_SQL: &str = "select who as next from tuples where relation = 'parent' and artifact = ?";
const MEMBERS_SQL: &str = "select who as next from tuples where relation = 'member' and artifact = ?";
const HAVING_SQL: &str = "select who from tuples where artifact = ? and relation = ? order by who";

pub const CHANGES_SHARES: [&str; 5] = ["shared", "check", "users", "members", "groups"];
pub const CHANGES_TRANSFERS: [&str; 4] = ["transfers", "shared", "check", "users"];

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

fn housekeeping() -> Principal {
    Principal { actor: None, subject: Some("network".into()), caller: json!({ "kind": "housekeeping", "permissions": [] }) }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// What each relation is satisfied by: an owner is an editor, an editor is a viewer, a deployer is deployer or owner.
pub fn enough(relation: &str) -> Option<[&'static str; 3]> {
    match relation {
        "viewer" => Some(["viewer", "editor", "owner"]),
        "editor" => Some(["editor", "owner", "owner"]),
        "owner" => Some(["owner", "owner", "owner"]),
        "deployer" => Some(["deployer", "owner", "owner"]),
        _ => None,
    }
}

/// Whose `name` is: `users/<who>`, `groups/<who>`, or `network`.
pub fn owner_of(name: &str) -> Option<String> {
    let mut parts = name.split('/');
    match (parts.next(), parts.next()) {
        (Some(kind @ ("users" | "groups")), Some(who)) if !who.is_empty() => Some(format!("{kind}/{who}")),
        (Some("network"), _) => Some("network".into()),
        _ => None,
    }
}

pub fn is_link(who: &str) -> bool {
    if let Some(rest) = who.strip_prefix("links/") {
        !rest.is_empty() && !rest.contains('/')
    } else if let Some((_, rest)) = who.rsplit_once("/links/") {
        !rest.is_empty() && !rest.contains('/')
    } else {
        false
    }
}

/// A user is in the network, as the holder of a link that leads to what's theirs isn't.
pub fn is_user(who: &str) -> bool {
    who.starts_with("users/") && !is_link(who)
}

/// Prefix owned by `who` without an explicit tuple: all of a user's, and what was made for a group or the network.
pub fn theirs(who: &str) -> String {
    if who.starts_with("users/") { format!("{who}/") } else { format!("{who}/made/") }
}

/// The artifact and what it's in by its name, ending at `network`.
pub fn up(artifact: &str) -> Vec<String> {
    let parts: Vec<&str> = artifact.split('/').collect();
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    for n in (2..=parts.len()).rev() {
        let joined = parts[..n].join("/");
        if seen.insert(joined.clone()) {
            names.push(joined);
        }
    }
    if seen.insert("network".to_string()) {
        names.push("network".to_string());
    }
    names
}

fn under(column: &str) -> String {
    format!("({column} = ? or substr({column}, 1, length(?) + 1) = ? || '/')")
}

fn short(artifact: &str) -> String {
    let parts: Vec<&str> = artifact.split('/').collect();
    if parts.len() >= 2 { parts[parts.len() - 2..].join("/") } else { artifact.to_string() }
}

fn app_of(artifact: &str) -> String {
    let parts: Vec<&str> = artifact.split('/').collect();
    let seg = if parts.len() >= 2 { parts[parts.len() - 2] } else { "" };
    seg.split('-')
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn named(who: &str) -> &str {
    who.rsplit('/').next().unwrap_or(who)
}

fn whom(who: &str) -> String {
    if who == "network" {
        "the network".into()
    } else if who.starts_with("groups/") {
        format!("the {} group", named(who))
    } else {
        named(who).to_string()
    }
}

fn whose(who: &str) -> String {
    format!("{}'s", whom(who))
}

fn article(relation: &str) -> String {
    if matches!(relation, "owner" | "editor") { format!("an {relation}") } else { format!("a {relation}") }
}

pub fn base32(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut bits = 0u32;
    let mut value = 0u32;
    let mut out = String::new();
    for &byte in bytes {
        value = (value << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 {
            out.push(ALPHABET[((value >> (bits - 5)) & 31) as usize] as char);
            bits -= 5;
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((value << (5 - bits)) & 31) as usize] as char);
    }
    out
}

pub fn group_slug(called: &str, random: &[u8; 5]) -> String {
    let plain: String = called
        .nfd()
        .filter(|c| !unicode_normalization::char::is_combining_mark(*c))
        .flat_map(char::to_lowercase)
        .collect();
    let mut slug = String::new();
    let mut dash = false;
    for c in plain.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if dash && !slug.is_empty() {
                slug.push('-');
            }
            dash = false;
            slug.push(c);
        } else {
            dash = true;
        }
    }
    if slug.starts_with(|c: char| c.is_ascii_lowercase()) { slug } else { format!("group-{}", base32(random)) }
}

/// Whoever asks: the call's person or link, or whoever it runs for where nobody asked, as for housekeeping.
pub fn asking(who: &Principal) -> String {
    match who.caller["kind"].as_str() {
        Some("person") => who.caller["user"].as_str().unwrap_or("network").to_string(),
        Some("link") => who.caller["link"].as_str().unwrap_or("network").to_string(),
        _ => who.subject.clone().unwrap_or_else(|| "network".into()),
    }
}

fn text_col(row: &Map<String, Value>, key: &str) -> String {
    row.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

// ---- Graph queries on an open transaction ----

pub fn followed(tx: &mut SqlTx<'_>, next_sql: &str, from: &[&str]) -> anyhow::Result<Vec<String>> {
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let mut todo: VecDeque<String> = from.iter().map(|s| (*s).to_string()).collect();
    while let Some(one) = todo.pop_front() {
        if !seen.insert(one.clone()) {
            continue;
        }
        found.push(one.clone());
        for row in tx.exec(next_sql, &[json!(one)], true)? {
            let next = text_col(&row, "next");
            if !next.is_empty() {
                todo.push_back(next);
            }
        }
    }
    Ok(found)
}

pub fn member(tx: &mut SqlTx<'_>, who: &str, of: &str) -> anyhow::Result<bool> {
    if of == "network" && is_user(who) {
        return Ok(true);
    }
    Ok(followed(tx, GROUPS_SQL, &[who])?.into_iter().any(|one| one != who && one == of))
}

pub fn may(tx: &mut SqlTx<'_>, who: &str, relation: &str, artifact: &str) -> anyhow::Result<bool> {
    let Some(en) = enough(relation) else { return Ok(false) };
    let starts: Vec<&str> = if is_user(who) { vec![who, "everyone"] } else { vec![who] };
    let whos = followed(tx, GROUPS_SQL, &starts)?;
    let mut member_of: Vec<String> = whos.iter().filter(|one| one.as_str() != who).cloned().collect();
    if is_user(who) {
        member_of.push("network".into());
    }
    let ups = up(artifact);
    let up_refs: Vec<&str> = ups.iter().map(String::as_str).collect();
    let places = followed(tx, PARENTS_SQL, &up_refs)?;
    let own_prefix = theirs(who);
    for at in places {
        if at.starts_with(&own_prefix) {
            return Ok(true);
        }
        if relation == "viewer" && member_of.iter().any(|one| at.starts_with(&theirs(one))) {
            return Ok(true);
        }
        for one in &whos {
            let found = tx.exec(
                "select 1 from tuples where artifact = ? and who = ? and relation in (?, ?, ?) limit 1",
                &[json!(at), json!(one), json!(en[0]), json!(en[1]), json!(en[2])],
                true,
            )?;
            if !found.is_empty() {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

pub fn users_with(tx: &mut SqlTx<'_>, artifact: &str, relation: &str) -> anyhow::Result<Vec<String>> {
    let Some(en) = enough(relation) else { return Ok(vec![]) };
    let ups = up(artifact);
    let up_refs: Vec<&str> = ups.iter().map(String::as_str).collect();
    let places = followed(tx, PARENTS_SQL, &up_refs)?;
    let mut seeds = Vec::new();
    for at in places {
        for row in tx.exec(
            "select who as next from tuples where artifact = ? and relation in (?, ?, ?)",
            &[json!(at), json!(en[0]), json!(en[1]), json!(en[2])],
            true,
        )? {
            let w = text_col(&row, "next");
            if !w.is_empty() {
                seeds.push(w);
            }
        }
    }
    let seed_refs: Vec<&str> = seeds.iter().map(String::as_str).collect();
    let mut users: Vec<String> = followed(tx, MEMBERS_SQL, &seed_refs)?
        .into_iter()
        .filter(|one| is_user(one) || one == "everyone")
        .collect();
    users.sort();
    users.dedup();
    Ok(users)
}

fn reaches_tx(tx: &mut SqlTx<'_>, who: &str, relation: &str, artifact: &str) -> Result<(), String> {
    let ok = may(tx, who, relation, artifact).map_err(|e| e.to_string())?;
    if ok { Ok(()) } else { Err(refused(format!("{who} isn't {} of {artifact}.", article(relation)))) }
}

fn shares_tx(tx: &mut SqlTx<'_>, asker: &str, at: &str, relation: &str) -> Result<(), String> {
    let needs_owner = matches!(relation, "owner" | "member" | "deployer" | "parent");
    reaches_tx(tx, asker, if needs_owner { "owner" } else { "editor" }, at)
}

fn keeps_an_owner(tx: &mut SqlTx<'_>, first: Option<&str>, at: &str, relation: &str, who: &str) -> Result<(), String> {
    if relation != "owner" {
        return Ok(());
    }
    if at == "network" && first == Some(who) {
        return Err(refused(format!(
            "{who} is the network's first owner, and stays an owner: it's written again each time the network is set up."
        )));
    }
    if at != "network" && !GROUP_ARTIFACT.is_match(at) {
        return Ok(());
    }
    let others = tx
        .exec("select who from tuples where artifact = ? and relation = 'owner' and who != ?", &[json!(at), json!(who)], true)
        .map_err(|e| e.to_string())?;
    let is = tx
        .exec("select 1 from tuples where artifact = ? and relation = 'owner' and who = ?", &[json!(at), json!(who)], true)
        .map_err(|e| e.to_string())?;
    if others.is_empty() && !is.is_empty() {
        return Err(refused(format!("{who} is the last owner of {at}. Make someone else its owner first.")));
    }
    Ok(())
}

fn mine(tx: &mut SqlTx<'_>, who: &str, to: &str) -> anyhow::Result<bool> {
    Ok(who == to || may(tx, who, "owner", to)?)
}

fn receivers(tx: &mut SqlTx<'_>, to: &str) -> anyhow::Result<Vec<String>> {
    if to.starts_with("users/") {
        Ok(vec![to.to_string()])
    } else {
        Ok(users_with(tx, to, "owner")?.into_iter().filter(|u| is_user(u)).collect())
    }
}

/// Checks `moved` table for any prefix of `artifact`, returning `(old, new)` candidates to verify against the bucket.
pub fn moved_candidates(tx: &mut SqlTx<'_>, artifact: &str) -> anyhow::Result<Vec<(String, String)>> {
    let names = up(artifact);
    if names.is_empty() {
        return Ok(vec![]);
    }
    let marks = vec!["?"; names.len()].join(", ");
    let params: Vec<Value> = names.into_iter().map(Value::String).collect();
    let rows = tx.exec(&format!("select old, new from moved where old in ({marks})"), &params, true)?;
    Ok(rows.into_iter().map(|r| (text_col(&r, "old"), text_col(&r, "new"))).collect())
}

/// Resolves where `artifact` moved if nothing new has been made at its old name since.
pub fn gone(bucket: &dyn BucketStore, candidates: &[(String, String)], artifact: &str) -> Result<Option<String>, String> {
    for (old, new) in candidates {
        if bucket.list(&format!("{old}/")).map_err(|e| e.to_string())?.is_empty() {
            return Ok(Some(format!("{new}{}", &artifact[old.len()..])));
        }
    }
    Ok(None)
}

// ---- Transfers (pure + transactional steps, model-checked in `checks/permissions_transfer.rs`) ----

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Moving {
    pub receiver: String,
    pub sender: String,
}

#[derive(Clone, Debug)]
pub struct TransferFacts {
    pub owner: String,
    pub app: String,
    pub blobs: Vec<String>,
    pub taken: bool,
    pub encrypted: bool,
    pub hooked: bool,
}

/// What an artifact is called once moved to `to`: `<to>/made/<app>/<id>`.
pub fn renamed_to(at: &str, to: &str) -> Result<String, String> {
    let Some(caps) = MADE.captures(at) else {
        return Err(refused(format!("{at} isn't something an app made for someone: users/alice/made/notes/7")));
    };
    let (from, app, id) = (&caps[1], &caps[2], &caps[3]);
    if owner_of(to).as_deref() != Some(to) {
        return Err(refused(format!("{to} isn't a user, a group or the network: users/<name>, groups/<name>, network")));
    }
    if from == to {
        return Err(refused(format!("{at} is {} already.", whose(to))));
    }
    Ok(format!("{to}/made/{app}/{id}"))
}

pub fn moving_tx(tx: &mut SqlTx<'_>, at: &str) -> anyhow::Result<Option<Moving>> {
    let rows = tx.exec("select receiver, sender from moving where artifact = ?", &[json!(at)], true)?;
    Ok(rows.first().map(|r| Moving { receiver: text_col(r, "receiver"), sender: text_col(r, "sender") }))
}

pub fn waiting_for_tx(tx: &mut SqlTx<'_>, at: &str) -> Result<Moving, String> {
    let rows = tx
        .exec("select receiver, sender from transfers where artifact = ?", &[json!(at)], true)
        .map_err(|e| e.to_string())?;
    rows.first()
        .map(|r| Moving { receiver: text_col(r, "receiver"), sender: text_col(r, "sender") })
        .ok_or_else(|| refused(format!("Nothing is waiting to move {at}. `transfers` lists what is.")))
}

pub fn movable(
    tx: &mut SqlTx<'_>,
    at: &str,
    now: &str,
    f: &TransferFacts,
    moved_to: Option<&str>,
) -> Result<(), String> {
    if let Some(begun) = moving_tx(tx, at).map_err(|e| e.to_string())? {
        return Err(refused(format!(
            "{at} is being moved to {}. {} finishes it by asking again.",
            whom(&begun.receiver),
            named(&begun.sender)
        )));
    }
    if let Some(moved_to) = moved_to {
        return Err(refused(format!("{at} was moved to {moved_to} already.")));
    }
    if !f.hooked {
        return Err(refused(format!(
            "{} doesn't say that what it made can be moved to someone else, so {at} stays {}. An app says so by hooking permissions.transferred.",
            f.app,
            whose(&f.owner)
        )));
    }
    if f.blobs.is_empty() {
        return Err(refused(format!("There's nothing at {at}.")));
    }
    if f.taken {
        return Err(refused(format!("{now} is something already. Whoever owns it renames or removes it first.")));
    }
    if f.encrypted {
        return Err(refused(format!(
            "{at} is encrypted, and its key is {}. A key reaches someone else only by their passkey and nothing hands one on yet, so it stays {}.",
            whose(&f.owner),
            whose(&f.owner)
        )));
    }
    Ok(())
}

/// Applies the tuple/moved/transfers updates of moving `at` to `now` (for `to`) in one transaction.
/// Idempotent when re-run after a crash before `moving` is cleared.
pub fn move_tuples_tx(tx: &mut SqlTx<'_>, at: &str, to: &str, now: &str) -> anyhow::Result<()> {
    let from = owner_of(at).unwrap_or_default();
    let rename = |col: &str| format!("? || substr({col}, length(?) + 1)");
    tx.exec(
        &format!("update or replace tuples set artifact = {} where {}", rename("artifact"), under("artifact")),
        &[json!(now), json!(at), json!(at), json!(at), json!(at)],
        false,
    )?;
    tx.exec(
        &format!("update or replace tuples set who = {} where relation = 'parent' and {}", rename("who"), under("who")),
        &[json!(now), json!(at), json!(at), json!(at), json!(at)],
        false,
    )?;
    tx.exec(
        &format!("delete from tuples where relation = 'owner' and who in (?, ?) and {}", under("artifact")),
        &[json!(from), json!(to), json!(now), json!(now), json!(now)],
        false,
    )?;
    tx.exec("delete from moved where old = ?", &[json!(now)], false)?;
    tx.exec("update moved set new = ? where new = ?", &[json!(now), json!(at)], false)?;
    tx.exec("insert or replace into moved (old, new) values (?, ?)", &[json!(at), json!(now)], false)?;
    tx.exec("delete from transfers where artifact = ?", &[json!(at)], false)?;
    Ok(())
}

/// Rewrites every tuple, moved and transfer row naming `old` to `to`.
pub fn rename_tx(tx: &mut SqlTx<'_>, old: &str, to: &str) -> anyhow::Result<()> {
    for (table, column) in [
        ("tuples", "artifact"),
        ("tuples", "who"),
        ("moved", "old"),
        ("moved", "new"),
        ("transfers", "artifact"),
        ("transfers", "receiver"),
        ("transfers", "sender"),
    ] {
        tx.exec(
            &format!(
                "update or replace {table} set {column} = ? || substr({column}, length(?) + 1) where {}",
                under(column)
            ),
            &[json!(to), json!(old), json!(old), json!(old), json!(old)],
            false,
        )?;
    }
    Ok(())
}

/// Runs `work` on the network's `permissions` Actor database in one transaction.
pub fn in_db<T>(
    actors: &ActorHost,
    mut work: impl FnMut(&mut SqlTx<'_>) -> anyhow::Result<T>,
) -> Result<T, String> {
    let id = ActorId::new("permissions", "network");
    actors.call(&id, &Codec::Plain, &SCHEMA, Seen::Any, &mut work).map(|(v, _)| v).map_err(|e| e.to_string())
}

// ---- Server integration ----

impl Server {
    /// Runs `work` on the `permissions` database on a blocking thread.
    async fn perm_db<T: Send + 'static>(
        &self,
        work: impl FnMut(&mut SqlTx<'_>) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let actors = self.actors.clone();
        let mut work = work;
        let out: Result<T, String> = tokio::task::spawn_blocking(move || {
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
                None => Err(res.err().unwrap_or_else(|| "permissions database error".into())),
            }
        })
        .await
        .map_err(|e| e.to_string())?;
        out
    }

    /// Ensures the network's first owner has their `('network', 'owner', who)` tuple (`network.rs::set_up`).
    pub(super) async fn permissions_ensure_owner(&self, who: &str) -> Result<(), String> {
        let first = self.network_owner().await?;
        if first.as_str() != Some(who) {
            return Err(format!("{who} isn't the network's first owner"));
        }
        let who_s = who.to_string();
        self.perm_db(move |tx| {
            tx.exec("insert or ignore into tuples (artifact, relation, who) values ('network', 'owner', ?)", &[json!(who_s)], false)
                .map_err(|e| e.to_string())?;
            Ok(())
        })
        .await?;
        self.forget_reach();
        Ok(())
    }

    /// Rewrites `old` → `to` across all permissions tables (`renames.rs::rename`).
    pub(super) async fn permissions_renamed(&self, old: &str, to: &str) -> Result<(), String> {
        let (old_s, to_s) = (old.to_string(), to.to_string());
        self.perm_db(move |tx| rename_tx(tx, &old_s, &to_s).map_err(|e| e.to_string())).await?;
        self.forget_reach();
        Ok(())
    }

    /// Groups `who` is a member of (`visible.rs::groups_of`).
    pub(super) async fn permissions_groups_of(&self, who: &str) -> Vec<String> {
        let who_s = who.to_string();
        self.perm_db(move |tx| {
            let mut groups: Vec<String> = followed(tx, GROUPS_SQL, &[&who_s])
                .map_err(|e| e.to_string())?
                .into_iter()
                .filter(|one| one.starts_with("groups/"))
                .collect();
            groups.sort();
            groups.dedup();
            Ok(groups)
        })
        .await
        .unwrap_or_default()
    }

    /// Direct in-core `reach` check (`reach.rs::reaches`), with zero hook round-trips.
    pub(super) async fn permissions_reach(&self, who: &str, relation: &str, artifact: &str) -> Result<(), String> {
        let (who_s, rel_s, art_s) = (who.to_string(), relation.to_string(), artifact.to_string());
        enum Check {
            Ok,
            Deny(String),
            CheckMoved(Vec<(String, String)>, bool),
        }
        let check = self
            .perm_db(move |tx| {
                if rel_s == "member" {
                    return if member(tx, &who_s, &art_s).map_err(|e| e.to_string())? {
                        Ok(Check::Ok)
                    } else {
                        Ok(Check::Deny(format!(
                            "{who_s} isn't a member of {art_s}. Whoever owns it adds them, with permissions_share."
                        )))
                    };
                }
                if rel_s == "deployer" {
                    return if may(tx, &who_s, "deployer", &art_s).map_err(|e| e.to_string())? {
                        Ok(Check::Ok)
                    } else {
                        Ok(Check::Deny(format!(
                            "{who_s} can't deploy apps for {art_s}. Whoever can deploys it for them, or its owner lets them, with permissions_share --relation deployer."
                        )))
                    };
                }
                let candidates = moved_candidates(tx, &art_s).map_err(|e| e.to_string())?;
                let allowed = may(tx, &who_s, &rel_s, &art_s).map_err(|e| e.to_string())?;
                if candidates.is_empty() {
                    return if allowed {
                        Ok(Check::Ok)
                    } else {
                        Ok(Check::Deny(format!(
                            "{who_s} isn't {} of {art_s}. Whoever owns it shares it, with permissions_share.",
                            article(&rel_s)
                        )))
                    };
                }
                Ok(Check::CheckMoved(candidates, allowed))
            })
            .await?;

        match check {
            Check::Ok => Ok(()),
            Check::Deny(reason) => Err(reason),
            Check::CheckMoved(candidates, allowed) => {
                let bucket = self.config.bucket.clone();
                let art = artifact.to_string();
                let moved_to = tokio::task::spawn_blocking(move || gone(&*bucket, &candidates, &art))
                    .await
                    .map_err(|e| e.to_string())??;
                if let Some(now) = moved_to {
                    return Err(format!("{artifact} was moved to {now}. Use that name."));
                }
                if allowed {
                    Ok(())
                } else {
                    Err(format!(
                        "{who} isn't {} of {artifact}. Whoever owns it shares it, with permissions_share.",
                        article(relation)
                    ))
                }
            }
        }
    }

    async fn edge_owners(&self, change: &str, at: &str, relation: &str, target: &str, who: &Principal) -> Result<(), String> {
        if at == "network" && relation == "owner" && self.config.address.is_some() && target.starts_with("users/") {
            self.set_owner(change, target, who).await?;
        }
        Ok(())
    }

    async fn sign_in_people(&self, who: &Principal) -> Result<Vec<String>, String> {
        let mut on_behalf = who.clone();
        if matches!(on_behalf.caller["kind"].as_str(), Some("person" | "housekeeping")) {
            on_behalf.caller["app"] = json!("permissions");
        }
        let everyone = self.apps_call("sign-in", "everyone", json!({}), &on_behalf).await?;
        Ok(everyone["people"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p["who"].as_str().map(String::from))
            .collect())
    }

    async fn exists_target(&self, to: &str, who: &Principal) -> Result<(), String> {
        let here = if to.starts_with("users/") {
            let people = self.sign_in_people(who).await.unwrap_or_default();
            if people.iter().any(|u| u == to) {
                true
            } else {
                let to_s = to.to_string();
                self.perm_db(move |tx| {
                    let rows = tx
                        .exec("select distinct who as name from tuples union select distinct artifact from tuples", &[], true)
                        .map_err(|e| e.to_string())?;
                    Ok(rows
                        .into_iter()
                        .filter_map(|r| owner_of(&text_col(&r, "name")))
                        .any(|o| is_user(&o) && o == to_s))
                })
                .await?
            }
        } else if to.starts_with("groups/") {
            let to_s = to.to_string();
            self.perm_db(move |tx| {
                let rows = tx
                    .exec("select 1 from tuples where artifact = ? limit 1", &[json!(to_s)], true)
                    .map_err(|e| e.to_string())?;
                Ok(!rows.is_empty())
            })
            .await?
        } else {
            to == "network"
        };
        if here { Ok(()) } else { Err(refused(format!("{to} isn't in this network."))) }
    }

    async fn transfer_facts(&self, at: &str, now: &str) -> Result<TransferFacts, String> {
        let caps = MADE.captures(at).ok_or_else(|| refused(format!("{at} isn't something an app made")))?;
        let (owner, app) = (caps[1].to_string(), caps[2].to_string());
        let seen = self.seen(Some(&owner)).await;
        let hooked = self.served(&app).is_some_and(|served| {
            seen.contains_key(&app)
                && served.described["triggers"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|t| t["kind"] == "hook" && t["hook"] == "permissions.transferred")
        });
        let bucket = self.config.bucket.clone();
        let (at_s, now_s, owner_s) = (at.to_string(), now.to_string(), owner.clone());
        let (blobs, taken, encrypted) = tokio::task::spawn_blocking(move || -> Result<_, String> {
            let blobs = bucket.list(&format!("{at_s}/")).map_err(|e| e.to_string())?;
            let taken = !bucket.list(&format!("{now_s}/")).map_err(|e| e.to_string())?.is_empty();
            let enc_marker = format!("{owner_s}/made/encryption/encrypted/{at_s}");
            let encrypted = bucket
                .list(&enc_marker)
                .map_err(|e| e.to_string())?
                .iter()
                .any(|p| p == &enc_marker)
                || blobs.iter().any(|p| p.starts_with(&format!("{at_s}/keys/")));
            Ok((blobs, taken, encrypted))
        })
        .await
        .map_err(|e| e.to_string())??;
        Ok(TransferFacts { owner, app, blobs, taken, encrypted, hooked })
    }

    async fn transfer_gone(&self, at: &str) -> Result<Option<String>, String> {
        let at_s = at.to_string();
        let candidates = self.perm_db(move |tx| moved_candidates(tx, &at_s).map_err(|e| e.to_string())).await?;
        if candidates.is_empty() {
            return Ok(None);
        }
        let bucket = self.config.bucket.clone();
        let art = at.to_string();
        tokio::task::spawn_blocking(move || gone(&*bucket, &candidates, &art))
            .await
            .map_err(|e| e.to_string())?
    }

    async fn notify_users(&self, users: &[String], at: &str, title: &str, body: &str, who: &Principal) {
        let app = MADE.captures(at).map(|c| c[2].to_string());
        for to in users {
            let mut asked = json!({ "title": title, "text": body, "to": to });
            if let Some(ref app) = app {
                asked["url"] = json!(format!("one://{app}"));
            }
            let mut on_behalf = who.clone();
            if matches!(on_behalf.caller["kind"].as_str(), Some("person" | "housekeeping")) {
                on_behalf.caller["app"] = json!("permissions");
            }
            let _ = self.apps_call("notifications", "send", asked, &on_behalf).await;
        }
    }

    async fn move_to(&self, at: &str, to: &str, now: &str) -> Result<(), String> {
        let bucket = self.config.bucket.clone();
        let (from_p, to_p) = (format!("{at}/"), format!("{now}/"));
        tokio::task::spawn_blocking(move || bindings::moved(&*bucket, &from_p, &to_p))
            .await
            .map_err(|e| e.to_string())??;
        let (at_s, to_s, now_s) = (at.to_string(), to.to_string(), now.to_string());
        self.perm_db(move |tx| move_tuples_tx(tx, &at_s, &to_s, &now_s).map_err(|e| e.to_string())).await?;
        self.forget_reach();
        let subject_who = Principal { subject: Some(to.to_string()), ..housekeeping() };
        self.hook("collect", "permissions.transferred", json!({ "artifact": at, "to": now }), &subject_who).await?;
        let at_s = at.to_string();
        self.perm_db(move |tx| {
            tx.exec("delete from moving where artifact = ?", &[json!(at_s)], false).map_err(|e| e.to_string())?;
            Ok(())
        })
        .await?;
        Ok(())
    }

    /// Dispatches a `permissions_*` core tool (`tool` without the `permissions_` prefix).
    pub(super) async fn permissions_tool(
        &self,
        tool: &str,
        args: &Value,
        who: &Principal,
    ) -> Result<Value, String> {
        let asker = asking(who);
        let text = |k: &str| args[k].as_str().unwrap_or_default().to_string();
        let (answer, changed): (Value, Option<&[&str]>) = match tool {
            "share" => {
                let (artifact, relation, target) = (text("artifact"), text("relation"), text("who"));
                let (a1, r1, ask1) = (artifact.clone(), relation.clone(), asker.clone());
                self.perm_db(move |tx| shares_tx(tx, &ask1, &a1, &r1)).await?;
                self.edge_owners("add", &artifact, &relation, &target, who).await?;
                let (a2, r2, t2, ask2) = (artifact.clone(), relation.clone(), target.clone(), asker.clone());
                self.perm_db(move |tx| {
                    shares_tx(tx, &ask2, &a2, &r2)?;
                    tx.exec(
                        "insert or ignore into tuples (artifact, relation, who) values (?, ?, ?)",
                        &[json!(a2), json!(r2), json!(t2)],
                        false,
                    )
                    .map_err(|e| e.to_string())?;
                    Ok(())
                })
                .await?;
                self.forget_reach();
                (json!({ "artifact": artifact, "relation": relation, "who": target }), Some(&CHANGES_SHARES))
            }
            "unshare" => {
                let (artifact, relation, target) = (text("artifact"), text("relation"), text("who"));
                let first = self.network_owner().await?.as_str().map(String::from);
                let (a1, r1, t1, ask1, f1) =
                    (artifact.clone(), relation.clone(), target.clone(), asker.clone(), first.clone());
                self.perm_db(move |tx| {
                    shares_tx(tx, &ask1, &a1, &r1)?;
                    keeps_an_owner(tx, f1.as_deref(), &a1, &r1, &t1)
                })
                .await?;
                self.edge_owners("remove", &artifact, &relation, &target, who).await?;
                let (a2, r2, t2, ask2, f2) = (artifact.clone(), relation.clone(), target.clone(), asker.clone(), first);
                self.perm_db(move |tx| {
                    shares_tx(tx, &ask2, &a2, &r2)?;
                    keeps_an_owner(tx, f2.as_deref(), &a2, &r2, &t2)?;
                    tx.exec(
                        "delete from tuples where artifact = ? and relation = ? and who = ?",
                        &[json!(a2), json!(r2), json!(t2)],
                        false,
                    )
                    .map_err(|e| e.to_string())?;
                    Ok(())
                })
                .await?;
                self.forget_reach();
                (json!({ "artifact": artifact, "relation": relation, "who": target }), Some(&CHANGES_SHARES))
            }
            "shared" => {
                let artifact = text("artifact");
                let answer = self
                    .perm_db(move |tx| {
                        reaches_tx(tx, &asker, "viewer", &artifact)?;
                        let rows = tx
                            .exec(
                                "select relation, who from tuples where artifact = ? order by relation, who",
                                &[json!(artifact)],
                                true,
                            )
                            .map_err(|e| e.to_string())?;
                        let tuples: Vec<Value> = rows
                            .into_iter()
                            .map(|r| json!({ "relation": text_col(&r, "relation"), "who": text_col(&r, "who") }))
                            .collect();
                        Ok(json!({ "tuples": tuples }))
                    })
                    .await?;
                (answer, None)
            }
            "check" => {
                let artifact = text("artifact");
                let target = args["who"].as_str().map(String::from).unwrap_or_else(|| asker.clone());
                let wanted = args["relation"].as_str().unwrap_or("viewer").to_string();
                let answer = self
                    .perm_db(move |tx| {
                        if target != asker {
                            reaches_tx(tx, &asker, "viewer", &artifact)?;
                        }
                        let allowed = may(tx, &target, &wanted, &artifact).map_err(|e| e.to_string())?;
                        Ok(json!({ "who": target, "relation": wanted, "artifact": artifact, "may": allowed }))
                    })
                    .await?;
                (answer, None)
            }
            "users" => {
                let (artifact, relation) = (text("artifact"), text("relation"));
                let answer = self
                    .perm_db(move |tx| {
                        let ok = member(tx, &asker, &artifact).map_err(|e| e.to_string())?
                            || may(tx, &asker, "viewer", &artifact).map_err(|e| e.to_string())?;
                        if !ok {
                            return Err(refused(format!(
                                "{asker} isn't in {artifact}, nor sees it, so doesn't see who has it."
                            )));
                        }
                        let users = users_with(tx, &artifact, &relation).map_err(|e| e.to_string())?;
                        Ok(json!({ "users": users }))
                    })
                    .await?;
                (answer, None)
            }
            "members" => {
                let of = text("of");
                let answer = self
                    .perm_db(move |tx| {
                        if of == "network" {
                            if !is_user(&asker) {
                                return Err(refused("Only a user lists the network's users."));
                            }
                            let rows = tx
                                .exec(
                                    "select distinct who as name from tuples union select distinct artifact from tuples",
                                    &[],
                                    true,
                                )
                                .map_err(|e| e.to_string())?;
                            let owners: BTreeSet<String> = rows
                                .into_iter()
                                .filter_map(|r| owner_of(&text_col(&r, "name")))
                                .filter(|o| is_user(o))
                                .collect();
                            return Ok(json!({ "members": owners.into_iter().collect::<Vec<_>>() }));
                        }
                        if !of.starts_with("groups/") {
                            return Err(refused(format!("{of} isn't a group or the network.")));
                        }
                        let ok = member(tx, &asker, &of).map_err(|e| e.to_string())?
                            || may(tx, &asker, "viewer", &of).map_err(|e| e.to_string())?;
                        if !ok {
                            return Err(refused(format!("{asker} isn't in {of}, so doesn't see who is.")));
                        }
                        let mut members: Vec<String> = followed(tx, MEMBERS_SQL, &[&of])
                            .map_err(|e| e.to_string())?
                            .into_iter()
                            .filter(|u| is_user(u))
                            .collect();
                        members.sort();
                        members.dedup();
                        Ok(json!({ "members": members }))
                    })
                    .await?;
                (answer, None)
            }
            "forget" => {
                let target = text("who");
                if !USER_NAME.is_match(&target) {
                    return Err(refused(format!("{target} isn't a user: users/<name>")));
                }
                if self.sign_in_people(who).await?.iter().any(|u| u == &target) {
                    return Err(refused(format!(
                        "{target} is in the network. Taking them out with sign-in_remove_person forgets them here too."
                    )));
                }
                let t = target.clone();
                let count = self
                    .perm_db(move |tx| {
                        let rows = tx
                            .exec("delete from tuples where who = ? returning artifact", &[json!(t)], false)
                            .map_err(|e| e.to_string())?;
                        Ok(rows.len())
                    })
                    .await?;
                self.forget_reach();
                (json!({ "who": target, "tuples": count }), Some(&CHANGES_SHARES))
            }
            "group" => {
                let called = text("name").trim().to_string();
                if called.is_empty() {
                    return Err(refused("A group needs a name."));
                }
                let mut random = [0u8; 5];
                getrandom::fill(&mut random).map_err(|e| e.to_string())?;
                let made = format!("groups/{}", group_slug(&called, &random));
                let (made_s, called_s) = (made.clone(), called.clone());
                self.perm_db(move |tx| {
                    let exists = tx
                        .exec("select 1 from tuples where artifact = ? limit 1", &[json!(made_s)], true)
                        .map_err(|e| e.to_string())?;
                    if !exists.is_empty() {
                        return Err(refused(format!("There's a group called {called_s} already.")));
                    }
                    for rel in ["owner", "member"] {
                        tx.exec(
                            "insert into tuples (artifact, relation, who) values (?, ?, ?)",
                            &[json!(made_s), json!(rel), json!(asker)],
                            false,
                        )
                        .map_err(|e| e.to_string())?;
                    }
                    tx.exec("insert into names (artifact, called) values (?, ?)", &[json!(made_s), json!(called_s)], false)
                        .map_err(|e| e.to_string())?;
                    Ok(())
                })
                .await?;
                self.forget_reach();
                (json!({ "group": made, "called": called }), Some(&CHANGES_SHARES))
            }
            "groups" => {
                let answer = self
                    .perm_db(move |tx| {
                        let mut mine: Vec<String> = followed(tx, GROUPS_SQL, &[&asker])
                            .map_err(|e| e.to_string())?
                            .into_iter()
                            .filter(|one| one != &asker && one.starts_with("groups/"))
                            .collect();
                        mine.sort();
                        mine.dedup();
                        let mut out = Vec::with_capacity(mine.len());
                        for at in mine {
                            let name_rows = tx
                                .exec("select called from names where artifact = ?", &[json!(at)], true)
                                .map_err(|e| e.to_string())?;
                            let called = name_rows
                                .first()
                                .and_then(|r| r.get("called").and_then(Value::as_str))
                                .map(String::from)
                                .unwrap_or_else(|| at.trim_start_matches("groups/").to_string());
                            let members: Vec<String> = tx
                                .exec(HAVING_SQL, &[json!(at), json!("member")], true)
                                .map_err(|e| e.to_string())?
                                .into_iter()
                                .map(|r| text_col(&r, "who"))
                                .collect();
                            let owners: Vec<String> = tx
                                .exec(HAVING_SQL, &[json!(at), json!("owner")], true)
                                .map_err(|e| e.to_string())?
                                .into_iter()
                                .map(|r| text_col(&r, "who"))
                                .collect();
                            out.push(json!({ "group": at, "called": called, "members": members, "owners": owners }));
                        }
                        Ok(json!({ "groups": out }))
                    })
                    .await?;
                (answer, None)
            }
            "transfer" => {
                let (artifact, to) = (text("artifact"), text("to"));
                let now = renamed_to(&artifact, &to)?;
                self.exists_target(&to, who).await?;
                let f = self.transfer_facts(&artifact, &now).await?;
                let moved_to = self.transfer_gone(&artifact).await?;
                let (art_s, to_s, now_s, by_s) = (artifact.clone(), to.clone(), now.clone(), asker.clone());
                let (waits, heard) = self
                    .perm_db(move |tx| {
                        let begun = moving_tx(tx, &art_s).map_err(|e| e.to_string())?;
                        let mut waits = false;
                        if !begun.as_ref().is_some_and(|b| b.receiver == to_s && b.sender == by_s) {
                            reaches_tx(tx, &by_s, "owner", &art_s)?;
                            movable(tx, &art_s, &now_s, &f, moved_to.as_deref())?;
                            waits = !mine(tx, &by_s, &to_s).map_err(|e| e.to_string())?;
                        }
                        if waits {
                            tx.exec(
                                "insert or replace into transfers (artifact, receiver, sender, at) values (?, ?, ?, ?)",
                                &[json!(art_s), json!(to_s), json!(by_s), json!(now_ms())],
                                false,
                            )
                            .map_err(|e| e.to_string())?;
                        } else {
                            tx.exec(
                                "insert or replace into moving (artifact, receiver, sender) values (?, ?, ?)",
                                &[json!(art_s), json!(to_s), json!(by_s)],
                                false,
                            )
                            .map_err(|e| e.to_string())?;
                        }
                        let recs: Vec<String> = receivers(tx, &to_s)
                            .map_err(|e| e.to_string())?
                            .into_iter()
                            .filter(|u| u != &by_s)
                            .collect();
                        Ok((waits, recs))
                    })
                    .await?;
                if waits {
                    self.notify_users(
                        &heard,
                        &artifact,
                        &format!("{} wants to move {} to {}", named(&asker), short(&artifact), whom(&to)),
                        &format!("Accept it, or decline it, in {}.", app_of(&artifact)),
                        who,
                    )
                    .await;
                    (json!({ "artifact": artifact, "to": to, "now": now, "state": "waiting" }), Some(&CHANGES_TRANSFERS))
                } else {
                    self.move_to(&artifact, &to, &now).await?;
                    let belongs = if to.starts_with("users/") { "yours".to_string() } else { whose(&to) };
                    self.notify_users(
                        &heard,
                        &artifact,
                        &format!("{} is {belongs} now", short(&artifact)),
                        &format!("{} moved it to {}. It's at {now}.", named(&asker), whom(&to)),
                        who,
                    )
                    .await;
                    (json!({ "artifact": artifact, "to": to, "now": now, "state": "moved" }), Some(&CHANGES_TRANSFERS))
                }
            }
            "transfers" => {
                let answer = self
                    .perm_db(move |tx| {
                        let waiting = tx
                            .exec("select artifact, receiver, sender from transfers order by at", &[], true)
                            .map_err(|e| e.to_string())?;
                        let mut out = Vec::new();
                        for row in waiting {
                            let (art, rec, snd) = (text_col(&row, "artifact"), text_col(&row, "receiver"), text_col(&row, "sender"));
                            if snd == asker || mine(tx, &asker, &rec).map_err(|e| e.to_string())? {
                                let now = renamed_to(&art, &rec)?;
                                out.push(json!({ "artifact": art, "to": rec, "now": now, "state": "waiting", "by": snd }));
                            }
                        }
                        Ok(json!({ "transfers": out }))
                    })
                    .await?;
                (answer, None)
            }
            "accept" => {
                let artifact = text("artifact");
                let (art1, by1) = (artifact.clone(), asker.clone());
                let (begun_before, wanted) = self
                    .perm_db(move |tx| {
                        let begun = moving_tx(tx, &art1).map_err(|e| e.to_string())?;
                        let wanted = match &begun {
                            Some(b) => b.clone(),
                            None => waiting_for_tx(tx, &art1)?,
                        };
                        if !mine(tx, &by1, &wanted.receiver).map_err(|e| e.to_string())? {
                            return Err(refused(format!(
                                "Only {}, or whoever owns it, accepts {art1}.",
                                whom(&wanted.receiver)
                            )));
                        }
                        if begun.is_none() && !may(tx, &wanted.sender, "owner", &art1).map_err(|e| e.to_string())? {
                            return Err(refused(format!(
                                "{} doesn't own {art1} any more, so it isn't theirs to move.",
                                wanted.sender
                            )));
                        }
                        Ok((begun.is_some(), wanted))
                    })
                    .await?;
                let now = renamed_to(&artifact, &wanted.receiver)?;
                if !begun_before {
                    let f = self.transfer_facts(&artifact, &now).await?;
                    let moved_to = self.transfer_gone(&artifact).await?;
                    let (art2, by2, now2, wanted2) = (artifact.clone(), asker.clone(), now.clone(), wanted.clone());
                    self.perm_db(move |tx| {
                        let still = waiting_for_tx(tx, &art2)?;
                        if still != wanted2 {
                            return Err(refused(format!(
                                "Nothing is waiting to move {art2}. `transfers` lists what is."
                            )));
                        }
                        if !mine(tx, &by2, &still.receiver).map_err(|e| e.to_string())? {
                            return Err(refused(format!(
                                "Only {}, or whoever owns it, accepts {art2}.",
                                whom(&still.receiver)
                            )));
                        }
                        if !may(tx, &still.sender, "owner", &art2).map_err(|e| e.to_string())? {
                            return Err(refused(format!(
                                "{} doesn't own {art2} any more, so it isn't theirs to move.",
                                still.sender
                            )));
                        }
                        movable(tx, &art2, &now2, &f, moved_to.as_deref())?;
                        tx.exec(
                            "insert into moving (artifact, receiver, sender) values (?, ?, ?)",
                            &[json!(art2), json!(still.receiver), json!(still.sender)],
                            false,
                        )
                        .map_err(|e| e.to_string())?;
                        Ok(())
                    })
                    .await?;
                }
                self.move_to(&artifact, &wanted.receiver, &now).await?;
                let notify_to: Vec<String> = [wanted.sender.clone()].into_iter().filter(|u| u != &asker).collect();
                self.notify_users(
                    &notify_to,
                    &artifact,
                    &format!("{} was moved to {}", short(&artifact), whom(&wanted.receiver)),
                    &format!("{} accepted it. It's at {now}.", named(&asker)),
                    who,
                )
                .await;
                (
                    json!({ "artifact": artifact, "to": wanted.receiver, "now": now, "state": "moved" }),
                    Some(&CHANGES_TRANSFERS),
                )
            }
            "decline" => {
                let artifact = text("artifact");
                let (art1, by1) = (artifact.clone(), asker.clone());
                let wanted = self
                    .perm_db(move |tx| {
                        let w = waiting_for_tx(tx, &art1)?;
                        if by1 != w.sender && !mine(tx, &by1, &w.receiver).map_err(|e| e.to_string())? {
                            return Err(refused(format!(
                                "Only {}, who asked for it, or {}, or whoever owns it, declines {art1}.",
                                named(&w.sender),
                                whom(&w.receiver)
                            )));
                        }
                        tx.exec("delete from transfers where artifact = ?", &[json!(art1)], false)
                            .map_err(|e| e.to_string())?;
                        Ok(w)
                    })
                    .await?;
                let notify_to: Vec<String> = [wanted.sender.clone()].into_iter().filter(|u| u != &asker).collect();
                self.notify_users(
                    &notify_to,
                    &artifact,
                    &format!("{} wasn't moved to {}", short(&artifact), whom(&wanted.receiver)),
                    &format!("{} declined it.", named(&asker)),
                    who,
                )
                .await;
                (json!({ "artifact": artifact }), Some(&["transfers"]))
            }
            "link" => {
                let artifact = text("artifact");
                let wanted = args["relation"].as_str().unwrap_or("viewer").to_string();
                let Some(owner) = owner_of(&artifact) else {
                    return Err(refused(format!("{artifact} has no owner, so no link leads to it.")));
                };
                let mut random = [0u8; 24];
                getrandom::fill(&mut random).map_err(|e| e.to_string())?;
                let made = format!("{owner}/{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random));
                let holding = link_holder(&made);
                let (art_s, rel_s, hold_s) = (artifact.clone(), wanted.clone(), holding.clone());
                self.perm_db(move |tx| {
                    shares_tx(tx, &asker, &art_s, &rel_s)?;
                    tx.exec(
                        "insert into tuples (artifact, relation, who) values (?, ?, ?)",
                        &[json!(art_s), json!(rel_s), json!(hold_s)],
                        false,
                    )
                    .map_err(|e| e.to_string())?;
                    Ok(())
                })
                .await?;
                self.forget_reach();
                (
                    json!({ "link": made, "who": holding, "relation": wanted, "artifact": artifact }),
                    Some(&["shared", "check"]),
                )
            }
            _ => return Err(refused(format!("There's no tool permissions_{tool}."))),
        };
        let _ = changed;
        Ok(answer)
    }
}
