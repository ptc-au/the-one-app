// @pure
//! Whether this device does what a server asks of it: a tool of the device's own (`DeviceTools`), which a server asks
//! only because its person asked for something. Each tool call a device makes is signed with its key (`Call`), and a
//! server passes that on with what it asks a device for it; the device does it only where one of its person's own apps
//! signed it, as the network's edge lists them (`Theirs`, which no server can change), recently (`FRESH`), for what it
//! asks (`asks_for`, or the app's own rule), and only the first time (`Verdict::Asked`'s claim). A server holds none of those keys, so a
//! hacked one can hold up, drop or pass on what its person asked, and forge or replay nothing. What a server does with
//! nobody asking at that moment, as a scheduled job does, needs a grant its person made for it instead (`Grant`).
//! Checked with a hacked server as the opponent in every interleaving by `checks/signed.rs`.
use std::collections::BTreeSet;

use serde::Deserialize;
use serde_json::{Map, Value};

/// How far from this device's clock a call may say it was made, in ms, either way: as far as the edge takes a signed
/// ask's clock to be off by (`core/edge/ask.ts`).
pub const FRESH: u64 = 15 * 60_000;

/// What a device signs before a call it makes, so the signature can't be taken for any other it makes (`one/ask/1`).
pub const SIGNED: &str = "one/signed/1\n";

/// A tool call, as its device signed it: its name as the network names its tools (`remote-shell_run`), its arguments,
/// when it was made (ms since 1970, by its device's clock) and a nonce that's its own. One the network's edge signed
/// for a browser or an assistant, which hold no key, says whose that is (`who`, `users/<name>`).
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Call {
    pub name: String,
    #[serde(default)]
    pub arguments: Value,
    pub at: u64,
    pub nonce: String,
    #[serde(default)]
    pub who: Option<String>,
}

/// What a request a server passed on says of who asked for it.
#[derive(Clone, Debug)]
pub enum Asked {
    /// Nothing: a server from before it passed calls on, or one that dropped it.
    Unsigned,
    /// A signature that isn't its key's over what it says, or over what isn't a call.
    Forged,
    /// A call that the device whose key is `by` signed.
    Signed { by: String, call: Call },
}

/// A standing permission a person made for their server's own work on one of their devices: `tool` (`load_now`), on the
/// device whose key is `device`, with each of `arguments` as it says, whatever else it's asked with.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Grant {
    pub id: String,
    pub device: String,
    pub tool: String,
    #[serde(default)]
    pub arguments: Map<String, Value>,
}

/// This device's person (`users/<name>`), their own apps, by their keys, the grants they made, and the network's servers
/// their keys are handed to, as the network's edge lists them, with the key it signs the calls of their browsers and
/// assistants with (`edge`).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct Theirs {
    #[serde(default)]
    pub who: String,
    pub devices: BTreeSet<String>,
    #[serde(default)]
    pub edge: Option<String>,
    #[serde(default)]
    pub grants: Vec<Grant>,
    /// The network's servers their keys are handed to, which only its owners put on the list the edge keeps
    /// (`add_server`). None from an edge from before it listed them.
    #[serde(default)]
    pub servers: Option<Vec<String>>,
    /// The edge's X-Wing key, signed by its own (`edge`), which a device encrypts what's for the edge to by way of a
    /// server (`client::resolve`'s `edge`). None from an edge from before it had one.
    #[serde(default)]
    pub x_wing: Option<String>,
}

/// The app a call is of, as the network names its tools (`<app>_<tool>`): `imessage` for `imessage_search`.
pub fn app(call: &Call) -> Option<&str> {
    call.name.split_once('_').map(|(app, _)| app)
}

/// Why a request was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Refused {
    /// Its signature isn't its signer's.
    Forged,
    /// It was signed by a device that isn't one of its person's.
    NotTheirs,
    /// It says it was signed more than `FRESH` from now.
    Stale,
    /// It was done before.
    Replayed,
    /// What was signed isn't what it asks.
    NotAsked,
    /// It says nobody asked for it, and no grant covers it.
    Unsigned,
    /// The network's edge hasn't said who this device's person's devices are, so nothing says who asked.
    Unlisted,
}

impl Refused {
    /// Why, as the device says it to whoever asked.
    pub fn why(self) -> &'static str {
        match self {
            Self::Forged => "its signature isn't its device's",
            Self::NotTheirs => "it wasn't signed by one of this device's person's own devices",
            Self::Stale => "it was signed too long ago",
            Self::Replayed => "it was done once already",
            Self::NotAsked => "it isn't what its person asked for",
            Self::Unsigned => "nobody asked for it, and no grant of its person's covers it",
            Self::Unlisted => "the network's edge hasn't said whose devices may ask it",
        }
    }
}

/// What the device does with a request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// Does it, as the device whose key is `by` asked, once it has claimed `claim`, which only one request may: the
    /// device that signed it, its nonce, the tool and what it's asked with (one call may ask for several), kept until
    /// it's stale (`FRESH`), in what every run of the device shares. A claim that was made already is that request done
    /// before (`Refused::Replayed`).
    Asked { by: String, claim: String },
    /// Does it: the grant whose id it is covers it.
    Granted(String),
    /// Does it, whoever asked: `<app>_about`, which only says what the device is and does nothing, as a server asks
    /// each of its person's devices to know which it may ask, with nobody asking as often as with someone.
    About,
    Refused(Refused),
}

/// Whether `call` asks this device for its tool `tool` (`<app>_<tool>`) with `arguments`: it's a call of that tool,
/// and each of the arguments the device is asked with is what it was called with. `by` is who a server says asked,
/// which the device logs and doesn't believe. The rule an app's tools of the device's own go by where they're asked
/// with what they were called with; one whose server asks them for something else says what it allows itself
/// (`DeviceTools::allows`).
pub fn asks_for(tool: &str, arguments: &Value, call: &Call) -> bool {
    call.name == tool
        && arguments.as_object().is_none_or(|asked| {
            asked.iter().filter(|(key, _)| !matches!(key.as_str(), "by" | "_meta")).all(|(key, value)| call.arguments.get(key) == Some(value))
        })
}

/// Whether `call` is of one of `apps`' tools: the rule of an app whose server asks its tools of the device's own for
/// what it makes of a call of its own, which the device can't check against it (Computer Use's, Chrome's), so a call of
/// its own is all it holds a request to, done once as any is.
pub fn of(apps: &[&str], call: &Call) -> bool {
    call.name.split_once('_').is_some_and(|(app, _)| apps.contains(&app))
}

/// What a device is asked with, as a claim names it: but who a server says asked, which a device doesn't believe
/// (`asks_for`), with its keys in order, as `serde_json` keeps them.
fn claimed(arguments: &Value) -> String {
    match arguments.as_object() {
        Some(asked) => Value::Object(asked.iter().filter(|(key, _)| !matches!(key.as_str(), "by" | "_meta")).map(|(key, value)| (key.clone(), value.clone())).collect()).to_string(),
        None => arguments.to_string(),
    }
}

/// Whether `grant` covers this device (`me`) being asked `tool` with `arguments`.
fn covers(grant: &Grant, me: &str, tool: &str, arguments: &Value) -> bool {
    grant.device == me && grant.tool == tool && grant.arguments.iter().all(|(key, value)| arguments.get(key) == Some(value))
}

/// What the device whose key is `me` does with being asked `tool` with `arguments`, `now` by its clock, for whoever
/// `asked` says, its person's apps and grants being `theirs`, as the network's edge listed them, if it has; `allows`
/// says whether the app whose tool it is allows a signed call that asks for it (`asks_for`, or the app's own rule).
pub fn decide(now: u64, me: &str, theirs: Option<&Theirs>, tool: &str, arguments: &Value, asked: &Asked, allows: bool) -> Verdict {
    if tool.ends_with("_about") {
        return Verdict::About;
    }
    let Some(theirs) = theirs else {
        return Verdict::Refused(Refused::Unlisted);
    };
    let refused = match asked {
        Asked::Unsigned => Refused::Unsigned,
        Asked::Forged => Refused::Forged,
        Asked::Signed { by, call } => {
            let edge = theirs.edge.as_ref() == Some(by);
            if !(theirs.devices.contains(by) || edge && call.who.as_ref() == Some(&theirs.who)) {
                Refused::NotTheirs
            } else if call.at.abs_diff(now) > FRESH {
                Refused::Stale
            } else if allows {
                return Verdict::Asked { by: by.clone(), claim: format!("{by} {} {tool} {}", call.nonce, claimed(arguments)) };
            } else {
                Refused::NotAsked
            }
        }
    };
    // A grant lets its server do what it covers whoever asks, so it's what's said whatever else is.
    match theirs.grants.iter().find(|grant| covers(grant, me, tool, arguments)) {
        Some(grant) => Verdict::Granted(grant.id.clone()),
        None => Verdict::Refused(refused),
    }
}

/// What a request's `_meta["one/signed"]` says of who asked for it, `verified` saying whether a signature (hex) is a key's
/// (hex) over a message: `{by, payload, signature}`, `payload` being the call's JSON as it was signed.
pub fn asked(signed: &Value, verified: impl Fn(&str, &str, &str) -> bool) -> Asked {
    if signed.is_null() {
        return Asked::Unsigned;
    }
    let (Some(by), Some(payload), Some(signature)) = (signed["by"].as_str(), signed["payload"].as_str(), signed["signature"].as_str()) else {
        return Asked::Forged;
    };
    if !verified(by, &format!("{SIGNED}{payload}"), signature) {
        return Asked::Forged;
    }
    match serde_json::from_str::<Call>(payload) {
        Ok(call) => Asked::Signed { by: by.to_owned(), call },
        Err(_) => Asked::Forged,
    }
}
