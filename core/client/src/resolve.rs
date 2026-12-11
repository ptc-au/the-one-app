//! What a device fills in of a tool's inputs. A tool says which of its inputs a device fills in, by the input's
//! `format` in the tool's schema, and whatever calls the tool through this client (an app, the CLI, an agent over
//! MCP) gets them filled in the same way. One Core fills in `device` and `device-name`, this device's key and its
//! name, where none is given. Every other format is filled in by the native code of an app the program ships
//! with, an `InputResolver` it hands `Client::open`. It also fills in `edge`: what was given, encrypted to the
//! network's edge, which the server the call goes to passes on and can neither read nor change; for an object input
//! whose `additionalProperties` are of that format, each of its values.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use anyhow::Result;
use futures_util::future::BoxFuture;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::{Changed, Client};

/// What an app's native code fills in on this device: inputs of the formats it names.
pub trait InputResolver: Send + Sync {
    /// The formats it fills in, in the order it does.
    fn formats(&self) -> &'static [&'static str];

    /// What it fills in for `input`, or nothing, which leaves it as it is.
    fn resolve<'a>(&'a self, client: &'a Client, input: Input<'a>) -> BoxFuture<'a, Result<Option<String>>>;
}

/// One input to fill in, of a call of a tool of `app`: its `format`, what its schema `says`, what was given for
/// it (`typed`), the call's other inputs, and whoever the call is for (`subject`), if it says.
pub struct Input<'a> {
    pub app: &'a str,
    pub format: &'a str,
    pub says: &'a Value,
    pub typed: Option<&'a str>,
    pub inputs: &'a Map<String, Value>,
    pub subject: Option<&'a str>,
}

/// What One Core fills in itself, first: an input that's for a device, as a key for one is, is filled in after it.
const OWN: [&str; 3] = ["device", "device-name", "edge"];

/// Direct device-to-device routing metadata emitted in `tools/list` under `_meta["one/device"]`.
#[derive(Clone, Debug, Deserialize)]
pub(crate) struct DeviceRoute {
    pub(crate) app: String,
    #[serde(default)]
    pub(crate) code: String,
    #[serde(default)]
    pub(crate) arg: Option<String>,
    #[serde(default)]
    pub(crate) prefix: Option<String>,
    #[serde(default)]
    pub(crate) os: Vec<String>,
    #[serde(default)]
    pub(crate) except: Vec<String>,
    #[serde(default)]
    pub(crate) required: bool,
    #[serde(default)]
    pub(crate) export: Option<Value>,
    #[serde(default)]
    pub(crate) tool: Option<String>,
    #[serde(default)]
    pub(crate) with: Map<String, Value>,
    #[serde(default)]
    pub(crate) from: Option<String>,
    #[serde(default)]
    pub(crate) key: Option<String>,
    #[serde(default, rename = "deviceField")]
    pub(crate) device_field: Option<String>,
}

/// Dynamic route learned from another tool's response (e.g. `chrome_open` -> `(app, key, deviceField)`).
#[derive(Clone, Debug)]
pub(crate) struct RouteLearner {
    pub(crate) app: String,
    pub(crate) key: String,
    pub(crate) device_field: String,
}

/// What a client knows of the tools a server listed: the inputs a device fills in, by their tool's name, each with
/// its name and what its schema says of it, the tools that only read, and direct device routing metadata.
#[derive(Default)]
pub(crate) struct Listed {
    fills: HashMap<String, Vec<(String, Value)>>,
    reads: HashSet<String>,
    /// Each app's tool's app, as its listing says (`_meta.app`): One Core's own have none.
    apps: HashMap<String, String>,
    /// The tools an app's tool says it changes, by its name (`_meta.changes`): those of its app it leaves it out for are all.
    changes: HashMap<String, Vec<String>>,
    /// Tools that run directly on a target device (`_meta["one/device"]`), keyed by MCP tool name.
    pub(crate) direct: HashMap<String, DeviceRoute>,
    /// Tools whose response establishes a dynamic route (`from` -> learners), e.g. `chrome_open`.
    pub(crate) learners: HashMap<String, Vec<RouteLearner>>,
}

/// The methods that only read, besides a tool that says it does.
pub(crate) const READS: [&str; 6] = ["tools/list", "resources/list", "resources/read", "events/poll", "events/list", "ping"];

/// Whether an input is an object whose every value is encrypted to the network's edge, as a Vault request's secrets are.
fn sealed_each(input: &Value) -> bool {
    input["additionalProperties"]["format"] == "edge"
}

/// What a client knows of the tools a server listed, as it fills in their inputs of the `formats` it does, in their
/// order.
pub(crate) fn listed(listed: &Value, formats: &[&str]) -> Listed {
    let tools = listed["tools"].as_array().map(Vec::as_slice).unwrap_or_default();
    let filled = |tool: &Value| {
        let inputs = tool["inputSchema"]["properties"].as_object()?;
        let mut fills: Vec<(String, Value)> = inputs
            .iter()
            .filter(|(_, input)| formats.iter().any(|format| input["format"] == *format) || sealed_each(input))
            .map(|(name, input)| (name.clone(), input.clone()))
            .collect();
        fills.sort_by_key(|(_, input)| formats.iter().position(|format| input["format"] == *format));
        (!fills.is_empty()).then(|| Some((tool["name"].as_str()?.to_owned(), fills)))?
    };
    let reads = tools.iter().filter(|tool| tool["annotations"]["readOnlyHint"] == true);
    let mut direct = HashMap::new();
    let mut learners: HashMap<String, Vec<RouteLearner>> = HashMap::new();
    for tool in tools {
        let Some(name) = tool["name"].as_str() else { continue };
        let Some(raw) = tool["_meta"].get("one/device").filter(|v| v.is_object()) else { continue };
        if let Ok(route) = serde_json::from_value::<DeviceRoute>(raw.clone()) {
            if let (Some(from), Some(key), Some(device_field)) = (&route.from, &route.key, &route.device_field) {
                let list = learners.entry(from.clone()).or_default();
                if !list.iter().any(|l| l.app == route.app && l.key == *key && l.device_field == *device_field) {
                    list.push(RouteLearner { app: route.app.clone(), key: key.clone(), device_field: device_field.clone() });
                }
            }
            direct.insert(name.to_owned(), route);
        }
    }
    Listed {
        fills: tools.iter().filter_map(filled).collect(),
        reads: reads.filter_map(|tool| Some(tool["name"].as_str()?.to_owned())).collect(),
        apps: tools.iter().filter_map(|tool| Some((tool["name"].as_str()?.to_owned(), tool["_meta"]["app"].as_str()?.to_owned()))).collect(),
        changes: tools
            .iter()
            .filter_map(|tool| {
                let changes = tool["_meta"]["changes"].as_array()?;
                Some((tool["name"].as_str()?.to_owned(), changes.iter().filter_map(Value::as_str).map(str::to_owned).collect()))
            })
            .collect(),
        direct,
        learners,
    }
}

impl Client {
    /// Every format this device fills in, in the order it does: One Core's own, then each `InputResolver`'s.
    pub(crate) fn formats(&self) -> Vec<&'static str> {
        OWN.into_iter().chain(self.resolvers.iter().flat_map(|resolver| resolver.formats().iter().copied())).collect()
    }

    /// What this client knows of the tools, as a server last listed them: from memory, or from what was kept on disk
    /// (refreshed behind it once), or asked for once across concurrent callers.
    pub(crate) async fn listed(&self) -> Result<Arc<Listed>> {
        if let Some(listed) = self.listed.lock().expect("no ask panics").clone() {
            return Ok(listed);
        }
        let _listing = self.listing.lock().await;
        if let Some(listed) = self.listed.lock().expect("no ask panics").clone() {
            return Ok(listed);
        }
        let recent = self.recent("tools/list", &json!({}));
        if let Some(cached) = self.cached("tools/list", &json!({}))
            && cached["tools"].is_array()
        {
            let known = Arc::new(listed(&cached, &self.formats()));
            *self.listed.lock().expect("no ask panics") = Some(known.clone());
            drop(_listing);
            if !recent {
                self.refresh_listed();
            }
            return Ok(known);
        }
        Box::pin(self.fresh("tools/list", &json!({}), false)).await?;
        Ok(self.listed.lock().expect("no ask panics").clone().unwrap_or_default())
    }

    /// Whether the server lists a tool of this name that only reads, as an app's native code asks before it calls one.
    pub async fn lists(&self, tool: &str) -> bool {
        self.listed().await.is_ok_and(|listed| listed.reads.contains(tool))
    }

    /// Refreshes what this client knows of the tools in the background, once at a time, as a server said they changed:
    /// asked in the background (`rpc::background`), so it doesn't wake the network's sleeping Cloudflare server.
    pub fn refresh_listed(&self) {
        let Some(client) = self.me.upgrade() else { return };
        self.runtime.spawn(async move {
            let Ok(_listing) = client.listing.try_lock() else { return };
            let _ = client.fresh("tools/list", &json!({}), true).await;
        });
    }

    /// Loads the cached `tools/list` from disk into memory in the background on startup so the first tool call does not
    /// block parsing it.
    pub(crate) fn warm_listed(&self) {
        let Some(client) = self.me.upgrade() else { return };
        self.runtime.spawn(async move {
            if client.listed.lock().expect("no ask panics").is_some() {
                return;
            }
            let _listing = client.listing.lock().await;
            if client.listed.lock().expect("no ask panics").is_some() {
                return;
            }
            let formats = client.formats();
            let recent = client.recent("tools/list", &json!({}));
            let reading = client.clone();
            let loaded = tokio::task::spawn_blocking(move || {
                let cached = reading.cached("tools/list", &json!({}))?;
                cached["tools"].is_array().then(|| Arc::new(listed(&cached, &formats)))
            })
            .await
            .ok()
            .flatten();
            if let Some(known) = loaded {
                *client.listed.lock().expect("no ask panics") = Some(known);
                drop(_listing);
                if !recent {
                    client.refresh_listed();
                }
            }
        });
    }

    /// Whether `request` only reads: one of `READS`, or a call of a tool that says it does.
    pub(crate) async fn reads(&self, request: &Value) -> Result<bool> {
        Ok(match request["method"].as_str() {
            Some("tools/call") => {
                let tool = request["params"]["name"].as_str().unwrap_or_default();
                self.listed().await?.reads.contains(tool)
            }
            Some(method) => READS.contains(&method),
            None => false,
        })
    }

    /// What a write `request` may have changed, as the server's list of tools says: the tools its tool says it changes,
    /// else its app's, else anything, for One Core's own, what isn't a tool's call, or where this client can't say.
    pub(crate) async fn changed(&self, request: &Value) -> Changed {
        let Some(tool) = request["params"]["name"].as_str().filter(|_| request["method"] == "tools/call") else { return Changed::Anything };
        let Ok(listed) = self.listed().await else { return Changed::Anything };
        match (listed.changes.get(tool), listed.apps.get(tool)) {
            (Some(tools), Some(_)) => Changed::Tools(tools.clone()),
            (None, Some(app)) => Changed::App(app.clone()),
            _ => Changed::Anything,
        }
    }

    /// Fills in what this device does of a tool's inputs, if `request` calls a tool that has any.
    pub(crate) async fn resolve(&self, request: &mut Value) -> Result<()> {
        let Some(tool) = request["params"]["name"].as_str().filter(|_| request["method"] == "tools/call") else {
            return Ok(());
        };
        let (tool, listed) = (tool.to_owned(), self.listed().await?);
        let Some(fills) = listed.fills.get(&tool) else { return Ok(()) };
        let app = tool.split('_').next().unwrap_or_default();
        // What the device asks to fill these in is for whoever the call is.
        let subject = request["params"]["_meta"]["subject"].as_str().map(str::to_owned);
        let subject = subject.as_deref();
        if !request["params"]["arguments"].is_object() {
            request["params"]["arguments"] = json!({});
        }
        let inputs = request["params"]["arguments"].as_object_mut().expect("it was made one");
        for (name, says) in fills {
            if sealed_each(says) {
                let vault_resolver = if tool == "vault_answer" {
                    self.resolvers.iter().find(|resolver| resolver.formats().contains(&"vault-edge"))
                } else {
                    None
                };
                for value in inputs.get_mut(name).and_then(Value::as_object_mut).into_iter().flat_map(|given| given.values_mut()) {
                    if let Some(typed) = value.as_str() {
                        let sealed = match vault_resolver {
                            Some(resolver) => {
                                let input = Input { app, format: "vault-edge", says, typed: Some(typed), inputs: &Map::new(), subject };
                                resolver.resolve(self, input).await?.unwrap_or(self.sealed_for_edge("one/edge/1", typed.as_bytes()).await?)
                            }
                            None => self.sealed_for_edge("one/edge/1", typed.as_bytes()).await?,
                        };
                        *value = sealed.into();
                    }
                }
                continue;
            }
            let format = says["format"].as_str().unwrap_or_default();
            let typed = inputs.get(name).and_then(Value::as_str);
            let filled = match (format, typed) {
                ("device", None) => Some(self.key.public().to_string()),
                ("device-name", None) => Some(crate::name()),
                ("edge", Some(typed)) => {
                    if tool == "vault_set"
                        && let Some(resolver) = self.resolvers.iter().find(|r| r.formats().contains(&"vault-edge"))
                    {
                        let input = Input { app, format: "vault-edge", says, typed: Some(typed), inputs, subject };
                        match resolver.resolve(self, input).await? {
                            Some(val) => Some(val),
                            None => Some(self.sealed_for_edge("one/edge/1", typed.as_bytes()).await?),
                        }
                    } else {
                        Some(self.sealed_for_edge("one/edge/1", typed.as_bytes()).await?)
                    }
                }
                _ => match self.resolvers.iter().find(|resolver| resolver.formats().contains(&format)) {
                    Some(resolver) => {
                        let input = Input { app, format, says, typed, inputs, subject };
                        resolver.resolve(self, input).await?
                    }
                    None => None,
                },
            };
            if let Some(filled) = filled {
                inputs.insert(name.clone(), filled.into());
            }
        }
        Ok(())
    }
}
