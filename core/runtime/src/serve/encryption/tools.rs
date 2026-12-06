//! One Core's Encryption tools (`encryption_*`), internal `unlocked_on`, rename hook, and 10-minute telemetry check.
use super::chosen::{is_key, keep_chosen, parse_choice};
use super::{SCHEMA, keyed_name, owner_of, whom, whose};
use crate::actor::ActorId;
use crate::database::bucket::Codec;
use crate::database::lease::Seen;
use crate::database::storage::{SqlTx, StorageError};
use crate::serve::{Principal, Server};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

fn subject_of(who: &Principal) -> Result<String, String> {
    match who.subject.as_deref() {
        Some(s) if !s.starts_with("links/") => Ok(s.to_string()),
        _ => Err(refused("A key is a person's, a group's or the network's.")),
    }
}

fn actor_of(who: &Principal) -> Option<&str> {
    (who.caller["kind"] == "person").then(|| who.caller["user"].as_str()).flatten()
}

fn mine(who: &Principal) -> Result<String, String> {
    let subject = subject_of(who)?;
    if subject.starts_with("users/") && actor_of(who) != Some(subject.as_str()) {
        return Err(refused(format!("{subject}'s key is theirs alone.")));
    }
    Ok(subject)
}

/// The device a call names, where it can hold a key: any but the one a call through the web came from without an
/// X-Wing key, which is a browser or an assistant.
fn holder(who: &Principal, device: &str) -> Option<String> {
    let browser = who.caller["kind"] == "person"
        && who.caller["client"]["web"] == true
        && who.caller["xWing"].as_str().is_none_or(|s| s.is_empty());
    if browser && who.caller["device"].as_str() == Some(device) { None } else { Some(device.to_string()) }
}

fn keyed_in_tx(tx: &mut SqlTx<'_>, owner: &str) -> Result<String, String> {
    let rows = tx.exec("select name from key", &[], true).map_err(|e| e.to_string())?;
    Ok(rows
        .first()
        .and_then(|r| r["name"].as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| owner.to_string()))
}

fn named_from(keyed_owner: &str, owner: &str, given: &str) -> String {
    if given.starts_with(&format!("{keyed_owner}/")) {
        format!("{owner}{}", &given[keyed_owner.len()..])
    } else {
        given.to_string()
    }
}

/// The first key's check kept is the owner's from then on: what's handed over is kept only if it's that one's.
fn checked_in_tx(tx: &mut SqlTx<'_>, check: &str) -> Result<(), String> {
    tx.exec(r#"insert into key (id, "check") values (1, ?1) on conflict do nothing"#, &[json!(check)], false)
        .map_err(|e| e.to_string())?;
    let rows = tx.exec(r#"select "check" from key"#, &[], true).map_err(|e| e.to_string())?;
    if rows.first().and_then(|r| r["check"].as_str()) != Some(check) {
        return Err(refused(
            "That isn't your key: another was made before it. Use your passkey that unlocks it, or your recovery key.",
        ));
    }
    Ok(())
}

/// Keeps `slot`, the key `check` says is theirs encrypted to `device`'s key, over the one it had; then the device isn't
/// asking for it.
fn hold_in_tx(tx: &mut SqlTx<'_>, key: &str, name: &str, check: &str, slot: &str) -> Result<String, String> {
    if !is_key(key) {
        return Err(refused("A device is named by its key."));
    }
    checked_in_tx(tx, check)?;
    tx.exec(
        "insert or replace into devices (device, name, slot) values (?1, ?2, ?3)",
        &[json!(key), json!(name), json!(slot)],
        false,
    )
    .map_err(|e| e.to_string())?;
    tx.exec("delete from asking where device = ?1", &[json!(key)], false).map_err(|e| e.to_string())?;
    Ok(key.to_string())
}

/// Whether a slot, in base64, was encrypted with X-Wing: it starts with its HPKE suite's IDs, `64 7a 00 01 00 02`.
fn is_x_wing(slot: &str) -> bool {
    slot.starts_with("ZHoAAQAC")
}

struct Machines {
    edge: Option<(String, String)>,
    called: BTreeMap<String, Option<String>>,
}

impl Machines {
    fn holders(&self) -> Vec<String> {
        self.edge.as_ref().map(|(k, _)| vec![k.clone()]).unwrap_or_default()
    }

    fn names(&self, keys: &[String]) -> Vec<Value> {
        keys.iter()
            .map(|key| {
                let is_edge = self.edge.as_ref().is_some_and(|(k, _)| k == key);
                let name = self
                    .called
                    .get(key)
                    .cloned()
                    .flatten()
                    .or_else(|| is_edge.then(|| "The network's edge".to_string()));
                let x_wing = is_edge.then(|| self.edge.as_ref().unwrap().1.clone());
                json!({ "key": key, "name": name, "x_wing": x_wing })
            })
            .collect()
    }

    fn said(&self, key: &str) -> String {
        self.called
            .get(key)
            .and_then(|n| n.clone())
            .unwrap_or_else(|| key.chars().take(8).collect())
    }
}

impl Server {
    /// Runs `work` on `subject`'s `encryption` database in one transaction (`Codec::Plain`).
    pub(super) async fn encryption_db<T: Send + 'static>(
        &self,
        subject: &str,
        mut work: impl FnMut(&mut SqlTx<'_>) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let actors = self.actors.clone();
        let subject = subject.to_string();
        tokio::task::spawn_blocking(move || {
            let id = ActorId::new("encryption", subject);
            let mut inner_err: Option<String> = None;
            let res = actors.call(&id, &Codec::Plain, &SCHEMA, Seen::Any, |tx| {
                match work(tx) {
                    Ok(v) => Ok(Some(v)),
                    Err(e) => {
                        inner_err = Some(e);
                        // Abort the transaction so partial writes roll back cleanly.
                        Err(anyhow::anyhow!("refused"))
                    }
                }
            });
            if let Some(err) = inner_err {
                return Err(err);
            }
            match res {
                Ok((Some(v), _)) => Ok(v),
                Ok((None, _)) => Err("encryption database returned nothing".into()),
                Err(StorageError::HeldBy(server)) => Err(format!(
                    "encryption's database is held by {}",
                    server.as_deref().unwrap_or("another server")
                )),
                Err(e) => Err(format!("{e:?}")),
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }

    async fn encryption_owner(&self, who: &Principal, artifact: &str) -> Result<String, String> {
        let subject = subject_of(who)?;
        if owner_of(artifact) != Some(subject.as_str()) {
            return Err(refused(format!("{artifact} isn't {subject}'s")));
        }
        if subject.starts_with("users/") {
            if actor_of(who) != Some(subject.as_str()) {
                return Err(refused(format!("What's encrypted for {subject} is theirs alone to hand the keys of.")));
            }
        } else if !self.owns(who, &subject).await {
            return Err(refused(format!("Only an owner of {} hands its keys.", whom(&subject))));
        }
        Ok(subject)
    }

    async fn encryption_machines(&self) -> Result<Machines, String> {
        let (edge, servers) = tokio::join!(self.edge_machine(), self.servers());
        let edge = edge?;
        let servers = servers?;
        let mut called = BTreeMap::new();
        for s in servers.as_array().into_iter().flatten() {
            if let Some(key) = s["key"].as_str() {
                called.insert(key.to_string(), s["name"].as_str().map(String::from));
            }
        }
        Ok(Machines { edge, called })
    }

    async fn encryption_artifacts(&self, owner: &str, who: &Principal) -> Result<Vec<String>, String> {
        let parts = self.hook("collect", "encryption.artifacts", json!({}), who).await?;
        let mut out = vec![format!("{owner}/made/vault/items")];
        for val in parts.as_object().into_iter().flatten().map(|(_, v)| v) {
            match val {
                Value::String(name) if owner_of(name) == Some(owner) => out.push(name.clone()),
                Value::Array(items) => {
                    for item in items {
                        if let Some(name) = item.as_str().filter(|n| owner_of(n) == Some(owner)) {
                            out.push(name.to_string());
                        }
                    }
                }
                _ => {}
            }
        }
        Ok(out)
    }

    async fn standings(
        &self,
        owner: &str,
        keyed_owner: &str,
        listed: &[String],
        more: &[String],
    ) -> Result<Vec<Value>, String> {
        let machines = self.encryption_machines().await?;
        let holders = machines.holders();
        let mut all = Vec::new();
        let mut seen = BTreeSet::new();
        for name in listed.iter().chain(more.iter()) {
            if seen.insert(name.clone()) {
                all.push(name.clone());
            }
        }
        let mut out = Vec::with_capacity(all.len());
        for name in all {
            let found = self.read_chosen(&name).await;
            let held: Vec<String> = found.as_ref().map(|c| c.slots.keys().cloned().collect()).unwrap_or_default();
            let missing: Vec<String> = holders.iter().filter(|k| !held.contains(k)).cloned().collect();
            let extra: Vec<String> = held.iter().filter(|k| !holders.contains(k)).cloned().collect();
            let mut problems = Vec::new();
            for key in &missing {
                problems.push(format!("{} is waiting for {} key.", machines.said(key), whose(owner)));
            }
            for key in &extra {
                problems.push(format!(
                    "{} holds {} key, which only the network's edge holds now.",
                    machines.said(key),
                    whose(owner)
                ));
            }
            out.push(json!({
                "artifact": keyed_name(&name, owner, keyed_owner),
                "epoch": found.as_ref().map_or(0, |c| c.epoch),
                "servers": machines.names(&held),
                "missing": machines.names(&missing),
                "extra": machines.names(&extra),
                "problems": problems,
            }));
        }
        Ok(out)
    }

    /// `encryption_key`
    pub(crate) async fn encryption_key(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = mine(who)?;
        let device = args["device"].as_str().and_then(|d| holder(who, d));
        let actor = actor_of(who).map(String::from);
        let (subj_c, dev_c, actor_c) = (subject.clone(), device.clone(), actor.clone());
        let (keyed_owner, check, slot, devices, asking, wrapped, listed) = self
            .encryption_db(&subject, move |tx| {
                let keyed_owner = keyed_in_tx(tx, &subj_c)?;
                let check = tx
                    .exec(r#"select "check" from key"#, &[], true)
                    .map_err(|e| e.to_string())?
                    .first()
                    .and_then(|r| r["check"].as_str().map(String::from));
                let slot = match &dev_c {
                    Some(d) => tx
                        .exec("select slot from devices where device = ?1", &[json!(d)], true)
                        .map_err(|e| e.to_string())?
                        .first()
                        .and_then(|r| r["slot"].as_str().map(String::from)),
                    None => None,
                };
                let wrapped = match &actor_c {
                    Some(a) => tx
                        .exec("select slot from owners where who = ?1", &[json!(a)], true)
                        .map_err(|e| e.to_string())?
                        .first()
                        .and_then(|r| r["slot"].as_str().map(String::from)),
                    None => None,
                };
                let devices: Vec<Value> = tx
                    .exec("select device, name from devices order by device", &[], true)
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .map(|r| json!({ "device": r["device"], "name": r["name"] }))
                    .collect();
                let asking: Vec<Value> = tx
                    .exec("select device, name, x_wing from asking order by device", &[], true)
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .map(|r| json!({ "device": r["device"], "name": r["name"], "x_wing": r["x_wing"] }))
                    .collect();
                let listed: Vec<String> = tx
                    .exec("select artifact from encrypted", &[], true)
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .filter_map(|r| r["artifact"].as_str().map(String::from))
                    .collect();
                Ok((keyed_owner, check, slot, devices, asking, wrapped, listed))
            })
            .await?;
        let more = self.encryption_artifacts(&subject, who).await?;
        let access = self.standings(&subject, &keyed_owner, &listed, &more).await?;
        Ok(json!({
            "owner": keyed_owner,
            "device": device,
            "check": check,
            "slot": slot,
            "devices": devices,
            "asking": asking,
            "wrapped": wrapped,
            "access": access,
        }))
    }

    /// Internal `encryption_unlocked_on` (called via `env.APPS.call("encryption", "unlocked_on", { artifact })` and by
    /// core Vault).
    pub(crate) async fn encryption_unlocked_on(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = subject_of(who)?;
        let artifact = args["artifact"].as_str().unwrap_or_default();
        if owner_of(artifact) != Some(subject.as_str()) {
            return Err(refused(format!("{artifact} isn't {subject}'s")));
        }
        let (found, machines, keyed_owner) =
            tokio::join!(self.read_chosen(artifact), self.encryption_machines(), self.keyed_owner(&subject));
        let machines = machines?;
        let holders = machines.holders();
        let servers: Vec<String> = found.as_ref().map(|c| c.slots.keys().cloned().collect()).unwrap_or_default();
        let mut out = json!({
            "artifact": keyed_name(artifact, &subject, &keyed_owner),
            "epoch": found.as_ref().map_or(0, |c| c.epoch),
            "servers": servers,
            "may": machines.names(&holders),
        });
        if let Some(c) = found {
            out["signature"] = json!(c.signature);
            out["signer"] = json!(c.signer);
        }
        Ok(out)
    }

    /// `encryption_store`
    pub(crate) async fn encryption_store(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = self.encryption_owner(who, &subject_of(who)?).await?;
        let check = args["check"].as_str().map(String::from);
        let device_arg = args.get("device").filter(|v| v.is_object()).cloned();
        let wrapped_arg = args.get("wrapped").filter(|v| v.is_object()).cloned();
        let actor = actor_of(who).map(String::from);
        let (subj_c, check_c, dev_c, wrap_c) = (subject.clone(), check, device_arg, wrapped_arg.clone());
        let (device, keyed_owner) = self
            .encryption_db(&subject, move |tx| {
                if let Some(ref c) = check_c {
                    checked_in_tx(tx, c)?;
                }
                let device = match &dev_c {
                    Some(d) => Some(hold_in_tx(
                        tx,
                        d["key"].as_str().unwrap_or_default(),
                        d["name"].as_str().unwrap_or_default(),
                        d["check"].as_str().unwrap_or_default(),
                        d["slot"].as_str().unwrap_or_default(),
                    )?),
                    None => None,
                };
                if let Some(ref w) = wrap_c {
                    if subj_c.starts_with("users/") {
                        return Err(refused("Your own key is encrypted to your passkeys, not to itself."));
                    }
                    let held = tx
                        .exec(r#"select "check" from key"#, &[], true)
                        .map_err(|e| e.to_string())?
                        .first()
                        .and_then(|r| r["check"].as_str().map(String::from));
                    let Some(held) = held else {
                        return Err(refused(format!("{} has no key yet.", whom(&subj_c))));
                    };
                    if held != w["check"].as_str().unwrap_or_default() {
                        return Err(refused(format!("That isn't {} key.", whose(&subj_c))));
                    }
                    tx.exec(
                        "insert or replace into owners (who, slot) values (?1, ?2)",
                        &[json!(actor), w["slot"].clone()],
                        false,
                    )
                    .map_err(|e| e.to_string())?;
                }
                let keyed_owner = keyed_in_tx(tx, &subj_c)?;
                Ok((device, keyed_owner))
            })
            .await?;

        let mut artifacts = Vec::new();
        for given in args["artifacts"].as_array().into_iter().flatten() {
            let (raw_name, choice) = parse_choice(given)?;
            let name = named_from(&keyed_owner, &subject, &raw_name);
            self.encryption_owner(who, &name).await?;
            let bucket = self.config.bucket.clone();
            let (name_c, choice_c) = (name.clone(), choice.clone());
            tokio::task::spawn_blocking(move || keep_chosen(&*bucket, &name_c, &choice_c))
                .await
                .map_err(|e| e.to_string())??;
            let name_c = name.clone();
            self.encryption_db(&subject, move |tx| {
                tx.exec("insert into encrypted (artifact) values (?1) on conflict do nothing", &[json!(name_c)], false)
                    .map_err(|e| e.to_string())?;
                Ok(())
            })
            .await?;
            let servers: Vec<String> = choice.slots.keys().cloned().collect();
            artifacts.push(json!({ "artifact": name, "servers": servers }));
        }
        Ok(json!({
            "device": device,
            "wrapped": wrapped_arg.is_some(),
            "artifacts": artifacts,
        }))
    }

    /// `encryption_hand_over`
    pub(crate) async fn encryption_hand_over(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = subject_of(who)?;
        if !subject.starts_with("users/") {
            return Err(refused("A device holds its own person's key, not a group's or the network's."));
        }
        let device = args["device"].as_str().unwrap_or_default().to_string();
        let name = args["name"].as_str().unwrap_or_default().to_string();
        if !is_key(&device) {
            return Err(refused("A device is named by its key."));
        }
        let keys_raw = args["keys"]
            .as_str()
            .ok_or_else(|| refused("Your key is handed over from a device that holds it, in the app there."))?;
        let parsed: Value = serde_json::from_str(keys_raw).map_err(|e| e.to_string())?;
        let check = parsed["check"].as_str().unwrap_or_default().to_string();
        let slot = parsed["slot"].as_str().unwrap_or_default().to_string();
        self.encryption_owner(who, &subject).await?;
        let kept = self
            .encryption_db(&subject, move |tx| hold_in_tx(tx, &device, &name, &check, &slot))
            .await?;
        Ok(json!({ "device": kept }))
    }

    /// `encryption_ask`
    pub(crate) async fn encryption_ask(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = mine(who)?;
        let itself = "A device asks for your key from itself: in the app there, or with `one` on it.";
        let Some(device) = args["device"].as_str() else { return Err(refused(itself)) };
        if holder(who, device).is_none() {
            return Err(refused("A browser can't hold your key. Use the app on your phone or computer for that."));
        }
        if !is_key(device) {
            return Err(refused("A device is named by its key."));
        }
        let x_wing = who.caller["xWing"].as_str().filter(|s| !s.is_empty());
        if who.caller["kind"] != "person" || who.caller["device"].as_str() != Some(device) || x_wing.is_none() {
            return Err(refused(itself));
        }
        let device_s = device.to_string();
        let name = args["name"].as_str().unwrap_or("A device").to_string();
        let x_wing = x_wing.unwrap().to_string();
        let dev_c = device_s.clone();
        self.encryption_db(&subject, move |tx| {
            tx.exec(
                "insert or replace into asking (device, name, x_wing) values (?1, ?2, ?3)",
                &[json!(dev_c), json!(name), json!(x_wing)],
                false,
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .await?;
        Ok(json!({ "device": device_s }))
    }

    /// `encryption_revoke`
    pub(crate) async fn encryption_revoke(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let subject = self.encryption_owner(who, &subject_of(who)?).await?;
        let device = args["device"].as_str().unwrap_or_default().to_string();
        if !is_key(&device) {
            return Err(refused("A device is named by its key."));
        }
        let dev_c = device.clone();
        self.encryption_db(&subject, move |tx| {
            tx.exec("delete from devices where device = ?1", &[json!(dev_c)], false).map_err(|e| e.to_string())?;
            tx.exec("delete from asking where device = ?1", &[json!(dev_c)], false).map_err(|e| e.to_string())?;
            Ok(())
        })
        .await?;
        Ok(json!({ "device": device }))
    }

    /// `encryption_reencrypt`
    pub(crate) async fn encryption_reencrypt(&self, who: &Principal) -> Result<Value, String> {
        let subject = subject_of(who)?;
        let listed = self
            .encryption_db(&subject, |tx| {
                Ok(tx
                    .exec("select artifact from encrypted order by artifact", &[], true)
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .filter_map(|r| r["artifact"].as_str().map(String::from))
                    .collect::<Vec<_>>())
            })
            .await?;
        let mut artifacts = Vec::new();
        for name in listed {
            self.encryption_owner(who, &name).await?;
            if self.read_chosen(&name).await.is_none() {
                continue;
            }
            let res = self.reencrypt_artifact(&name, who).await?;
            artifacts.push(json!({ "artifact": name, "epoch": res["epoch"], "blobs": res["blobs"] }));
        }
        Ok(json!({ "artifacts": artifacts }))
    }

    /// `encryption_check` and its 10-minute scheduled check.
    pub(crate) async fn encryption_checking(&self, subject: &str) -> Result<Value, String> {
        let subj_c = subject.to_string();
        let (keyed_owner, listed, copies) = self
            .encryption_db(subject, move |tx| {
                let keyed_owner = keyed_in_tx(tx, &subj_c)?;
                let listed: Vec<String> = tx
                    .exec("select artifact from encrypted", &[], true)
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .filter_map(|r| r["artifact"].as_str().map(String::from))
                    .collect();
                let copies: Vec<String> = tx
                    .exec("select slot from devices union all select slot from owners", &[], true)
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .filter_map(|r| r["slot"].as_str().map(String::from))
                    .collect();
                Ok((keyed_owner, listed, copies))
            })
            .await?;
        let access = self.standings(subject, &keyed_owner, &listed, &[]).await?;
        let mut all_slots = copies;
        for artifact in &listed {
            if let Some(chosen) = self.read_chosen(artifact).await {
                all_slots.extend(chosen.slots.into_values());
            }
        }
        let x_wing = all_slots.iter().filter(|s| is_x_wing(s)).count();
        let x25519 = all_slots.len() - x_wing;
        let mut records: Vec<Value> = access
            .iter()
            .map(|entry| {
                let problems: Vec<&str> = entry["problems"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                let mut attrs = serde_json::Map::new();
                attrs.insert("one.artifact".into(), entry["artifact"].clone());
                attrs.insert("one.outcome".into(), json!(if problems.is_empty() { "complete" } else { "incomplete" }));
                if !problems.is_empty() {
                    attrs.insert("one.problem".into(), json!(problems.join(" ")));
                }
                json!({ "name": "one.encryption.access", "attributes": attrs })
            })
            .collect();
        records.push(json!({
            "name": "one.encryption.wraps",
            "attributes": { "one.encryption.x_wing": x_wing, "one.encryption.x25519": x25519 },
        }));
        self.export(&records, &serde_json::Map::new()).await?;
        Ok(json!({ "access": access, "wraps": { "x_wing": x_wing, "x25519": x25519 } }))
    }

    pub(crate) async fn encryption_check(&self, who: &Principal) -> Result<Value, String> {
        let subject = subject_of(who)?;
        self.encryption_checking(&subject).await
    }

    /// Updates Encryption's tables when `who` is renamed to `to` (run for `to`, `network`, and each group).
    pub(crate) async fn encryption_on_renamed(&self, scope: &str, who: &str, to: &str) -> Result<(), String> {
        let (scope_s, who_s, to_s) = (scope.to_string(), who.to_string(), to.to_string());
        self.encryption_db(scope, move |tx| {
            if scope_s == to_s {
                tx.exec("update key set name = ?1 where name is null", &[json!(who_s)], false)
                    .map_err(|e| e.to_string())?;
                let prefix_len = (who_s.len() + 1) as i64;
                tx.exec(
                    "update or replace encrypted set artifact = ?1 || substr(artifact, ?2) where substr(artifact, 1, ?2) = ?3",
                    &[json!(to_s), json!(prefix_len), json!(format!("{who_s}/"))],
                    false,
                )
                .map_err(|e| e.to_string())?;
            } else {
                tx.exec("update or replace owners set who = ?1 where who = ?2", &[json!(to_s), json!(who_s)], false)
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        })
        .await
    }

    /// Dispatches one of Encryption's tools (public or internal `unlocked_on`).
    pub(crate) async fn encryption_tool(
        &self,
        tool: &str,
        args: &Value,
        who: &Principal,
    ) -> Option<Result<Value, String>> {
        Some(match tool {
            "key" => self.encryption_key(args, who).await,
            "unlocked_on" => self.encryption_unlocked_on(args, who).await,
            "store" => self.encryption_store(args, who).await,
            "hand_over" => self.encryption_hand_over(args, who).await,
            "ask" => self.encryption_ask(args, who).await,
            "revoke" => self.encryption_revoke(args, who).await,
            "reencrypt" => self.encryption_reencrypt(who).await,
            "check" => self.encryption_check(who).await,
            _ => return None,
        })
    }
}
