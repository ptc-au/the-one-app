//! The runtime on a person's device: it runs its apps' functions placed on a device (`placement: "device"`, or
//! `smart` with a device's bindings) when a server acting for its person asks, with the device's own bindings
//! (`crate::device`). It's a client of its network as every device program is (`client::Client`): each app's device
//! functions are tools of the device's own (`DeviceTools`, `<app>_<function>`), it says it's watching so its servers
//! know where to reach it, and what else a function asks for (`env.BLOBS`, `env.APPS`, ...) it asks its server
//! (`one/platform`), as its person's own request.
use super::Served;
use crate::apps;
use crate::bindings::{Platform, PlatformAnswer, PlatformCall};
use crate::device::Device;
use crate::node::Node;
use anyhow::{Context, Result};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock, RwLock, Weak};

pub struct OnDevice {
    pub node: Node,
    pub apps: RwLock<BTreeMap<String, Arc<Served>>>,
    pub device: Arc<Device>,
    pub client: OnceLock<Arc<client::Client>>,
}

impl OnDevice {
    /// Starts the runtime on the device whose client is kept in `home`, with `apps` built at `commit` of `repo` in
    /// `work`, `windows` being the native ones of the program it's built into if it draws any, and opens its client, which says it's watching to its servers.
    pub async fn start(
        repo: PathBuf,
        commit: &str,
        apps: &[String],
        work: PathBuf,
        home: PathBuf,
        threads: usize,
        windows: Option<Arc<dyn crate::native::inspector::Windows>>,
    ) -> Result<Arc<Self>> {
        let tools = apps::Tools::checkout(&repo);
        tools.install()?;
        let commit = apps::commit(&repo, commit)?;
        let key = client::key(&home.join("key"))?;
        let (name, folder) = (client::name(), home.join("apps"));
        let native = Arc::new(crate::native::Natives::new(name.clone(), folder.clone(), windows));
        let device = Arc::new(Device { key, name, folder, native, programs: Default::default() });
        let me: Arc<OnceLock<Weak<OnDevice>>> = Arc::default();
        let options = crate::engine::Options {
            platform: Some(Arc::new(Forward(me.clone()))),
            device: Some(device.said()),
            ..Default::default()
        };
        let runtime = Arc::new(OnDevice {
            node: Node::start(threads, 2, options),
            apps: RwLock::default(),
            device,
            client: OnceLock::new(),
        });
        let _ = me.set(Arc::downgrade(&runtime));
        let builds = work.join("builds");
        std::fs::create_dir_all(&builds)?;
        let mut device_tools: Vec<Arc<dyn client::DeviceTools>> = vec![];
        for app in apps {
            let built = apps::build(&tools, &repo, &commit, app, &builds).with_context(|| format!("building {app}"))?;
            let code = hex::encode(&Sha256::digest(&built.files[&built.entry])[..8]);
            let described: Value =
                serde_json::from_str(&runtime.node.load(&built.app, built.files, &built.entry).await?)?;
            super::placed(app, &described, &built.bindings)?;
            let served = Served {
                owner: "network".into(),
                name: app.clone(),
                code,
                described,
                routes: vec![],
                bindings: built.bindings,
                folder: built.folder,
                client: None,
                commit: built.commit,
                from: Value::Null,
                untrusted: None,
            };
            runtime.apps.write().unwrap().insert(app.clone(), Arc::new(served));
            device_tools.push(Arc::new(AppTools {
                app: Box::leak(app.clone().into_boxed_str()),
                runtime: Arc::downgrade(&runtime),
            }));
        }
        let client = client::Client::open(home, "runtime", vec![], device_tools).await?;
        let _ = runtime.client.set(client.clone());
        client.watch(true).await;
        client.request("one/device", json!({ "name": runtime.device.name, "os": std::env::consts::OS })).await?;
        Ok(runtime)
    }

    /// Runs `export` of `app`, one of its functions that runs on a device, for whoever its server says.
    async fn call(&self, app: &str, export: &str, arguments: Value) -> Result<Value, String> {
        let refused = |why: String| json!({ "name": "RefusedError", "message": why }).to_string();
        let served = self
            .apps
            .read()
            .unwrap()
            .get(app)
            .cloned()
            .ok_or_else(|| refused(format!("There's no app {app} on this device.")))?;
        let def = served.tools().find(|t| t["export"] == export).filter(|t| served.on_device(t));
        let Some(def) = def else {
            return Err(refused(format!("{app}_{export} isn't a function that runs on a device.")));
        };
        let args = if arguments["args"].is_null() { json!({}) } else { arguments["args"].clone() };
        if let Err(why) = crate::mcp::check(&def["args"], &args) {
            return Err(json!({ "name": "InvalidInput", "message": why }).to_string());
        }
        let caller = &arguments["caller"];
        let (_task, answer) =
            self.node.call_as(app, export, &args, arguments["subject"].as_str(), (!caller.is_null()).then_some(caller));
        answer.await
    }
}

/// An app's functions that run on a device, as tools of the device's own.
struct AppTools {
    app: &'static str,
    runtime: Weak<OnDevice>,
}

impl client::DeviceTools for AppTools {
    fn app(&self) -> &'static str {
        self.app
    }

    fn call<'a>(&'a self, tool: &'a str, arguments: Value) -> BoxFuture<'a, Result<Value>> {
        async move {
            let runtime = self.runtime.upgrade().context("the runtime is stopping")?;
            Ok(match runtime.call(self.app, tool, arguments).await {
                Ok(answer) => crate::mcp::answered(answer),
                Err(why) => {
                    let failure: Value = serde_json::from_str(&why).unwrap_or_else(|_| json!({ "name": "Error", "message": why }));
                    json!({ "isError": true, "content": [{ "type": "text", "text": failure["message"] }], "structuredContent": failure })
                }
            })
        }
        .boxed()
    }

    /// A server acting for this device's person asks the app's device functions for a call of the same app's.
    fn allows(&self, _tool: &str, _arguments: &Value, call: &client::signed::Call) -> bool {
        client::signed::of(&[self.app], call)
    }
}

/// The device's platform: its own bindings here, and what else a function asks for from its server.
struct Forward(Arc<OnceLock<Weak<OnDevice>>>);

impl Platform for Forward {
    fn call(&self, call: PlatformCall) -> BoxFuture<'static, PlatformAnswer> {
        let Some(runtime) = self.0.get().and_then(Weak::upgrade) else {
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
            // What its person's device signed for the call this runs in goes with what it asks, as a server passes it
            // on, so the edge opens their secrets for it (`env.SECRETS`, `apps/sign-in/edge/signed.ts`).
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
