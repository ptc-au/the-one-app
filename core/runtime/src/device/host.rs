//! The runtime on a person's device: it runs its apps' functions that run on a device, those placed there or that reach
//! only the device's own bindings (`crate::device`) and what it has itself (`env.FETCH`, `env.IMAGES`), in QuickJS
//! (`crate::quick`), when a server acting for its person, or the network's edge down the device's link, asks. It rides
//! the client of the program it's built into (`client::Client`: the One App, `one` on a server's machine, or
//! `serve --device`): each app's device functions are tools of the device's own (`DeviceTools`, `<app>_<function>`),
//! and a function that reaches anything of the network's is placed where that is, and handed on there (`ELSEWHERE`).
use crate::bindings::PlatformCall;
use crate::device::Device;
use crate::quick::Quick;
use anyhow::{Context, Result};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, OnceLock, RwLock};

/// Bindings that only a device provides (`one.d.ts`'s `DeviceBinding`).
const DEVICE_BINDINGS: [&str; 8] = ["INSPECTOR", "CHROME", "DESKTOP", "ACCESSIBILITY", "SHELL", "FILES", "MCP", "DEVICE"];

/// Loaded app metadata for device-side function execution.
pub struct Served {
    pub code: String,
    pub described: Value,
    pub bindings: BTreeMap<String, Vec<String>>,
}

impl Served {
    pub fn tools(&self) -> impl Iterator<Item = &Value> {
        self.described["tools"].as_array().into_iter().flatten()
    }

    pub fn on_device(&self, def: &Value) -> bool {
        def["placement"] == "device"
            || (self.uses(def).any(|b| DEVICE_BINDINGS.contains(&b))
                && self.uses(def).all(|b| DEVICE_BINDINGS.contains(&b) || b == "FETCH" || b == "IMAGES"))
    }

    fn uses(&self, def: &Value) -> impl Iterator<Item = &str> {
        let export = def["export"].as_str().unwrap_or_default();
        self.bindings.get(export).into_iter().flatten().map(String::as_str)
    }
}

pub struct OnDevice {
    pub device: Arc<Device>,
    /// The QuickJS its functions run in, started as a server first asks for one.
    quick: OnceLock<Quick>,
    /// Each app whose functions it has run, at the code it has.
    pub apps: RwLock<BTreeMap<String, Arc<Served>>>,
    /// Asking for an app's build, one at a time.
    loading: tokio::sync::Mutex<()>,
    client: OnceLock<Arc<client::Client>>,
}

impl OnDevice {
    /// The runtime on the device whose client is kept in `home`, as the program that client is of carries it: the One
    /// App, or `one` on a server's machine. `windows` are the native ones of that program, if it draws any. Nothing
    /// runs, and no QuickJS starts, until a server first asks for an app's function, whose build it then asks that
    /// server for (`one/built`), at the code the server named, as servers run it. Its program opens its client with
    /// `tools` among its own, and hands it over once it has (`opened`).
    pub fn new(home: &Path, windows: Option<Arc<dyn client::native::inspector::Windows>>) -> Result<Arc<Self>> {
        let key = client::key(&home.join("key"))?;
        let (name, folder) = (client::name(), home.join("apps"));
        let native = Arc::new(client::native::Natives::new(name.clone(), folder.clone(), windows));
        let device = Device { key, name, folder, native, programs: Default::default(), helpers: Default::default(), client: Default::default() };
        Ok(Arc::new(OnDevice {
            device: Arc::new(device),
            quick: OnceLock::new(),
            apps: RwLock::default(),
            loading: tokio::sync::Mutex::default(),
            client: OnceLock::new(),
        }))
    }

    /// What its program's client answers a server with: an app's function that runs on a device.
    pub fn tools(self: &Arc<Self>) -> Arc<dyn client::DeviceTools> {
        Arc::new(Functions(self.clone()))
    }

    /// The client its program opened with `tools`, which what its functions ask of their server goes through.
    pub fn opened(&self, client: Arc<client::Client>) {
        let _ = self.device.client.set(client.clone());
        let _ = self.client.set(client);
    }

    fn quick(&self) -> &Quick {
        self.quick.get_or_init(|| Quick::start(self.device.clone()))
    }

    /// Path for the cached `one/built` bundle on disk so an idle-evicted app reloads without a network round-trip.
    fn built_path(&self, app: &str, code: &str) -> Option<std::path::PathBuf> {
        if code.is_empty() || code.contains("..") || !code.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')) {
            return None;
        }
        Some(self.device.folder.join(app).join(format!("{code}.built.json")))
    }

    fn cache_built(&self, app: &str, built: &Value) {
        let Some(code) = built["code"].as_str() else { return };
        let Some(path) = self.built_path(app, code) else { return };
        let Some(dir) = path.parent() else { return };
        if std::fs::create_dir_all(dir).is_err() {
            return;
        }
        if let Ok(bytes) = serde_json::to_vec(built) {
            let tmp = dir.join(format!(".{code}.built.tmp"));
            if std::fs::write(&tmp, bytes).is_ok() && std::fs::rename(&tmp, &path).is_ok()
                && let Ok(entries) = std::fs::read_dir(dir)
            {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p != path && p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(".built.json")) {
                        let _ = std::fs::remove_file(p);
                    }
                }
            }
        }
    }

    /// Fetch the built bundle for `app` at `code`, preferring the on-disk copy when present.
    async fn fetch_built(&self, app: &str, code: &str) -> Result<Value, String> {
        if let Some(path) = self.built_path(app, code)
            && let Ok(bytes) = std::fs::read(&path)
            && let Ok(built) = serde_json::from_slice::<Value>(&bytes)
            && built["code"].as_str() == Some(code)
        {
            return Ok(built);
        }
        let client = self.client.get().cloned().ok_or("the device's client isn't open yet")?;
        let built = client.request("one/built", json!({ "app": app })).await.map_err(|e| format!("{e:#}"))?;
        self.cache_built(app, &built);
        Ok(built)
    }

    /// `app` at `code`: as it has it, or else as its server has it now, which it asks for and loads.
    async fn served(&self, app: &str, code: &str) -> Result<Arc<Served>, String> {
        let had = || self.apps.read().unwrap().get(app).filter(|s| s.code == code).cloned();
        if let Some(served) = had() {
            return Ok(served);
        }
        let _loading = self.loading.lock().await;
        if let Some(served) = had() {
            return Ok(served);
        }
        let built = self.fetch_built(app, code).await?;
        let served = self.load(app, &built).await.map_err(|e| format!("{app}'s build: {e:#}"))?;
        self.apps.write().unwrap().insert(app.to_string(), served.clone());
        Ok(served)
    }

    /// Reloads an idle-evicted app back into QuickJS from disk (or `one/built` if missing).
    async fn reload_quick(&self, app: &str, code: &str) -> Result<(), String> {
        let _loading = self.loading.lock().await;
        if self.quick().loaded(app).await {
            return Ok(());
        }
        let built = self.fetch_built(app, code).await?;
        let served = self.load(app, &built).await.map_err(|e| format!("{app}'s build: {e:#}"))?;
        self.apps.write().unwrap().insert(app.to_string(), served);
        Ok(())
    }

    /// Loads `app` from the build its server gave (`one/built`).
    async fn load(&self, app: &str, built: &Value) -> Result<Arc<Served>> {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD;
        let mut files = BTreeMap::new();
        for (path, bytes) in built["files"].as_object().context("no files")? {
            files.insert(path.clone(), b64.decode(bytes.as_str().unwrap_or_default())?);
        }
        let entry = built["entry"].as_str().context("no entry")?;
        let bindings: BTreeMap<String, Vec<String>> = serde_json::from_value(built["bindings"].clone())?;
        let described: Value = serde_json::from_str(&self.quick().load(app, files, entry).await?)?;
        Ok(Arc::new(Served {
            code: built["code"].as_str().unwrap_or_default().into(),
            described,
            bindings,
        }))
    }

    /// A device binding's call made from a server (`Server::on_device_op`) or the edge: `what` of `app`, as this device's own, with
    /// its bytes. Gives its value and the bytes it answers, in base64.
    async fn op(&self, asked: &Value) -> Result<Value, String> {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD;
        // One of the app's functions placed here, handed down the device's link by the edge: `export` at its build `code`.
        if asked["what"] == "function.call" {
            let (app, said) = (asked["app"].as_str().unwrap_or_default(), &asked["args"]);
            let arguments = json!({ "args": said["args"], "subject": said["subject"], "caller": said["caller"], "code": said["code"] });
            return Ok(json!({ "value": self.call(app, said["export"].as_str().unwrap_or_default(), arguments).await? }));
        }
        let body = asked["body"].as_str().map(|b| b64.decode(b)).transpose().map_err(|e| e.to_string())?;
        // What a server read of an encrypted blob that a function of this device put (a secret from a browser), which only this
        // device opens: the blob `name` of `artifact`, as the keys of what it's encrypted with open it.
        if asked["what"] == "keys.open" {
            let text = |k: &str| asked["args"][k].as_str().unwrap_or_default().to_string();
            let opened = self.device.opened(&text("artifact"), &text("name"), &body.unwrap_or_default()).await?;
            return Ok(json!({ "value": null, "body": b64.encode(opened) }));
        }
        // What a server asks sealed for a blob it holds the plaintext of (`vault.contents`), with the keys of what it's encrypted with.
        if asked["what"] == "keys.seal" {
            let text = |k: &str| asked["args"][k].as_str().unwrap_or_default().to_string();
            let sealed = self.device.sealed(&text("artifact"), &text("name"), &body.unwrap_or_default()).await?;
            return Ok(json!({ "value": null, "body": b64.encode(sealed) }));
        }
        let call = PlatformCall {
            app: asked["app"].as_str().unwrap_or_default().into(),
            subject: None,
            caller: None,
            what: asked["what"].as_str().unwrap_or_default().into(),
            args: asked["args"].clone(),
            body: body.map(Into::into),
        };
        let answer = self.device.given(call).map_err(|call| format!("this device has no {}", call.what))?;
        let (value, bytes) = answer.await?;
        Ok(json!({ "value": value, "body": bytes.map(|b| b64.encode(b)) }))
    }

    /// Runs `export` of `app`, one of its functions that runs on a device, at the code its server says, for whoever
    /// it says.
    async fn call(&self, app: &str, export: &str, arguments: Value) -> Result<Value, String> {
        let refused = |why: String| json!({ "name": "RefusedError", "message": why }).to_string();
        let served = self.served(app, arguments["code"].as_str().unwrap_or_default()).await?;
        let def = served.tools().find(|t| t["export"] == export).filter(|t| served.on_device(t));
        let Some(def) = def else {
            return Err(refused(format!("{app}_{export} isn't a function that runs on a device.")));
        };
        let args = if arguments["args"].is_null() { json!({}) } else { arguments["args"].clone() };
        if let Err(why) = crate::mcp::check(&def["args"], &args) {
            return Err(json!({ "name": "InvalidInput", "message": why }).to_string());
        }
        let caller = &arguments["caller"];
        let subject = arguments["subject"].as_str();
        let caller = (!caller.is_null()).then_some(caller);
        if let Some(answer) = self.quick().call(app, export, &args, subject, caller).await {
            return answer;
        }
        self.reload_quick(app, &served.code).await?;
        self.quick()
            .call(app, export, &args, subject, caller)
            .await
            .unwrap_or_else(|| Err(json!({ "name": "Error", "message": format!("{app} isn't loaded") }).to_string()))
    }
}

/// The apps' functions that run on a device, as tools of the device's own: what a server asks with the code of the
/// app's it runs (`_meta.one/code`), as One Core asks none. Its client keeps the runtime for as long as it's open.
struct Functions(Arc<OnDevice>);

/// The app a function's name (`<app>_<function>`) is of, and the function: no app's name has a `_`.
fn function(name: &str) -> (&str, &str) {
    name.split_once('_').unwrap_or((name, ""))
}

impl client::DeviceTools for Functions {
    fn app(&self) -> &'static str {
        "runtime"
    }

    fn tool<'a>(&self, name: &'a str, meta: &Value) -> Option<&'a str> {
        (meta["one/code"].is_string() || name == "runtime_op").then_some(name)
    }

    fn call<'a>(&'a self, tool: &'a str, arguments: Value) -> BoxFuture<'a, Result<Value>> {
        async move {
            let (app, export) = function(tool);
            if (app, export) == ("runtime", "op") {
                // Its value is the text and the whole answer, with its bytes (`body`, base64), is `structuredContent`: the
                // bytes aren't in the text too, which the device's link to the edge sends as frames (`client::link`).
                return Ok(match self.0.op(&arguments["args"]).await {
                    Ok(answer) => json!({ "content": [{ "type": "text", "text": answer["value"].to_string() }], "structuredContent": answer }),
                    Err(why) => json!({ "isError": true, "content": [{ "type": "text", "text": why }] }),
                });
            }
            Ok(match self.0.call(app, export, arguments).await {
                Ok(answer) => crate::mcp::answered(answer),
                Err(why) => {
                    let failure: Value = serde_json::from_str(&why).unwrap_or_else(|_| json!({ "name": "Error", "message": why }));
                    json!({ "isError": true, "content": [{ "type": "text", "text": failure["message"] }], "structuredContent": failure })
                }
            })
        }
        .boxed()
    }

    /// A server acting for this device's person asks an app's device functions for any call they signed: one app's
    /// call reaches another's device functions (Computer Use's `screens` asks Containers' `screensHere` through its
    /// hook), and the code that runs is what the server gave (`one/built`), so which app's it is holds nothing back. That
    /// they signed a call, lately, and that it's done once, is what's checked (`Client::vouched`).
    fn allows(&self, _tool: &str, _arguments: &Value, _call: &client::signed::Call) -> bool {
        true
    }
}
