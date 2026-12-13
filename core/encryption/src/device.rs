//! What only a device does, which the crate's doc says. The runtime is built without it.

use std::collections::BTreeMap;

use anyhow::{Context, Result, bail};
use client::{Client, Input, InputResolver};
use data_encoding::{BASE64, BASE64URL_NOPAD, HEXLOWER};
use futures_util::future::BoxFuture;
use iroh_base::PublicKey;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::cipher::{self, Key};

/// The encryption app's tool that says what a device holds of its owner's key.
const HOLDS: &str = "encryption_key";

/// What this fills in of a tool's inputs, which a client hands every call it makes (`client::InputResolver`).
pub struct Encrypts;

impl InputResolver for Encrypts {
    fn formats(&self) -> &'static [&'static str] {
        &["secret", "passkey-keys", "device-key", "vault-edge"]
    }

    fn resolve<'a>(&'a self, client: &'a Client, input: Input<'a>) -> BoxFuture<'a, Result<Option<String>>> {
        Box::pin(async move {
            let Input { app, format, says, typed, inputs, subject } = input;
            let filled = match (format, typed) {
                ("secret", Some(text)) => secret(client, app, says, text, subject).await?,
                ("passkey-keys", None) => passkey_keys(client, app, says, inputs, subject).await?,
                ("device-key", None) => device_key(client, inputs, subject).await?,
                ("vault-edge", Some(text)) => vault_edge(client, inputs, text, subject).await?,
                _ => return Ok(None),
            };
            Ok(Some(filled))
        })
    }
}

/// Calls a tool for `subject`, if there is one, and gives what it answered.
async fn tool_for(client: &Client, name: &str, inputs: Value, subject: Option<&str>) -> Result<Value> {
    let mut params = json!({"name": name, "arguments": inputs});
    if let Some(subject) = subject {
        params["_meta"]["subject"] = subject.into();
    }
    asked(client, params).await
}

async fn asked(client: &Client, params: Value) -> Result<Value> {
    let response = Box::pin(client.request("tools/call", params)).await?;
    let text = response["content"][0]["text"].as_str().unwrap_or_default();
    if response["isError"] == true {
        bail!("{text}")
    }
    Ok(serde_json::from_str(text).unwrap_or_else(|_| text.into()))
}

/// What the app's tool that an input names says of the artifact it's kept in: its name, its epoch, and the
/// servers that open it.
async fn unlocked_on(client: &Client, app: &str, says: &Value, subject: Option<&str>) -> Result<Value> {
    let tool = says["unlocked_on"].as_str().context("the input doesn't say which tool lists the servers")?;
    tool_for(client, &format!("{app}_{tool}"), json!({}), subject).await
}

/// The keys a JSON list names.
fn keys(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

/// The keys of the network's servers, as its edge lists them (`Client::network_servers`), which no server can change:
/// whatever a server says, nothing of its person's is encrypted to a server that isn't on it. `None` in a network being
/// built, which has no edge.
async fn network(client: &Client) -> Result<Option<Vec<String>>> {
    client.network_servers().await.context("couldn't ask the network's edge which servers are its own")
}

/// Whether the servers an app's tool says open an artifact (`unlocked_on`) are all the network's, by its edge's list
/// (`network`): being on it is being one of its servers, and each of them is handed the keys of what it should open by
/// another that holds them (`Encryption.hand_over/2`). Nothing is sent to a server that isn't.
fn chosen(unlocked_on: &Value, network: Option<&[String]>) -> Result<()> {
    let artifact = unlocked_on["artifact"].as_str().context("the tool didn't name the artifact")?;
    let said: Vec<String> = unlocked_on["may"].as_array().into_iter().flatten().filter_map(|server| server["key"].as_str()).map(str::to_owned).collect();
    let may = network.unwrap_or(&said);
    if let Some(stranger) = keys(&unlocked_on["servers"]).into_iter().find(|server| !may.contains(server)) {
        bail!("{}… isn't one of the network's servers, and is said to open {artifact}, so nothing was sent.", &stranger[..8.min(stranger.len())])
    }
    Ok(())
}

/// `text` encrypted to each server that opens what it's kept in, by the server's key.
async fn secret(client: &Client, app: &str, says: &Value, text: &str, subject: Option<&str>) -> Result<String> {
    let unlocked_on = unlocked_on(client, app, says, subject).await?;
    let servers = keys(&unlocked_on["servers"]);
    if servers.is_empty() {
        bail!("No server opens what this is kept in yet. Choose one first, from a trusted device.")
    }
    chosen(&unlocked_on, network(client).await?.as_deref())?;
    let mut sealed = Map::new();
    for server in &servers {
        let to: PublicKey = server.parse().context("that isn't a server's key")?;
        let x_wing = unlocked_on["may"].as_array().into_iter().flatten().find(|may| may["key"] == server.as_str()).and_then(|may| may["x_wing"].as_str());
        let Some(x_wing) = x_wing else {
            bail!("{}… hasn't published its X-Wing key yet, so nothing was sent. It does within 10 minutes of taking the newest build.", &server[..8.min(server.len())])
        };
        sealed.insert(server.clone(), BASE64.encode(&cipher::seal(&to, x_wing, &cipher::for_secret(server), text.as_bytes())?).into());
    }
    Ok(Value::Object(sealed).to_string())
}

/// This device's copy of the key of `subject`, or of whoever it asks for, with who that is: a person, a group or the
/// network. It's kept encrypted to this device, and opened here each time it's needed. One kept encrypted with X25519,
/// as before X-Wing, is encrypted to this device again with X-Wing, in its place.
async fn owner_key_of(client: &Client, subject: Option<&str>) -> Result<(Key, String)> {
    opened(client, &tool_for(client, HOLDS, json!({}), subject).await?, subject).await
}

/// What a device that needs its person's key and has none says. It asks for the key, as Unlock with a QR code does, which
/// has their devices that hold it offer to unlock this one (`encryption_ask`), and says where else it's done.
async fn lacks_key(client: &Client) -> anyhow::Error {
    let me = client.device_key().public().to_string();
    let name = client::name();
    let asked = tool_for(client, "encryption_ask", json!({"device": me, "name": name}), None).await.ok();
    let holders: Vec<&str> = asked.iter().flat_map(|a| a["holders"].as_array().into_iter().flatten()).filter_map(Value::as_str).collect();
    // Whoever reads this may be an agent passing it on, so it names the devices and the screen, not "here".
    let others = if holders.is_empty() {
        " To unlock it,".to_owned()
    } else {
        let on = holders.join(" or ");
        let how = if asked.as_ref().is_some_and(|a| a["notified"] == true) {
            format!("tap the notification just sent there, \"{name} wants to open your Vault\", or the same row at the top of Settings,")
        } else {
            format!("open Settings and tap the row at the top, \"{name} wants to open your Vault\",")
        };
        format!(" On {on}, {how} and choose Unlock. Or")
    };
    anyhow::anyhow!("{name} can't open your Vault yet, which this needs.{others} on {name} itself, open Settings, then Vault, and choose Unlock with Passkey.")
}

/// The key `holds` (what `encryption_key` answered) is of, opened from this device's copy of it (or unwrapped from
/// `holds["wrapped"]` using the caller's personal key for group/network scopes), with whose it is.
async fn opened(client: &Client, holds: &Value, subject: Option<&str>) -> Result<(Key, String)> {
    let (owner, me) =
        (holds["owner"].as_str().unwrap_or_default().to_owned(), client.device_key().public().to_string());
    let key = if let Some(slot_str) = holds["slot"].as_str() {
        let slot = BASE64.decode(slot_str.as_bytes()).context("that isn't a key for this device")?;
        let key = cipher::key(&cipher::open(client.device_key(), &cipher::for_device(&owner, &me), &slot)?)?;
        if !cipher::is_x_wing(&slot) {
            let name = holds["devices"].as_array().into_iter().flatten().find(|device| device["device"] == me.as_str());
            let name = name.and_then(|device| device["name"].as_str()).map_or_else(client::name, str::to_owned);
            held(client, &key, &owner, &name, holds["check"].as_str().unwrap_or_default(), subject).await?;
        }
        key
    } else if let Some(wrapped_str) = holds["wrapped"].as_str()
        && subject.is_some()
    {
        let personal_holds = tool_for(client, HOLDS, json!({}), None).await?;
        let personal_owner = personal_holds["owner"].as_str().unwrap_or_default();
        let Some(personal_slot) = personal_holds["slot"].as_str() else { return Err(lacks_key(client).await) };
        let personal_slot = BASE64.decode(personal_slot.as_bytes()).context("that isn't a key for this device")?;
        let personal_key = cipher::key(&cipher::open(client.device_key(), &cipher::for_device(personal_owner, &me), &personal_slot)?)?;
        let wrapped = BASE64.decode(wrapped_str.as_bytes()).context("that isn't a wrapped scope key")?;
        let key = cipher::unwrap_scope(&personal_key, personal_owner, &owner, &wrapped)?;
        let expected_check = holds["check"].as_str().unwrap_or_default();
        if !expected_check.is_empty() && cipher::check(&key) != expected_check {
            bail!("What's kept as {owner}'s key did not verify against its check.");
        }
        key
    } else {
        return Err(lacks_key(client).await);
    };
    if holds["owner_x_wing"].is_null() {
        let check = holds["check"].as_str().unwrap_or_default();
        if !check.is_empty() {
            let _ = store_owner_x_wing(client, &key, check, subject).await;
        }
    }
    Ok((key, owner))
}

/// Returns this device's copy of `subject`'s owner key (or the caller's own if `subject` is `None`).
pub async fn owner_key(client: &Client, subject: Option<&str>) -> Result<(Key, String)> {
    owner_key_of(client, subject).await
}

/// Publishes the owner's recovery X-Wing public key (derived deterministically from `key` and signed by `signer(key)`)
/// to `encryption_store`. For `subject == Some("network")`, this also triggers the edge to wrap `EDGE_SECRET` to the
/// network's recovery key and store `network/own/sign-in/edge-secret.json` in R2 for backups.
async fn store_owner_x_wing(client: &Client, key: &Key, check: &str, subject: Option<&str>) -> Result<()> {
    let x_wing = cipher::owner_x_wing(key);
    let signer = cipher::signer(key).public().to_string();
    tool_for(
        client,
        "encryption_store",
        json!({ "owner_x_wing": { "check": check, "signer": signer, "x_wing": x_wing } }),
        subject,
    )
    .await
    .map(drop)
}

/// Ensures `subject`'s recovery X-Wing public key is published in `encryption_store` if this device holds `subject`'s key.
pub async fn publish_owner_x_wing(client: &Client, subject: Option<&str>) -> Result<bool> {
    let holds = tool_for(client, HOLDS, json!({}), subject).await?;
    if !holds["owner_x_wing"].is_null() {
        return Ok(false);
    }
    let Some(check) = holds["check"].as_str() else { return Ok(false) };
    if holds["slot"].is_null() && holds["wrapped"].is_null() {
        return Ok(false);
    }
    let (key, _) = opened(client, &holds, subject).await?;
    store_owner_x_wing(client, &key, check, subject).await?;
    Ok(true)
}

/// Whose an artifact is, by its name: `users/<name>`, `groups/<name>` or `network`.
pub fn owner_of(artifact: &str) -> Option<&str> {
    if artifact == "network" || artifact.starts_with("network/") {
        return Some("network");
    }
    let mut parts = artifact.splitn(3, '/');
    let (kind, who) = (parts.next()?, parts.next()?);
    (matches!(kind, "users" | "groups") && !who.is_empty()).then(|| &artifact[..kind.len() + 1 + who.len()])
}

/// The keys of the encrypted artifact `artifact`, for every epoch up to its newest, which this device derives from the
/// key of its owner that it holds, with the name its owner's key was made under (which differs from the owner's now where
/// they were renamed since). Nothing but a device that holds the key of whoever the artifact is of opens it: no server
/// and not the edge.
pub async fn artifact_keys(client: &Client, artifact: &str) -> Result<(Vec<Key>, String)> {
    let owner = owner_of(artifact).with_context(|| format!("{artifact} has no owner"))?;
    let holds = tool_for(client, HOLDS, json!({}), Some(owner)).await?;
    let (key, keyed_owner) = opened(client, &holds, Some(owner)).await?;
    let keyed = format!("{keyed_owner}{}", &artifact[owner.len()..]);
    let epoch = holds["access"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|standing| standing["artifact"] == keyed.as_str())
        .and_then(|standing| standing["epoch"].as_u64())
        .and_then(|epoch| u32::try_from(epoch).ok())
        .with_context(|| format!("{artifact} isn't encrypted, or its owner hasn't chosen who opens it yet"))?;
    Ok((cipher::artifact(&key, &keyed, epoch), keyed_owner))
}

/// Encrypts this device's own copy of its person's key again with X-Wing, where it's kept encrypted with X25519, as
/// before X-Wing, in its place: as the app starts, so a device that holds the key needs no step of its person's.
pub async fn rewrap(client: &Client) -> Result<()> {
    let holds = tool_for(client, HOLDS, json!({}), None).await?;
    let slot = holds["slot"].as_str().and_then(|slot| BASE64.decode(slot.as_bytes()).ok());
    if let Some(slot) = slot
        && (!cipher::is_x_wing(&slot) || holds["owner_x_wing"].is_null())
    {
        let _ = owner_key_of(client, None).await;
    }
    // Also publish the network's recovery X-Wing key when this device holds it so `edge-secret.json` stays backed up.
    let _ = publish_owner_x_wing(client, Some("network")).await;
    Ok(())
}

/// Seals a personal device-tier Vault field locally to the verified recipient devices + optional recovery key.
/// Never sends plaintext to the edge; verifies every recipient device against `/sign-in/mine` and each X-Wing signature.
pub async fn seal_vault_device_value(
    client: &Client,
    artifact: &str,
    field: &str,
    value: &str,
    hosts: &[String],
    recipients: &Value,
    item_id: Option<&str>,
) -> Result<Value> {
    let me = client.device_key();
    let my_pub = me.public();
    let my_id = my_pub.to_string();
    let my_x_wing = cipher::x_wing(me);
    let allowed = client.network_devices().await?;

    let mut device_list: Vec<(PublicKey, String)> = vec![(my_pub, my_x_wing)];
    for entry in recipients["devices"].as_array().into_iter().flatten() {
        let (Some(id), Some(x_wing)) = (entry["id"].as_str(), entry["x_wing"].as_str()) else { continue };
        if id.eq_ignore_ascii_case(&my_id) {
            continue;
        }
        if let Some(allowed) = &allowed
            && !allowed.iter().any(|d| d.eq_ignore_ascii_case(id))
        {
            continue;
        }
        let Ok(pk) = id.parse::<PublicKey>() else { continue };
        if cipher::x_wing_of(&pk, x_wing).is_ok() {
            device_list.push((pk, x_wing.to_owned()));
        }
    }

    let recovery_owned: Option<(PublicKey, String)> = (|| {
        let rec = recipients.get("recovery")?;
        let (signer_str, x_wing) = (rec["signer"].as_str()?, rec["x_wing"].as_str()?);
        let signer_pk: PublicKey = signer_str.parse().ok()?;
        cipher::x_wing_of_owner(&signer_pk, x_wing).ok()?;
        Some((signer_pk, x_wing.to_owned()))
    })();

    let device_refs: Vec<(PublicKey, &str)> = device_list.iter().map(|(pk, xw)| (*pk, xw.as_str())).collect();
    let recovery_ref = recovery_owned.as_ref().map(|(pk, xw)| (pk, xw.as_str()));
    let plaintext = serde_json::to_vec(&json!({ "value": value, "hosts": hosts }))?;
    let (ct, slots) = cipher::vault_device_seal(artifact, field, &plaintext, &device_refs, recovery_ref)?;
    let length = value.chars().count();
    let sha256 = HEXLOWER.encode(&Sha256::digest(value.as_bytes())[..4]);
    let mut env = json!({
        "v": 1,
        "tier": "device",
        "length": length,
        "sha256": sha256,
        "ct": ct,
        "slots": slots,
    });
    if let Some(id) = item_id {
        env["id"] = id.into();
    }
    Ok(env)
}

/// Opens a device-tier Vault ciphertext envelope locally using this device's key (or the owner's recovery key if present).
/// Returns `(value, hosts)`.
pub async fn open_vault_device_value(
    client: &Client,
    subject: Option<&str>,
    artifact: &str,
    field: &str,
    envelope_raw: &str,
) -> Result<(String, Vec<String>)> {
    let parsed: Value = serde_json::from_str(envelope_raw).context("device-tier secret is not a valid JSON envelope")?;
    let ct = parsed["ct"].as_str().context("device-tier envelope missing ct")?;
    let slots_obj = parsed["slots"].as_object().context("device-tier envelope missing slots")?;
    let slots: BTreeMap<String, String> = slots_obj
        .iter()
        .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned())))
        .collect();
    let my_id = client.device_key().public().to_string();
    let owner = if slots.contains_key(&my_id) {
        None
    } else if slots.contains_key("recovery") {
        owner_key_of(client, subject).await.ok().map(|(k, _)| k)
    } else {
        None
    };
    let plain = cipher::vault_device_open(client.device_key(), owner.as_ref(), artifact, field, ct, &slots)?;
    let decoded: Value = serde_json::from_slice(&plain).context("decrypted Vault payload is not JSON")?;
    let value = decoded["value"].as_str().context("decrypted Vault payload missing value")?.to_owned();
    let hosts = decoded["hosts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    Ok((value, hosts))
}

/// Resolves `vault-edge` for `vault_set` (and `vault_answer`): seals device-tier secrets locally to the person's devices
/// + optional recovery key, and seals cloud-tier or non-secret fields to the edge as before.
async fn vault_edge(client: &Client, inputs: &Map<String, Value>, typed: &str, subject: Option<&str>) -> Result<String> {
    if inputs.get("secret").and_then(Value::as_bool) == Some(false) {
        return client.sealed_for_edge("one/edge/1", typed.as_bytes()).await;
    }
    let Some(item) = inputs.get("item").and_then(Value::as_str) else {
        // `vault_answer` (no `item` field in inputs): agent/app requests default to cloud tier unless already device-sealed.
        return client.sealed_for_edge("one/edge/1", typed.as_bytes()).await;
    };
    let field = inputs.get("field").and_then(Value::as_str).unwrap_or_default();
    let mut rec_args = Map::new();
    rec_args.insert("item".into(), item.into());
    if let Some(hosts) = inputs.get("hosts") {
        rec_args.insert("hosts".into(), hosts.clone());
    }
    if let Some(tier) = inputs.get("tier") {
        rec_args.insert("tier".into(), tier.clone());
    }
    let Ok(recipients) = tool_for(client, "vault_recipients", Value::Object(rec_args), subject).await else {
        return client.sealed_for_edge("one/edge/1", typed.as_bytes()).await;
    };
    if recipients["tier"].as_str() != Some("device") {
        return client.sealed_for_edge("one/edge/1", typed.as_bytes()).await;
    }
    let owner = recipients["subject"].as_str().context("vault_recipients missing subject")?;
    let item_id = match recipients["item"]["id"].as_str() {
        Some(existing) => existing.to_owned(),
        None => {
            let random = cipher::owner();
            BASE64URL_NOPAD.encode(&random.as_slice()[..9])
        }
    };
    let artifact = format!("{owner}/made/vault/{item_id}");
    let hosts: Vec<String> = recipients["hosts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    let envelope = seal_vault_device_value(client, &artifact, field, typed, &hosts, &recipients, Some(&item_id)).await?;
    Ok(envelope.to_string())
}

/// Keeps `key`, `owner`'s, encrypted to this device with its own X-Wing key, as `store` keeps what a passkey encrypted,
/// over what it held: only if it's that person's key, by its `check`.
async fn held(client: &Client, key: &Key, owner: &str, name: &str, check: &str, subject: Option<&str>) -> Result<()> {
    let me = client.device_key();
    let slot = cipher::seal(&me.public(), &cipher::x_wing(me), &cipher::for_device(owner, &me.public().to_string()), key.as_slice())?;
    let device = json!({"key": me.public().to_string(), "name": name, "check": check, "slot": BASE64.encode(&slot)});
    tool_for(client, "encryption_store", json!({"device": device}), subject).await.map(drop)
}

/// The owner's key, encrypted to the one passkey the input `passkey` names, which its person allowed, as the app's
/// tool an input names (`passkeys`) lists it with a `public_key`: by its credential ID, with the key it was encrypted
/// to. Whoever uses a passkey it's encrypted to has the key, so it's never encrypted to one nobody named.
async fn passkey_keys(
    client: &Client,
    app: &str,
    says: &Value,
    inputs: &Map<String, Value>,
    subject: Option<&str>,
) -> Result<String> {
    let named = inputs.get("passkey").and_then(Value::as_str).context("say which passkey your person allowed")?;
    let tool = says["passkeys"].as_str().context("the input doesn't say which tool lists the passkeys")?;
    let listed = tool_for(client, &format!("{app}_{tool}"), json!({}), subject).await?;
    let passkey = listed["passkeys"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|passkey| passkey["id"] == named)
        .context("that isn't one of your passkeys")?;
    let (Some(credential), Some(public_key)) = (passkey["credential"].as_str(), passkey["public_key"].as_str()) else {
        bail!("That passkey hasn't said yet whether it can unlock your key. Use it once to sign in.")
    };
    // Its person checked the code the sign-in page showed them is this key's, so nobody else's is put in its place.
    if inputs.get("code").and_then(Value::as_str) != Some(code(public_key).as_str()) {
        bail!("That isn't the code of the passkey your person checked, so your key wasn't encrypted to it. Set it up again, and check its code.")
    }
    let to = data_encoding::HEXLOWER.decode(public_key.as_bytes()).context("That passkey can't unlock your key on a new device.")?;
    let (key, owner) = owner_key_of(client, subject).await?;
    let about = format!("one/encryption/1/passkey\n{owner}\n{credential}");
    // A passkey whose PRF output last derived an X25519 key, as before X-Wing, is encrypted to with that, and the
    // sign-in page encrypts it again with X-Wing the next time it's used (`rewrapped` in apps/sign-in/edge/page/page.tsx).
    let sealed = if to.len() == 32 { cipher::seal_x25519_to(&to, &about, key.as_slice())? } else { cipher::seal_to(&to, &about, key.as_slice())? };
    Ok(json!({credential: {"prf_key": public_key, "key": BASE64.encode(&sealed)}}).to_string())
}

/// The owner's key, encrypted to the device the input `device` names by its key, which its person let in by scanning the
/// QR code it showed, where its key is (`apps/sign-in/client/let-in.tsx`): as a passkey's PRF output does it on the
/// sign-in page, and Signal's and 1Password's device linking do, so nothing that carries it can read it. Whoever holds
/// that device's key has the owner's, so it's only ever encrypted to a device its person named.
async fn device_key(client: &Client, inputs: &Map<String, Value>, subject: Option<&str>) -> Result<String> {
    let device = inputs.get("device").and_then(Value::as_str).context("say which device your person let in")?;
    let to: PublicKey = device.parse().context("that isn't a device's key")?;
    // It published it with its code, signed by the key its code carries, which is checked as it's encrypted to.
    let x_wing = inputs.get("x_wing").and_then(Value::as_str).context("That device's app is too old to hold your key. Update it, then scan its code again.")?;
    // Where this device's camera read a code that carries a key, that's the key, whatever the page says: the page is the
    // network's, and a key it names that the camera never read is one it chose.
    if let Some(scanned) = client::scanned::key() {
        if scanned != to.to_string() {
            bail!("That isn't the device whose code you scanned. Scan its code again.");
        }
    }
    let (key, owner) = owner_key_of(client, subject).await?;
    let sealed = cipher::seal(&to, x_wing, &cipher::for_device(&owner, &to.to_string()), key.as_slice())?;
    client::scanned::used();
    Ok(json!({"check": cipher::check(&key), "slot": BASE64.encode(&sealed)}).to_string())
}

/// A passkey's key, as its person checks it's the one they used, as Signal's safety numbers are: 20 digits in fours
/// of five from its SHA-256, the same the sign-in page shows (`apps/sign-in/client/passkey.ts`).
fn code(key: &str) -> String {
    use sha2::Digest;
    let hash = sha2::Sha256::digest(format!("one/passkey/1/code\n{key}").as_bytes());
    let number = hash[..9].iter().fold(0u128, |number, &byte| (number << 8) | u128::from(byte)) % 10u128.pow(20);
    let digits = format!("{number:020}");
    digits.as_bytes().chunks(5).map(|chunk| std::str::from_utf8(chunk).expect("digits")).collect::<Vec<_>>().join(" ")
}

/// The recovery key of `subject`, or of whoever this client asks for: a person, or a group or the network they own.
/// It's their key as a person writes it down. Only a device that holds the key gives it, and only its window
/// asks: no command or tool answers with one.
pub async fn recovery_key(client: &Client, subject: Option<&str>) -> Result<String> {
    Ok(cipher::recovery(&owner_key_of(client, subject).await?.0))
}

/// Lets this device hold the key of `subject`, or of whoever this client asks for, with the recovery key its person
/// typed in its window: it's encrypted to this device here, as a passkey's is on the sign-in page, and kept with
/// `store`, which keeps it only if it's that person's key.
pub async fn recover(client: &Client, recovery_key: &str, subject: Option<&str>) -> Result<()> {
    let holds = tool_for(client, HOLDS, json!({}), subject).await?;
    let owner = holds["owner"].as_str().unwrap_or_default();
    let Some(check) = holds["check"].as_str() else { bail!("There's no key to recover: nothing of yours is encrypted yet.") };
    let key = cipher::recovered(recovery_key)?;
    if cipher::check(&key) != check {
        bail!("That isn't your recovery key. Check it against what you wrote down.")
    }
    held(client, &key, owner, &client::name(), check, subject).await
}
