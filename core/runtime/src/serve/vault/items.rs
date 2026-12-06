//! Vault items: fields (secret ones sealed at the edge, never read back), sites (`hosts`), access lists, kinds,
//! status, soft-delete artifacts (`<owner>/made/vault/<id>`), and away-use grant asks.
use super::{refused, status_err};
use crate::database::bucket::BucketStore;
use crate::database::storage::SqlTx;
use crate::serve::{Principal, Server};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::time::{SystemTime, UNIX_EPOCH};

pub const OWN: [&str; 2] = ["agents", "commands"];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Field {
    pub name: String,
    pub secret: bool,
    pub value: Option<String>,
    pub sealed: Option<String>,
    pub length: Option<i64>,
    pub sha256: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Contents {
    pub key: String,
    pub size: i64,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ItemTypeRef {
    pub app: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Renewing {
    pub id: String,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuth {
    pub name: String,
    pub token: String,
    pub client: String,
    pub expires: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub renewing: Option<Renewing>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatusAction {
    pub label: String,
    pub tool: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inputs: Option<Map<String, Value>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Status {
    pub state: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<StatusAction>,
    pub by: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Added {
    pub by: Option<String>,
    pub from: String,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Item {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub r#type: Option<ItemTypeRef>,
    pub app: Option<String>,
    pub hosts: Vec<String>,
    pub access: Vec<String>,
    pub oauth: Option<OAuth>,
    pub status: Option<Status>,
    pub added: Option<Added>,
    pub asked_away: Option<String>,
    pub changed: i64,
    pub fields: Vec<Field>,
    pub contents: BTreeMap<String, Contents>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ItemType {
    pub id: String,
    pub app: String,
    pub title: Option<String>,
    pub icon: Option<String>,
    pub trusted: bool,
    pub name: String,
    pub prefix: String,
    pub section: String,
    pub component: Option<String>,
    pub create: Option<Value>,
}

#[derive(Clone, Debug)]
pub struct Made {
    pub kind: String,
    pub r#type: Option<ItemTypeRef>,
    pub app: Option<String>,
    pub hosts: Vec<String>,
    pub access: Vec<String>,
}

/// What `write` updates on an item in one transaction.
#[derive(Default)]
pub struct Changes {
    pub fields: Vec<Field>,
    pub hosts: Option<Vec<String>>,
    pub set: Vec<(&'static str, Value)>,
}

/// A field value given to `sealed_fields`: plaintext string or edge-sealed `{ typed }`.
pub enum Given {
    Plain(String),
    Typed(String),
}

pub fn now_secs() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

pub fn random_id(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).expect("OS randomness");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&buf)
}

pub fn sha256_short(value: &str) -> String {
    let hash = Sha256::digest(value.as_bytes());
    hex::encode(&hash[..4])
}

pub fn sha256_hex(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Whose Vault a call is for. Someone's is theirs alone: nobody asks for another user's, the network's owner included.
pub fn whose(who: &Principal) -> Result<String, String> {
    let Some(subject) = who.subject.as_deref() else {
        return Err(refused("A Vault is someone's: this call is nobody's."));
    };
    if subject.starts_with("users/")
        && who.caller["kind"] == "person"
        && who.caller["user"].as_str() != Some(subject)
    {
        return Err(refused(format!("{subject}'s Vault is theirs alone.")));
    }
    Ok(subject.to_string())
}

pub fn artifact_of(subject: &str, id: &str) -> String {
    format!("{subject}/made/vault/{id}")
}

/// The app that makes the call (`caller.app`), or `None` for its person themselves.
pub fn app_of(who: &Principal) -> Option<&str> {
    if who.caller["kind"] == "link" {
        return None;
    }
    who.caller["app"].as_str().filter(|a| *a != "vault")
}

/// Whether its person's device asked for this call, so a use of a secret in it isn't one while they're away.
pub fn asked(who: &Principal) -> bool {
    who.caller["kind"] == "person" && who.caller["device"].as_str().is_some_and(|d| !d.is_empty())
}

pub fn field_name(name: &str) -> Result<String, String> {
    if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return Err(refused("A field's name is letters, digits and _."));
    }
    Ok(name.to_string())
}

/// A site is a host's name, with its port if it has one: never a path, so a secret goes to all of it or none.
pub fn sites_of(hosts: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::with_capacity(hosts.len());
    for site in hosts {
        let rest = match site.find("://") {
            Some(i)
                if i > 0
                    && site.as_bytes()[0].is_ascii_lowercase()
                    && site.as_bytes()[..i]
                        .iter()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'+' | b'.' | b'-')) =>
            {
                &site[i + 3..]
            }
            _ => site.as_str(),
        };
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let hostport = &rest[..end];
        let valid = match hostport.split_once(':') {
            Some((h, p)) => {
                !h.is_empty()
                    && h.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-'))
                    && !p.is_empty()
                    && p.bytes().all(|b| b.is_ascii_digit())
            }
            None => {
                !hostport.is_empty()
                    && hostport
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-'))
            }
        };
        if !valid {
            return Err(refused("A site is a host's name, like api.example.com."));
        }
        out.push(hostport.to_string());
    }
    Ok(out)
}

/// A URL's site: its host, with its port if that isn't https's own. What's sent travels encrypted.
pub fn site_of(raw: &str) -> Result<String, String> {
    let parsed = url::Url::parse(raw).map_err(|_| refused("That isn't a web address."))?;
    if parsed.scheme() != "https" {
        return Err(refused("A request goes to an https address."));
    }
    let host = parsed.host_str().ok_or_else(|| refused("That isn't a web address."))?;
    Ok(match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    })
}

/// The sites an item's secrets are sealed for: its own, and its sign-in's token address.
pub fn sites(item: &Item) -> Result<Vec<String>, String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for h in &item.hosts {
        if seen.insert(h.clone()) {
            out.push(h.clone());
        }
    }
    if let Some(ref oauth) = item.oauth {
        let s = site_of(&oauth.token)?;
        if seen.insert(s.clone()) {
            out.push(s);
        }
    }
    Ok(out)
}

pub fn dedup_strings(iter: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for s in iter {
        if seen.insert(s.clone()) {
            out.push(s);
        }
    }
    out
}

fn parse_json<T: serde::de::DeserializeOwned>(val: Option<&Value>) -> Option<T> {
    val.and_then(Value::as_str).and_then(|s| serde_json::from_str(s).ok())
}

fn read_row(tx: &mut SqlTx<'_>, row: &Map<String, Value>) -> Result<Item, String> {
    let id = row["id"].as_str().unwrap_or_default().to_string();
    let frows = tx
        .exec("select * from fields where item = ?1 order by position", &[json!(id)], true)
        .map_err(|e| e.to_string())?;
    let crows = tx
        .exec("select * from contents where item = ?1", &[json!(id)], true)
        .map_err(|e| e.to_string())?;
    let fields = frows
        .into_iter()
        .map(|f| Field {
            name: f["name"].as_str().unwrap_or_default().to_string(),
            secret: f["secret"].as_i64() == Some(1),
            value: f["value"].as_str().map(String::from),
            sealed: f["sealed"].as_str().map(String::from),
            length: f["length"].as_i64(),
            sha256: f["sha256"].as_str().map(String::from),
        })
        .collect();
    let mut contents = BTreeMap::new();
    for c in crows {
        let name = c["name"].as_str().unwrap_or_default().to_string();
        contents.insert(
            name,
            Contents {
                key: c["key"].as_str().unwrap_or_default().to_string(),
                size: c["size"].as_i64().unwrap_or(0),
                at: c["at"].as_i64().unwrap_or(0),
            },
        );
    }
    Ok(Item {
        id,
        name: row["name"].as_str().unwrap_or_default().to_string(),
        kind: row["kind"].as_str().unwrap_or_default().to_string(),
        r#type: parse_json(row.get("type")),
        app: row["app"].as_str().map(String::from),
        hosts: parse_json(row.get("hosts")).unwrap_or_default(),
        access: parse_json(row.get("access")).unwrap_or_default(),
        oauth: parse_json(row.get("oauth")),
        status: parse_json(row.get("status")),
        added: parse_json(row.get("added")),
        asked_away: row["asked_away"].as_str().map(String::from),
        changed: row["changed"].as_i64().unwrap_or(0),
        fields,
        contents,
    })
}

pub fn find(tx: &mut SqlTx<'_>, name: &str) -> Result<Option<Item>, String> {
    let rows = tx
        .exec("select * from items where name = ?1 collate nocase and deleted is null", &[json!(name)], true)
        .map_err(|e| e.to_string())?;
    match rows.first() {
        Some(row) => Ok(Some(read_row(tx, row)?)),
        None => Ok(None),
    }
}

pub fn found(tx: &mut SqlTx<'_>, name: &str) -> Result<Item, String> {
    find(tx, name)?.ok_or_else(|| refused(format!("There's no item named {name} in the Vault.")))
}

pub fn by_id(tx: &mut SqlTx<'_>, id: &str) -> Result<Option<Item>, String> {
    let rows = tx
        .exec("select * from items where id = ?1 and deleted is null", &[json!(id)], true)
        .map_err(|e| e.to_string())?;
    match rows.first() {
        Some(row) => Ok(Some(read_row(tx, row)?)),
        None => Ok(None),
    }
}

pub fn everything(tx: &mut SqlTx<'_>) -> Result<Vec<Item>, String> {
    let rows = tx
        .exec("select * from items where deleted is null order by name collate nocase", &[], true)
        .map_err(|e| e.to_string())?;
    rows.iter().map(|r| read_row(tx, r)).collect()
}

pub fn taken(tx: &mut SqlTx<'_>, name: &str, id: Option<&str>) -> Result<bool, String> {
    let rows = tx
        .exec(
            "select id from items where name = ?1 collate nocase and deleted is null and id != ?2",
            &[json!(name), json!(id.unwrap_or(""))],
            true,
        )
        .map_err(|e| e.to_string())?;
    Ok(!rows.is_empty())
}

pub fn picked(
    tx: &mut SqlTx<'_>,
    name: &str,
    account: Option<&str>,
    app: Option<&str>,
) -> Result<(Item, Option<String>), String> {
    if let Some(named) = find(tx, name)? {
        return Ok((named, None));
    }
    if app.is_none() {
        return Err(refused(format!("There's no item named {name} in the Vault.")));
    }
    let kept: Vec<Item> = everything(tx)?
        .into_iter()
        .filter(|i| i.app.as_deref() == Some(name) && i.oauth.is_some())
        .collect();
    let accounts: Vec<(Item, String)> = kept
        .into_iter()
        .map(|i| {
            let service_name = i
                .oauth
                .as_ref()
                .map(|o| o.name.as_str())
                .or_else(|| i.r#type.as_ref().map(|t| t.name.as_str()))
                .unwrap_or("");
            let prefix = format!("{service_name} ");
            let acct = i.name.strip_prefix(&prefix).unwrap_or(&i.name).to_string();
            (i, acct)
        })
        .collect();
    if accounts.is_empty() {
        return Err(status_err(
            "failed_precondition",
            "NOT_SIGNED_IN",
            format!("Sign in to an account first: {name}_sign_in gives the link."),
        ));
    }
    let Some(account) = account.filter(|a| !a.is_empty()) else {
        let (item, acct) = accounts.into_iter().next().unwrap();
        return Ok((item, Some(acct)));
    };
    let wanted = account.to_lowercase();
    if let Some((item, acct)) = accounts.iter().find(|(_, a)| a.to_lowercase() == wanted) {
        return Ok((item.clone(), Some(acct.clone())));
    }
    let containing: Vec<&(Item, String)> = accounts.iter().filter(|(_, a)| a.to_lowercase().contains(&wanted)).collect();
    if containing.len() == 1 {
        return Ok((containing[0].0.clone(), Some(containing[0].1.clone())));
    }
    let list: Vec<&str> = accounts.iter().map(|(_, a)| a.as_str()).collect();
    Err(refused(format!("No one account matches \"{account}\". They are: {}.", list.join(", "))))
}

pub enum Caller<'a> {
    Agents,
    Commands,
    App(&'a str),
}

pub fn may<'a>(item: &'a Item, by: Caller<'_>) -> Result<&'a Item, String> {
    match by {
        Caller::Agents => {
            if !item.access.iter().any(|a| a == "agents") {
                return Err(refused(format!(
                    "{} isn't one agents may use. Ask its person, with vault_request.",
                    item.name
                )));
            }
        }
        Caller::Commands => {
            if !item.access.iter().any(|a| a == "commands") {
                return Err(refused(format!(
                    "{} isn't one agents may hand to a command. Its person switches on Commands for it, in the Vault on their device.",
                    item.name
                )));
            }
        }
        Caller::App(app) => {
            if !item.access.iter().any(|a| a == app) {
                return Err(refused(format!(
                    "{} isn't switched on for {app}. Its person switches it on, in the Vault.",
                    item.name
                )));
            }
        }
    }
    Ok(item)
}

pub fn password_made(hosts: &[String]) -> Result<Made, String> {
    Ok(Made { kind: "password".into(), r#type: None, app: None, hosts: sites_of(hosts)?, access: vec![] })
}

pub fn type_of<'a>(types: &'a [ItemType], app: &str, name: &str) -> Option<&'a ItemType> {
    types.iter().find(|t| t.app == app && name.starts_with(&t.prefix))
}

pub fn kept_by(types: &[ItemType], app: &str, name: &str, hosts: &[String]) -> Result<Made, String> {
    let found_type = type_of(types, app, name);
    Ok(Made {
        kind: if found_type.is_some() { "app_item".into() } else { "account".into() },
        r#type: found_type.map(|t| ItemTypeRef { app: app.into(), name: t.name.clone() }),
        app: Some(app.into()),
        hosts: sites_of(hosts)?,
        access: vec![app.into()],
    })
}

pub fn field<'a>(item: &'a Item, name: &str) -> Option<&'a Field> {
    item.fields.iter().find(|f| f.name == name)
}

pub fn write_item(
    tx: &mut SqlTx<'_>,
    id: &str,
    name: &str,
    made: Option<&Made>,
    changes: Changes,
) -> Result<Item, String> {
    if by_id(tx, id)?.is_none() {
        let Some(made) = made else {
            return Err(refused(format!("There's no item named {name} in the Vault.")));
        };
        if name.trim().is_empty() {
            return Err(refused("An item has a name."));
        }
        if taken(tx, name, None)? {
            return Err(refused(format!("There's an item named {name} already.")));
        }
        let type_json = made.r#type.as_ref().map(|t| serde_json::to_string(t).unwrap());
        tx.exec(
            "insert into items (id, name, kind, type, app, hosts, access, changed) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            &[
                json!(id),
                json!(name),
                json!(made.kind),
                json!(type_json),
                json!(made.app),
                json!(serde_json::to_string(&made.hosts).unwrap()),
                json!(serde_json::to_string(&made.access).unwrap()),
                json!(now_secs()),
            ],
            false,
        )
        .map_err(|e| e.to_string())?;
    }
    if let Some(new_hosts) = changes.hosts {
        let had = by_id(tx, id)?.map(|i| i.hosts).unwrap_or_default();
        let merged = dedup_strings(had.into_iter().chain(new_hosts));
        tx.exec(
            "update items set hosts = ?1 where id = ?2",
            &[json!(serde_json::to_string(&merged).unwrap()), json!(id)],
            false,
        )
        .map_err(|e| e.to_string())?;
    }
    for (column, val) in changes.set {
        let param = match val {
            Value::Null => Value::Null,
            Value::String(s) => Value::String(s),
            other => Value::String(other.to_string()),
        };
        tx.exec(&format!("update items set {column} = ?1 where id = ?2"), &[param, json!(id)], false)
            .map_err(|e| e.to_string())?;
    }
    for f in changes.fields {
        let at = tx
            .exec("select coalesce(max(position), -1) + 1 as n from fields where item = ?1", &[json!(id)], true)
            .map_err(|e| e.to_string())?
            .first()
            .and_then(|r| r["n"].as_i64())
            .unwrap_or(0);
        tx.exec(
            "insert into fields (item, name, secret, value, sealed, length, sha256, position) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
             on conflict (item, name) do update set secret = excluded.secret, value = excluded.value, sealed = excluded.sealed, length = excluded.length, sha256 = excluded.sha256",
            &[
                json!(id),
                json!(f.name),
                json!(if f.secret { 1 } else { 0 }),
                json!(f.value),
                json!(f.sealed),
                json!(f.length),
                json!(f.sha256),
                json!(at),
            ],
            false,
        )
        .map_err(|e| e.to_string())?;
    }
    tx.exec("update items set changed = ?1 where id = ?2", &[json!(now_secs()), json!(id)], false)
        .map_err(|e| e.to_string())?;
    by_id(tx, id)?.ok_or_else(|| refused(format!("There's no item named {name} in the Vault.")))
}

pub fn still_sealed(
    tx: &mut SqlTx<'_>,
    before: Option<&Item>,
    hosts: Option<&[String]>,
    resealed: &[Field],
) -> Result<Option<Item>, String> {
    let Some(before) = before else { return Ok(None) };
    let now_item = by_id(tx, &before.id)?
        .ok_or_else(|| refused(format!("{} was removed from the Vault while this was being saved.", before.name)))?;
    let added = hosts.is_some_and(|h| now_item.hosts.iter().any(|x| !h.contains(x)));
    let changed_field = resealed.iter().any(|f| {
        field(&now_item, &f.name).and_then(|x| x.sealed.as_deref())
            != field(before, &f.name).and_then(|x| x.sealed.as_deref())
    });
    if added || changed_field {
        return Err(refused(format!(
            "{} was changed in the Vault while this was being saved: try again.",
            before.name
        )));
    }
    Ok(Some(now_item))
}

pub fn holds(item: &Item, made: &Field, hosts: &[String]) -> Result<bool, String> {
    let Some(kept) = field(item, &made.name) else { return Ok(false) };
    if kept.secret != made.secret || sites_of(hosts)?.iter().any(|h| !item.hosts.contains(h)) {
        return Ok(false);
    }
    Ok(if kept.secret {
        kept.sha256 == made.sha256 && kept.length == made.length
    } else {
        kept.value == made.value
    })
}

pub fn status_set(
    tx: &mut SqlTx<'_>,
    item: &Item,
    app: &str,
    state: &str,
    message: Option<&str>,
    action: Option<&Value>,
) -> Result<(), String> {
    if item.app.as_deref() != Some(app) {
        return Err(refused(format!("Only the app that keeps {} says how it is, and {app} doesn't.", item.name)));
    }
    let said: Option<Status> = match state {
        "ready" => None,
        "busy" => {
            let Some(msg) = message else {
                return Err(refused("An item is ready, busy with a message, or needs_action with why and an action."));
            };
            Some(Status { state: "busy".into(), message: msg.into(), action: None, by: Some(app.into()) })
        }
        "needs_action" => {
            let (Some(msg), Some(act)) = (message, action.and_then(Value::as_object)) else {
                return Err(refused("An item is ready, busy with a message, or needs_action with why and an action."));
            };
            let (Some(label), Some(tool)) = (act.get("label").and_then(Value::as_str), act.get("tool").and_then(Value::as_str)) else {
                return Err(refused("An action has a label and a tool of the app's, with its inputs."));
            };
            let inputs = act.get("inputs").and_then(Value::as_object).cloned();
            Some(Status {
                state: "needs_action".into(),
                message: msg.into(),
                action: Some(StatusAction { label: label.into(), tool: tool.into(), inputs }),
                by: Some(app.into()),
            })
        }
        _ => return Err(refused("An item is ready, busy with a message, or needs_action with why and an action.")),
    };
    if item.status != said {
        let val = match said {
            Some(s) => serde_json::to_value(s).unwrap(),
            None => Value::Null,
        };
        write_item(tx, &item.id, &item.name, None, Changes { set: vec![("status", val)], ..Default::default() })?;
    }
    Ok(())
}

pub fn accounts_section(subject: &str, item: &str) -> String {
    format!("accounts#item={}&owner={}", encode_uri_component(item), encode_uri_component(subject))
}

pub fn listed_item(subject: &str, item: &Item, kinds: &[ItemType]) -> Value {
    let type_id = item
        .r#type
        .as_ref()
        .and_then(|t| kinds.iter().find(|k| k.app == t.app && k.name == t.name))
        .map(|k| k.id.clone());
    let mut apps: Vec<String> = dedup_strings(
        item.access.iter().filter(|w| !OWN.contains(&w.as_str())).cloned(),
    );
    apps.sort();
    let mut access: Vec<String> = OWN.iter().filter(|o| item.access.iter().any(|a| a == *o)).map(|s| s.to_string()).collect();
    access.extend(apps);
    let fields: Vec<Value> = item
        .fields
        .iter()
        .map(|f| {
            if f.secret {
                json!({ "name": f.name, "secret": true })
            } else {
                json!({ "name": f.name, "secret": false, "value": f.value })
            }
        })
        .collect();
    json!({
        "name": item.name,
        "artifact": artifact_of(subject, &item.id),
        "kind": item.kind,
        "type": type_id,
        "status": item.status,
        "fields": fields,
        "hosts": item.hosts,
        "access": access,
        "sign_in": item.oauth.is_some(),
        "added": item.added,
        "changed": item.changed,
    })
}

/// Pure decision helper for `away` status updates, also verified by Stateright in `core/runtime/checks/vault.rs`.
pub fn ask_away_update(item: &Item, subject: &str, notify_token: impl FnOnce() -> String) -> Option<(Status, Option<String>)> {
    if item.status.as_ref().is_some_and(|s| s.state == "needs_action") {
        return None;
    }
    let mut inputs = Map::new();
    inputs.insert("tool".into(), json!("vault_use"));
    inputs.insert("arguments".into(), json!({ "item": artifact_of(subject, &item.id) }));
    inputs.insert("name".into(), json!(format!("{} used while you're away", item.name)));
    let status = Status {
        state: "needs_action".into(),
        message: "Your apps use it while you're away".into(),
        action: Some(StatusAction { label: "Allow".into(), tool: "grant".into(), inputs: Some(inputs) }),
        by: Some("sign-in".into()),
    };
    let first = item.asked_away.is_none().then(notify_token);
    Some((status, first))
}

impl Server {
    /// Makes sure an item's artifact has a blob, `item`, encrypted with the Vault's keys, so Soft Delete finds what
    /// to move aside by what's at its name.
    pub(super) async fn vault_made_artifact(&self, subject: &str, id: &str, who: &Principal) -> Result<(), String> {
        let base = artifact_of(subject, id);
        let key = format!("{base}/item");
        let bucket = self.config.bucket.clone();
        let key_c = key.clone();
        let exists = tokio::task::spawn_blocking(move || bucket.read(&key_c).map(|r| r.is_some()))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        if exists {
            return Ok(());
        }
        let (codec, _) = self.open_encrypted(&format!("{subject}/made/vault/items"), who).await?;
        let sealed = codec.seal(&key, b"{}").map_err(|e| e.to_string())?;
        let bucket = self.config.bucket.clone();
        tokio::task::spawn_blocking(move || bucket.write(&key, &sealed))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())
    }

    pub(super) async fn vault_calling(&self, who: &Principal) -> Result<(bool, bool), String> {
        if app_of(who).is_some() || who.caller["kind"] != "person" || who.caller["agent"] == true {
            return Ok((false, false));
        }
        let mut call_who = who.clone();
        call_who.caller["app"] = json!("vault");
        let ans = self.apps_call("sign-in", "calling_device", json!({}), &call_who).await?;
        Ok((ans["screen"] == true, ans["cli"] == true))
    }

    pub(super) async fn vault_screen(&self, who: &Principal) -> Result<bool, String> {
        Ok(self.vault_calling(who).await?.0)
    }

    pub(super) async fn vault_cli(&self, who: &Principal) -> Result<bool, String> {
        Ok(self.vault_calling(who).await?.1)
    }

    pub(super) async fn vault_person(&self, who: &Principal, what: &str) -> Result<(), String> {
        if !self.vault_screen(who).await? {
            return Err(refused(format!(
                "{what} is its person's to do, in Vault on their device, where an agent's vault_request asks them."
            )));
        }
        Ok(())
    }

    /// Tells a user's own Vault's person via `notifications_send`, opening `target_app` (default `"settings"`) at
    /// `section`. Sets `caller.app = target_app` so `notifications_send` accepts the target screen app cleanly.
    pub(super) async fn vault_notify(
        &self,
        subject: &str,
        who: &Principal,
        title: &str,
        text: &str,
        section: Option<&str>,
        target_app: &str,
    ) -> Result<(), String> {
        if !subject.starts_with("users/") {
            return Ok(());
        }
        let short_title: String = title.chars().take(120).collect();
        let mut args = json!({ "title": short_title, "text": text, "app": target_app });
        if let Some(section) = section {
            args["section"] = json!(section);
        }
        let mut call_who = who.clone();
        call_who.subject = Some(subject.to_string());
        if matches!(call_who.caller["kind"].as_str(), Some("person" | "housekeeping")) {
            call_who.caller["app"] = json!(target_app);
        }
        let _ = self.apps_call("notifications", "send", args, &call_who).await?;
        Ok(())
    }

    /// The item types of the apps whoever this runs for has (`vault.types`).
    pub(super) async fn vault_types(&self, who: &Principal) -> Result<Vec<ItemType>, String> {
        let (parts, seen) = tokio::join!(
            self.hook("collect", "vault.types", json!({}), who),
            self.seen(who.subject.as_deref()),
        );
        let parts = parts?;
        let apps_guard = self.apps.read().unwrap();
        let mut names: Vec<&String> = parts.as_object().into_iter().flatten().map(|(k, _)| k).collect();
        names.sort();
        let mut out = Vec::new();
        for name in names {
            if !seen.contains_key(name.as_str()) {
                continue;
            }
            let Some(app) = apps_guard.get(name.as_str()) else { continue };
            let m = &app.described["app"];
            let title = m["title"].as_str().map(String::from);
            let icon = self.file(app, m["icon"].as_str()).as_str().map(String::from);
            let trusted = app.untrusted.is_none();
            let part = &parts[name];
            let entries: Vec<&Value> = match part {
                Value::Array(a) => a.iter().collect(),
                other => vec![other],
            };
            for entry in entries {
                let Some(obj) = entry.as_object() else { continue };
                let (Some(tname), Some(prefix), Some(section)) = (
                    obj.get("name").and_then(Value::as_str),
                    obj.get("prefix").and_then(Value::as_str).filter(|s| !s.is_empty()),
                    obj.get("section").and_then(Value::as_str),
                ) else {
                    continue;
                };
                out.push(ItemType {
                    id: format!("{name}/{tname}"),
                    app: name.clone(),
                    title: title.clone(),
                    icon: icon.clone(),
                    trusted,
                    name: tname.to_string(),
                    prefix: prefix.to_string(),
                    section: section.to_string(),
                    component: obj.get("component").and_then(Value::as_str).map(String::from),
                    create: obj.get("create").filter(|v| v.is_object()).cloned(),
                });
            }
        }
        Ok(out)
    }

    /// Seals fields via the edge (`/vault/secrets/seal`): secrets as sealed, non-secret `Typed` decrypted back by edge.
    pub(super) async fn vault_sealed_fields(
        &self,
        item_artifact: &str,
        hosts: &[String],
        fields: &[(String, Given, bool)],
        who: &Principal,
    ) -> Result<Vec<Field>, String> {
        let mut secret_map = Map::new();
        let mut typed_map = Map::new();
        for (name, given, is_secret) in fields {
            let fname = field_name(name)?;
            if *is_secret {
                let val = match given {
                    Given::Plain(v) => json!({ "value": v }),
                    Given::Typed(t) => json!({ "typed": t }),
                };
                secret_map.insert(fname, val);
            } else if let Given::Typed(t) = given {
                typed_map.insert(fname, json!({ "typed": t, "secret": false }));
            }
        }
        let (kept, shown) = tokio::join!(
            async {
                if secret_map.is_empty() {
                    Ok(Map::new())
                } else {
                    self.secrets_seal(item_artifact, secret_map, hosts, who).await
                }
            },
            async {
                if typed_map.is_empty() {
                    Ok(Map::new())
                } else {
                    self.secrets_seal(item_artifact, typed_map, hosts, who).await
                }
            },
        );
        let kept = kept?;
        let shown = shown?;
        let mut out = Vec::with_capacity(fields.len());
        for (name, given, is_secret) in fields {
            let fname = field_name(name)?;
            if *is_secret
                && let Some(k) = kept.get(&fname)
            {
                out.push(Field {
                    name: fname,
                    secret: true,
                    value: None,
                    sealed: k["sealed"].as_str().map(String::from),
                    length: k["length"].as_i64(),
                    sha256: k["sha256"].as_str().map(String::from),
                });
            } else {
                let val = match given {
                    Given::Plain(v) => v.clone(),
                    Given::Typed(_) => shown
                        .get(&fname)
                        .and_then(|v| v["value"].as_str())
                        .unwrap_or_default()
                        .to_string(),
                };
                out.push(Field {
                    name: fname,
                    secret: false,
                    value: Some(val),
                    sealed: None,
                    length: None,
                    sha256: None,
                });
            }
        }
        Ok(out)
    }

    /// Re-seals an item's secret fields for additional `more` sites.
    pub(super) async fn vault_resealed(
        &self,
        item: &Item,
        item_artifact: &str,
        more: &[String],
        who: &Principal,
    ) -> Result<(Vec<String>, Vec<Field>), String> {
        let hosts = dedup_strings(item.hosts.iter().cloned().chain(sites_of(more)?));
        if hosts.len() == item.hosts.len() {
            return Ok((hosts, vec![]));
        }
        let secret: Vec<&Field> = item.fields.iter().filter(|f| f.secret && f.sealed.is_some()).collect();
        if secret.is_empty() {
            return Ok((hosts, vec![]));
        }
        let mut all = hosts.clone();
        if let Some(ref oauth) = item.oauth {
            all = dedup_strings(all.into_iter().chain([site_of(&oauth.token)?]));
        }
        let fields_map: Map<String, Value> = secret
            .iter()
            .map(|f| (f.name.clone(), json!({ "sealed": f.sealed.as_deref().unwrap_or_default() })))
            .collect();
        let kept = self.secrets_seal(item_artifact, fields_map, &all, who).await?;
        let updated = secret
            .into_iter()
            .map(|f| match kept.get(&f.name) {
                Some(k) => Field {
                    name: f.name.clone(),
                    secret: true,
                    value: None,
                    sealed: k["sealed"].as_str().map(String::from),
                    length: k["length"].as_i64(),
                    sha256: k["sha256"].as_str().map(String::from),
                },
                None => f.clone(),
            })
            .collect();
        Ok((hosts, updated))
    }

    pub(super) async fn vault_ask_away(&self, subject: &str, who: &Principal, item: &Item) -> Result<(), String> {
        let (id_c, subj_c) = (item.id.clone(), subject.to_string());
        let notify_info = self
            .vault_db(subject, who, move |tx| {
                let Some(kept) = by_id(tx, &id_c)? else { return Ok(None) };
                let Some((status, first_token)) = ask_away_update(&kept, &subj_c, || random_id(9)) else {
                    return Ok(None);
                };
                let mut set = vec![("status", serde_json::to_value(status).unwrap())];
                let should_notify = first_token.is_some();
                if let Some(tok) = first_token {
                    set.push(("asked_away", json!(tok)));
                }
                write_item(tx, &kept.id, &kept.name, None, Changes { set, ..Default::default() })?;
                Ok(should_notify.then(|| kept.name))
            })
            .await?;
        if let Some(name) = notify_info {
            let section = accounts_section(subject, &name);
            self.vault_notify(
                subject,
                who,
                &format!("Allow {name} while you're away"),
                "Your apps use it when you aren't using them. Open it in Vault to allow it.",
                Some(&section),
                "settings",
            )
            .await?;
        }
        Ok(())
    }

    /// Runs `use_fn`, recording an away-use ask on `VAULT_AWAY` refusal or `unproven`, and clearing a grant ask when a
    /// background use succeeds.
    pub(super) async fn vault_away<T, Fut>(
        &self,
        subject: &str,
        who: &Principal,
        item: &Item,
        use_fn: Fut,
        unproven: impl FnOnce(&T) -> Option<&str>,
    ) -> Result<T, String>
    where
        Fut: std::future::Future<Output = Result<T, String>>,
    {
        let used = match use_fn.await {
            Ok(v) => v,
            Err(why) => {
                if let Ok(parsed) = serde_json::from_str::<Value>(&why)
                    && parsed["name"] == "StatusError"
                    && parsed["reason"] == "VAULT_AWAY"
                {
                    let msg = parsed["message"].as_str().unwrap_or_default();
                    self.vault_ask_away(subject, who, item).await?;
                    return Err(refused(format!(
                        "{} is used while its person is away only once they allow it, on it in Vault ({msg}).",
                        item.name
                    )));
                }
                return Err(why);
            }
        };
        if unproven(&used).is_some() {
            self.vault_ask_away(subject, who, item).await?;
            return Ok(used);
        }
        if !asked(who) {
            let id_c = item.id.clone();
            self.vault_db(subject, who, move |tx| {
                if let Some(curr) = by_id(tx, &id_c)?
                    && curr.status.as_ref().and_then(|s| s.action.as_ref()).is_some_and(|a| a.tool == "grant")
                {
                    write_item(
                        tx,
                        &curr.id,
                        &curr.name,
                        None,
                        Changes { set: vec![("status", Value::Null)], ..Default::default() },
                    )?;
                }
                Ok(())
            })
            .await?;
        }
        Ok(used)
    }
}
