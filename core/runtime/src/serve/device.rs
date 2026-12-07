//! The runtime on a person's device: it runs its apps' functions that run on a device: those whose bindings it has (a device's own, or only what a
//! server's has too) when a server acting for its person asks, with the device's own bindings
//! (`crate::device`). It rides the client of the program it's built into (`client::Client`: the One App, `one` on a
//! server's machine, or `serve --device`): each app's device functions are tools of the device's own (`DeviceTools`,
//! `<app>_<function>`), and what else a function asks for (`env.BLOBS`, `env.APPS`, ...) it asks its server
//! (`one/platform`), as its person's own request.
use super::Served;
use crate::bindings::{Platform, PlatformAnswer, PlatformCall};
use crate::device::Device;
use crate::node::Node;
use anyhow::{Context, Result};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, OnceLock, RwLock, Weak};

pub struct OnDevice {
    threads: usize,
    pub device: Arc<Device>,
    /// The isolates its functions run on, started as a server first asks for one.
    node: OnceLock<Node>,
    /// Each app whose functions it has run, at the code it has.
    pub apps: RwLock<BTreeMap<String, Arc<Served>>>,
    /// Asking for an app's build, one at a time.
    loading: tokio::sync::Mutex<()>,
    client: OnceLock<Arc<client::Client>>,
    me: Weak<OnDevice>,
}

impl OnDevice {
    /// The runtime on the device whose client is kept in `home`, as the program that client is of carries it: the One
    /// App, or `one` on a server's machine. `windows` are the native ones of that program, if it draws any. Nothing
    /// runs, and no isolate starts, until a server first asks for an app's function, whose build it then asks that
    /// server for (`one/built`), at the code the server named, as servers run it. Its program opens its client with
    /// `tools` among its own, and hands it over once it has (`opened`).
    pub fn new(home: &Path, threads: usize, windows: Option<Arc<dyn client::native::inspector::Windows>>) -> Result<Arc<Self>> {
        let key = client::key(&home.join("key"))?;
        let (name, folder) = (client::name(), home.join("apps"));
        let native = Arc::new(client::native::Natives::new(name.clone(), folder.clone(), windows));
        let device = Device { key, name, folder, native, programs: Default::default(), helpers: Default::default() };
        Ok(Arc::new_cyclic(|me| OnDevice {
            threads,
            device: Arc::new(device),
            node: OnceLock::new(),
            apps: RwLock::default(),
            loading: tokio::sync::Mutex::default(),
            client: OnceLock::new(),
            me: me.clone(),
        }))
    }

    /// What its program's client answers a server with: an app's function that runs on a device.
    pub fn tools(self: &Arc<Self>) -> Arc<dyn client::DeviceTools> {
        Arc::new(Functions(self.clone()))
    }

    /// The client its program opened with `tools`, which what its functions ask of their server goes through.
    pub fn opened(&self, client: Arc<client::Client>) {
        if let Some(me) = self.me.upgrade() {
            client.set_local(me);
        }
        let _ = self.client.set(client);
    }

    fn node(&self) -> &Node {
        self.node.get_or_init(|| {
            let options = crate::engine::Options {
                platform: Some(Arc::new(Forward(self.me.clone()))),
                device: Some(self.device.said()),
                ..Default::default()
            };
            Node::start(self.threads, 2, options)
        })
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
        let client = self.client.get().cloned().ok_or("the device's client isn't open yet")?;
        let built = client.request("one/built", json!({ "app": app })).await.map_err(|e| format!("{e:#}"))?;
        let served = self.load(app, &built).await.map_err(|e| format!("{app}'s build: {e:#}"))?;
        self.apps.write().unwrap().insert(app.to_string(), served.clone());
        Ok(served)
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
        let described: Value = serde_json::from_str(&self.node().load(app, files, entry).await?)?;
        super::crons(app, &described)?;
        Ok(Arc::new(Served {
            owner: "network".into(),
            name: app.into(),
            code: built["code"].as_str().unwrap_or_default().into(),
            described,
            routes: vec![],
            bindings,
            folder: self.device.folder.join(app),
            client: None,
            commit: String::new(),
            from: Value::Null,
            untrusted: None,
            listed: Default::default(),
            repo: Default::default(),
        }))
    }

    /// A device binding's call made from a server (`Server::on_device_op`): `what` of `app`, as this device's own, with
    /// its bytes. Gives its value and the bytes it answers, in base64.
    async fn op(&self, asked: &Value) -> Result<Value, String> {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD;
        let body = asked["body"].as_str().map(|b| b64.decode(b)).transpose().map_err(|e| e.to_string())?;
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
        let def = served.tools().find(|t| t["export"] == export).filter(|t| served.on_a_device(t));
        let Some(def) = def else {
            return Err(refused(format!("{app}_{export} isn't a function that runs on a device.")));
        };
        let args = if arguments["args"].is_null() { json!({}) } else { arguments["args"].clone() };
        if let Err(why) = crate::mcp::check(&def["args"], &args) {
            return Err(json!({ "name": "InvalidInput", "message": why }).to_string());
        }
        let caller = &arguments["caller"];
        let (_task, answer) =
            self.node().call_as(app, export, &args, arguments["subject"].as_str(), (!caller.is_null()).then_some(caller));
        answer.await
    }
}

/// What a device's client runs itself (`client::Local`): a tool whose bindings it has all of, as a server asks a device's
/// function, for the person this device is of.
impl client::Local for OnDevice {
    fn call<'a>(
        &'a self,
        app: &'a str,
        export: &'a str,
        code: &'a str,
        args: Value,
        subject: Option<String>,
        caller: Value,
    ) -> BoxFuture<'a, Result<Value>> {
        async move {
            let arguments = json!({ "args": args, "subject": subject, "caller": caller, "code": code });
            Ok(match self.call(app, export, arguments).await {
                Ok(answer) => crate::mcp::answered(answer),
                Err(why) => {
                    let failure: Value = serde_json::from_str(&why).unwrap_or_else(|_| json!({ "name": "Error", "message": why }));
                    json!({ "isError": true, "content": [{ "type": "text", "text": failure["message"] }], "structuredContent": failure })
                }
            })
        }
        .boxed()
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

/// The device's platform: its own bindings here, and what else a function asks for from its server.
struct Forward(Weak<OnDevice>);

impl Platform for Forward {
    fn call(&self, call: PlatformCall) -> BoxFuture<'static, PlatformAnswer> {
        let Some(runtime) = self.0.upgrade() else {
            return async { Err("the runtime is stopping".to_string()) }.boxed();
        };
        let call = match runtime.device.given(call) {
            Ok(answer) => return answer,
            Err(call) => call,
        };
        async move {
            use base64::Engine;
            let b64 = base64::engine::general_purpose::STANDARD;
            let client = runtime.client.get().cloned().ok_or("the device's client isn't open yet")?;
            // A call of another app's tool follows the same rule as any: run here if this device has all its bindings.
            if call.what == "apps.call" {
                let name = format!("{}_{}", call.args["app"].as_str().unwrap_or_default(), call.args["tool"].as_str().unwrap_or_default());
                let reads_only = call.args["reading"] != true || client.lists(&name).await;
                let own = call.args["subject"].is_null() || call.args["subject"] == json!(call.subject);
                if reads_only && own && let Some((app, code, export)) = client.local(&name).await {
                    let mut caller: Value = call.caller.as_deref().and_then(|c| serde_json::from_str(c).ok()).unwrap_or_default();
                    caller["app"] = json!(call.app);
                    let arguments = json!({ "args": call.args["args"], "subject": call.subject, "caller": caller, "code": code });
                    return runtime.call(&app, &export, arguments).await.map(|answer| (answer, None));
                }
            }
            // What its person's device signed for the call this runs in goes with what it asks, as a server passes it
            // on, so the edge opens their secrets for it (`core/edge/vault/secrets.ts`, `apps/sign-in/edge/signed.ts`).
            let caller: Value = call.caller.as_deref().and_then(|c| serde_json::from_str(c).ok()).unwrap_or_default();
            let params = json!({
                "app": call.app, "what": call.what, "args": call.args,
                "body": call.body.as_ref().map(|b| b64.encode(b)),
                "_meta": { "subject": call.subject, "one/signed": caller["client"]["signed"] },
            });
            let answer = client.request("one/platform", params).await.map_err(|e| format!("{e:#}"))?;
            let body = answer["body"].as_str().map(|b| b64.decode(b)).transpose().map_err(|e| e.to_string())?;
            Ok((answer["value"].clone(), body.map(Into::into)))
        }
        .boxed()
    }
}
