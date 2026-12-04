//! What only a device does, which the crate's doc says. A server's NIF is built without it.

use std::sync::{Arc, OnceLock, Weak};

use anyhow::{Context, Result, bail};
use client::{Client, DeviceTools, Input, InputResolver};
use data_encoding::{BASE64, HEXLOWER};
use futures_util::future::BoxFuture;
use iroh_base::PublicKey;
use serde_json::{Map, Value, json};

use crate::cipher::{self, Key};

/// The encryption app's tool that says what a device holds of its owner's key.
const HOLDS: &str = "encryption_key";

/// What this fills in of a tool's inputs, which a client hands every call it makes (`client::InputResolver`).
pub struct Encrypts;

impl InputResolver for Encrypts {
    fn formats(&self) -> &'static [&'static str] {
        &["secret", "passkey-keys", "device-key"]
    }

    fn resolve<'a>(&'a self, client: &'a Client, input: Input<'a>) -> BoxFuture<'a, Result<Option<String>>> {
        Box::pin(async move {
            let Input { app, format, says, typed, inputs, subject } = input;
            let filled = match (format, typed) {
                ("secret", Some(text)) => secret(client, app, says, text, subject).await?,
                ("passkey-keys", None) => passkey_keys(client, app, says, inputs, subject).await?,
                ("device-key", None) => device_key(client, inputs, subject).await?,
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

/// Calls a tool as the device's own check (`_meta.background`), which neither wakes the network's sleeping fallback
/// server nor keeps it awake, and gives what it answered.
async fn background(client: &Client, name: &str, inputs: Value) -> Result<Value> {
    asked(client, json!({"name": name, "arguments": inputs, "_meta": {"background": true}})).await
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

/// The key `holds` (what `encryption_key` answered) is of, opened from this device's copy of it, with whose it is.
async fn opened(client: &Client, holds: &Value, subject: Option<&str>) -> Result<(Key, String)> {
    let (owner, me) =
        (holds["owner"].as_str().unwrap_or_default().to_owned(), client.device_key().public().to_string());
    let Some(slot) = holds["slot"].as_str() else {
        bail!("This device isn't trusted yet. Approve it from a trusted device, or with your recovery key.")
    };
    let slot = BASE64.decode(slot.as_bytes()).context("that isn't a key for this device")?;
    let key = cipher::key(&cipher::open(client.device_key(), &cipher::for_device(&owner, &me), &slot)?)?;
    if !cipher::is_x_wing(&slot) {
        let name = holds["devices"].as_array().into_iter().flatten().find(|device| device["device"] == me.as_str());
        let name = name.and_then(|device| device["name"].as_str()).map_or_else(client::name, str::to_owned);
        held(client, &key, &owner, &name, holds["check"].as_str().unwrap_or_default(), subject).await?;
    }
    Ok((key, owner))
}

/// What a server acting for this device's person asks it (`encryption_servers`, `Encryption.from_device/2`) for a call
/// of theirs that reads what they encrypted, which no server it acts for holds the keys of: to hand the keys of what's
/// encrypted for its person to the servers that act for them and are waiting for them, as their passkey does on the
/// sign-in page. It also does that every `HAND_OVER` by itself while its app runs, so a new encrypted artifact, or a
/// server new to their list, reaches its servers with no step of theirs (`set`).
#[derive(Default)]
pub struct Servers(OnceLock<Weak<Client>>);

/// How often a device hands its person's keys over by itself. It's the device's own clock, not a server's ask: a
/// server that could ask for it whenever it liked, as a grant would let it, could have it handed to any server a
/// hacked one listed.
const HAND_OVER: std::time::Duration = std::time::Duration::from_secs(600);

impl Servers {
    /// Answers with `client` from now on, and hands over every `HAND_OVER` for as long as it's open.
    pub fn set(&self, client: &Arc<Client>) {
        let _ = self.0.set(Arc::downgrade(client));
        let client = Arc::downgrade(client);
        tokio::spawn(async move {
            let mut every = tokio::time::interval(HAND_OVER);
            loop {
                every.tick().await;
                let Some(client) = client.upgrade() else { return };
                if let Err(why) = to_servers(&client).await {
                    client.report(json!({"name": "one.encryption.hand_over", "error": format!("{why:#}")}));
                }
            }
        });
    }
}

impl DeviceTools for Servers {
    fn app(&self) -> &'static str {
        "encryption"
    }

    /// A device hands its person's keys to the servers on its network's list that wait for them, sealed to each, as any
    /// call of its person's that reads what they encrypted asks.
    fn allows(&self, _tool: &str, _arguments: &serde_json::Value, _call: &client::signed::Call) -> bool {
        true
    }

    fn call<'a>(&'a self, tool: &'a str, _arguments: Value) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            if tool != "servers" {
                bail!("Encryption has no tool {tool} on a device")
            }
            let client = self.0.get().and_then(Weak::upgrade).context("this device's app hasn't opened its client yet")?;
            let answer = to_servers(&client).await?;
            Ok(json!({"content": [{"type": "text", "text": answer.to_string()}], "structuredContent": answer}))
        })
    }
}

/// Hands the keys of what's encrypted for this device's person to the servers that act for them and are waiting for
/// them, and takes them from any that hold them and no longer do, in one `encryption_store`, as the sign-in page's
/// `handOver` does with a passkey (`apps/sign-in/edge/page/page.tsx`). Only servers the network's edge lists as its own
/// (`network`), whatever a server says, and that published an X-Wing key, are handed any. Gives the artifacts it handed over. A device that doesn't hold its person's key hands nothing.
/// It asks in the background: every `HAND_OVER` is the device's own clock, and a server asks it only during a call of its
/// person's, which kept the server awake already (PTC, 5 Dec: three of a person's devices, each every 10 minutes, kept
/// its server up all night).
pub async fn to_servers(client: &Client) -> Result<Value> {
    let holds = background(client, HOLDS, json!({})).await?;
    if holds["slot"].is_null() {
        return Ok(json!({"artifacts": []}));
    }
    let (key, _owner) = opened(client, &holds, None).await?;
    let network = network(client).await?;
    let mut artifacts = Vec::new();
    for standing in holds["access"].as_array().into_iter().flatten() {
        let listed = |what: &str| standing[what].as_array().cloned().unwrap_or_default();
        let (servers, missing, extra) = (listed("servers"), listed("missing"), listed("extra"));
        if missing.is_empty() && extra.is_empty() {
            continue;
        }
        let should = should(&servers, &missing, &extra, network.as_deref());
        if should.is_empty() {
            continue;
        }
        let artifact = standing["artifact"].as_str().context("the network didn't name the artifact")?;
        let was = standing["epoch"].as_u64().and_then(|epoch| u32::try_from(epoch).ok()).context("the network didn't say the artifact's epoch")?;
        artifacts.push(for_servers(&key, artifact, was, &should)?);
    }
    let handed: Vec<Value> = artifacts.iter().map(|artifact| artifact["artifact"].clone()).collect();
    if !artifacts.is_empty() {
        background(client, "encryption_store", json!({"artifacts": artifacts})).await?;
    }
    Ok(json!({"artifacts": handed}))
}

/// Which servers an artifact's keys are handed to, of what a server said of it (`encryption_key`'s `access`): those that
/// hold them and those `missing` them, but the `extra` ones that shouldn't, and only those the network's edge lists as
/// its own (`network`, none in a network being built) that published an X-Wing key. Whatever a server says, nothing
/// goes to a server that isn't on the edge's list. Checked with a hacked server as the opponent by `checks/hand_over.rs`.
pub fn should<'a>(servers: &'a [Value], missing: &'a [Value], extra: &[Value], network: Option<&[String]>) -> Vec<&'a Value> {
    servers
        .iter()
        .chain(missing)
        .filter(|server| server["x_wing"].is_string())
        .filter(|server| network.is_none_or(|network| network.iter().any(|own| server["key"] == own.as_str())))
        .filter(|server| !extra.iter().any(|other| other["key"] == server["key"]))
        .collect()
}

/// An artifact's keys for every epoch up to the one after `was`, each encrypted to one of `servers`, by the X-Wing key
/// it published, with its owner's signature of which servers they are, as the encryption app's `store` takes them:
/// the sign-in page's `forServers` (`apps/sign-in/client/passkey.ts`).
fn for_servers(owner: &Key, artifact: &str, was: u32, servers: &[&Value]) -> Result<Value> {
    let epoch = was + 1;
    let keys = cipher::joined(&cipher::artifact(owner, artifact, epoch));
    let mut slots = Map::new();
    let mut keys_of = Vec::new();
    for server in servers {
        let (Some(to), Some(x_wing)) = (server["key"].as_str(), server["x_wing"].as_str()) else { continue };
        let public: PublicKey = to.parse().context("that isn't a server's key")?;
        slots.insert(to.to_owned(), BASE64.encode(&cipher::seal(&public, x_wing, &cipher::for_server(artifact, to), &keys)?).into());
        keys_of.push(to);
    }
    keys_of.sort_unstable();
    let signer = cipher::signer(owner);
    let list = format!("one/encryption/1/servers\n{artifact}\n{epoch}\n{}", keys_of.join("\n"));
    Ok(json!({
        "artifact": artifact,
        "epoch": epoch,
        "was": was,
        "slots": slots,
        "signature": HEXLOWER.encode(&signer.sign(list.as_bytes()).to_bytes()),
        "signer": HEXLOWER.encode(signer.public().as_bytes()),
    }))
}

/// Encrypts this device's own copy of its person's key again with X-Wing, where it's kept encrypted with X25519, as
/// before X-Wing, in its place: as the app starts, so a device that holds the key needs no step of its person's.
pub async fn rewrap(client: &Client) -> Result<()> {
    let holds = tool_for(client, HOLDS, json!({}), None).await?;
    let slot = holds["slot"].as_str().and_then(|slot| BASE64.decode(slot.as_bytes()).ok());
    if slot.is_some_and(|slot| !cipher::is_x_wing(&slot)) {
        owner_key_of(client, None).await?;
    }
    Ok(())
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
/// tool an input names (`passkeys`) lists it with a `prf_key`: by its credential ID, with the key it was encrypted to.
/// Whoever uses a passkey it's encrypted to has the key, so it's never encrypted to one nobody named.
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
    let (Some(credential), Some(prf_key)) = (passkey["credential"].as_str(), passkey["prf_key"].as_str()) else {
        bail!("That passkey hasn't said yet whether it can unlock your key. Use it once to sign in.")
    };
    // Its person checked the code the sign-in page showed them is this key's, so nobody else's is put in its place.
    if inputs.get("code").and_then(Value::as_str) != Some(code(prf_key).as_str()) {
        bail!("That isn't the code of the passkey your person checked, so your key wasn't encrypted to it. Set it up again, and check its code.")
    }
    let to = data_encoding::HEXLOWER.decode(prf_key.as_bytes()).context("That passkey can't unlock your key on a new device.")?;
    let (key, owner) = owner_key_of(client, subject).await?;
    let about = format!("one/encryption/1/passkey\n{owner}\n{credential}");
    // A passkey whose PRF output last derived an X25519 key, as before X-Wing, is encrypted to with that, and the
    // sign-in page encrypts it again with X-Wing the next time it's used (`rewrapped` in apps/sign-in/edge/page/page.tsx).
    let sealed = if to.len() == 32 { cipher::seal_x25519_to(&to, &about, key.as_slice())? } else { cipher::seal_to(&to, &about, key.as_slice())? };
    Ok(json!({credential: {"prf_key": prf_key, "key": BASE64.encode(&sealed)}}).to_string())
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
