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
const DEVICE_BINDINGS: [&str; 7] = ["INSPECTOR", "CHROME", "DESKTOP", "SHELL", "FILES", "MCP", "DEVICE"];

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
        let key = client::key(home)?;
        let (name, folder) = (client::name(), home.join("apps"));
        let native = Arc::new(client::native::Natives::new(name.clone(), folder.clone(), windows));
        let device = Device { key, name, folder, native, programs: Default::default(), helpers: Default::default(), client: Default::default(), databases: None, platform: None };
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
        // Two-tier Vault device-side operations: secrets stay end-to-end encrypted to the owner's devices.
        if let Some(op) = asked["what"].as_str().filter(|w| w.starts_with("vault.")) {
            let value = self.vault_op(op, &asked["args"]).await?;
            return Ok(json!({ "value": value }));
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

    /// Executes device-tier Vault cryptographic operations locally on this device so plaintext never leaves the device.
    async fn vault_op(&self, op: &str, args: &Value) -> Result<Value, String> {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD;
        let refused = |why: String| json!({ "name": "RefusedError", "message": why }).to_string();
        let client = self.client.get().cloned().ok_or_else(|| refused("This device's client isn't open yet.".into()))?;
        let text = |k: &str| args[k].as_str().unwrap_or_default().to_string();
        match op {
            "vault.seal_device" => {
                let (artifact, field, transfer) = (text("artifact"), text("field"), text("transfer_sealed"));
                let raw = b64.decode(&transfer).map_err(|e| refused(format!("Invalid transfer ciphertext: {e}")))?;
                let about = format!("one/vault/2/migrate\n{artifact}\n{field}");
                let plain_bytes = encryption::cipher::open(&self.device.key, &about, &raw)
                    .map_err(|e| refused(format!("Couldn't open transfer secret on device: {e:#}")))?;
                let value = String::from_utf8(plain_bytes.to_vec())
                    .map_err(|_| refused("Vault field value is not valid UTF-8.".into()))?;
                let hosts: Vec<String> = args["hosts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
                let env = encryption::seal_vault_device_value(&client, &artifact, &field, &value, &hosts, &args["recipients"], None)
                    .await
                    .map_err(|e| refused(format!("{e:#}")))?;
                Ok(json!({ "sealed": env.to_string(), "length": env["length"], "sha256": env["sha256"] }))
            }
            "vault.reseal_cloud" => {
                let (artifact, field, sealed) = (text("artifact"), text("field"), text("sealed"));
                let subject = encryption::owner_of(&artifact);
                let (value, hosts) = encryption::open_vault_device_value(&client, subject, &artifact, &field, &sealed)
                    .await
                    .map_err(|e| refused(format!("{e:#}")))?;
                let payload = serde_json::to_vec(&json!({ "value": value, "hosts": hosts }))
                    .map_err(|e| refused(e.to_string()))?;
                let about = format!("one/vault/2/to-cloud\n{artifact}\n{field}");
                let transfer = client.sealed_for_edge(&about, &payload).await.map_err(|e| refused(format!("{e:#}")))?;
                Ok(json!({ "transfer_sealed": transfer }))
            }
            "vault.reseal_handle" => {
                let (artifact, field, sealed) = (text("artifact"), text("field"), text("sealed"));
                let subject = encryption::owner_of(&artifact);
                let (value, _hosts) = encryption::open_vault_device_value(&client, subject, &artifact, &field, &sealed)
                    .await
                    .map_err(|e| refused(format!("{e:#}")))?;
                let to_device: iroh::PublicKey = args["to"]["device"]
                    .as_str()
                    .unwrap_or_default()
                    .parse()
                    .map_err(|_| refused("Invalid target device key.".into()))?;
                let to_x_wing = args["to"]["x_wing"].as_str().unwrap_or_default();
                let to_about = args["to"]["about"].as_str().unwrap_or_default();
                let resealed = encryption::cipher::seal(&to_device, to_x_wing, to_about, value.as_bytes())
                    .map_err(|e| refused(format!("{e:#}")))?;
                Ok(json!({ "sealed": b64.encode(resealed) }))
            }
            "vault.device_fetch" => self.vault_device_fetch(&client, args).await,
            _ => Err(refused(format!("Unsupported vault device op: {op}"))),
        }
    }

    /// Executes a `vault_fetch` locally on this device for a device-tier item so secrets never leave the device.
    async fn vault_device_fetch(&self, client: &client::Client, args: &Value) -> Result<Value, String> {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD;
        let refused = |why: String| json!({ "name": "RefusedError", "message": why }).to_string();
        let artifact = args["artifact"].as_str().unwrap_or_default();
        let subject = encryption::owner_of(artifact);
        let item_hosts: Vec<String> = args["hosts"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();

        let mut values = std::collections::BTreeMap::<String, String>::new();
        let mut secret_hosts = std::collections::BTreeMap::<String, Vec<String>>::new();
        for (name, given) in args["fields"].as_object().into_iter().flatten() {
            if let Some(sealed) = given["sealed"].as_str() {
                let (val, field_hosts) = encryption::open_vault_device_value(client, subject, artifact, name, sealed)
                    .await
                    .map_err(|e| refused(format!("{e:#}")))?;
                let allowed_hosts = if field_hosts.is_empty() { item_hosts.clone() } else { field_hosts };
                secret_hosts.insert(name.clone(), allowed_hosts);
                values.insert(name.clone(), val);
            } else if let Some(val) = given["value"].as_str() {
                values.insert(name.clone(), val.to_owned());
            }
        }

        let req = &args["request"];
        let placeholder = regex::Regex::new(r"\{\{([A-Za-z0-9_]+)\}\}").map_err(|e| refused(e.to_string()))?;
        let fill = |input: &str, encode: fn(&str) -> String| -> Result<(String, Vec<String>), String> {
            let mut used = Vec::new();
            let mut out = String::with_capacity(input.len());
            let mut last = 0;
            for cap in placeholder.captures_iter(input) {
                let m = cap.get(0).ok_or_else(|| refused("regex match error".into()))?;
                let field = cap.get(1).ok_or_else(|| refused("regex group error".into()))?.as_str();
                let val = values.get(field).ok_or_else(|| refused(format!("It has no field named {field}.")))?;
                used.push(field.to_owned());
                out.push_str(&input[last..m.start()]);
                out.push_str(&encode(val));
                last = m.end();
            }
            out.push_str(&input[last..]);
            Ok((out, used))
        };

        let raw_url = req["url"].as_str().unwrap_or_default();
        let (filled_url, mut used_fields) = fill(raw_url, |v| {
            url::form_urlencoded::byte_serialize(v.as_bytes()).collect::<String>()
        })?;
        let parsed_url = url::Url::parse(&filled_url).map_err(|_| refused("That isn't a web address.".into()))?;
        if parsed_url.scheme() != "https" {
            return Err(refused("A request goes to an https address.".into()));
        }
        if !parsed_url.username().is_empty() || parsed_url.password().is_some() {
            return Err(refused("A request names nobody before its site.".into()));
        }
        let host = parsed_url.host_str().ok_or_else(|| refused("That isn't a web address.".into()))?;
        let target_site = match parsed_url.port() {
            Some(p) if p != 443 => format!("{host}:{p}"),
            _ => host.to_owned(),
        };

        let mut headers = reqwest::header::HeaderMap::new();
        let mut is_json = false;
        for (k, v) in req["headers"].as_object().into_iter().flatten() {
            if k.eq_ignore_ascii_case("accept-encoding") {
                continue;
            }
            let (fk, uk) = fill(k, str::to_owned)?;
            let (fv, uv) = fill(v.as_str().unwrap_or_default(), str::to_owned)?;
            used_fields.extend(uk);
            used_fields.extend(uv);
            if fk.eq_ignore_ascii_case("content-type") && fv.to_ascii_lowercase().contains("json") {
                is_json = true;
            }
            let hk = reqwest::header::HeaderName::from_bytes(fk.as_bytes())
                .map_err(|_| refused(format!("Invalid header name {fk}.")))?;
            let hv = reqwest::header::HeaderValue::from_str(&fv)
                .map_err(|_| refused(format!("The header {fk} can't hold that value.")))?;
            headers.insert(hk, hv);
        }
        headers.insert(reqwest::header::ACCEPT_ENCODING, reqwest::header::HeaderValue::from_static("identity"));

        let body_bytes: Option<Vec<u8>> = if let Some(b64_body) = req["body_base64"].as_str() {
            Some(b64.decode(b64_body).map_err(|_| refused("Invalid body_base64.".into()))?)
        } else if let Some(raw_body) = req["body"].as_str() {
            let (fb, ub) = if is_json {
                fill(raw_body, |v| {
                    let s = serde_json::to_string(v).unwrap_or_default();
                    s[1..s.len().saturating_sub(1)].to_owned()
                })?
            } else {
                fill(raw_body, str::to_owned)?
            };
            used_fields.extend(ub);
            Some(fb.into_bytes())
        } else {
            None
        };

        for field in &used_fields {
            if let Some(allowed) = secret_hosts.get(field)
                && !allowed.iter().any(|h| h == &target_site)
            {
                return Err(refused(format!(
                    "{field} is used only with {}, and that's {target_site}.",
                    if allowed.is_empty() { "no site".to_owned() } else { allowed.join(", ") }
                )));
            }
        }

        let method_str = req["method"].as_str().unwrap_or("GET").to_ascii_uppercase();
        if !matches!(method_str.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD") {
            return Err(refused("A request's method is GET, POST, PUT, PATCH, DELETE or HEAD.".into()));
        }
        let method = reqwest::Method::from_bytes(method_str.as_bytes()).map_err(|_| refused("Invalid HTTP method.".into()))?;
        let timeout = std::time::Duration::from_secs(req["timeout"].as_u64().unwrap_or(15).clamp(1, 120));
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(timeout)
            .build()
            .map_err(|e| refused(format!("HTTP client error: {e}")))?;
        let mut builder = http.request(method.clone(), parsed_url).headers(headers);
        if !matches!(method, reqwest::Method::GET | reqwest::Method::HEAD)
            && let Some(bytes) = body_bytes
        {
            builder = builder.body(bytes);
        }
        let response = builder.send().await.map_err(|_| refused(format!("{target_site} couldn't be reached.")))?;
        let status = response.status().as_u16();
        let resp_headers = response.headers().clone();
        let resp_bytes = response.bytes().await.map_err(|e| refused(format!("Failed to read response: {e}")))?;

        let secret_forms: Vec<String> = {
            let mut forms = Vec::new();
            for field in secret_hosts.keys() {
                let Some(val) = values.get(field) else { continue };
                if val.is_empty() {
                    continue;
                }
                forms.push(val.clone());
                if let Ok(json_s) = serde_json::to_string(val) {
                    forms.push(json_s[1..json_s.len() - 1].to_owned());
                }
                forms.push(url::form_urlencoded::byte_serialize(val.as_bytes()).collect());
                let std_b64 = b64.encode(val.as_bytes());
                forms.push(std_b64.clone());
                forms.push(std_b64.trim_end_matches('=').to_owned());
                let url_b64 = std_b64.replace('+', "-").replace('/', "_");
                forms.push(url_b64.clone());
                forms.push(url_b64.trim_end_matches('=').to_owned());
            }
            forms.sort_by_key(|f| std::cmp::Reverse(f.len()));
            forms.dedup();
            forms
        };
        let blot = |mut s: String| -> String {
            for form in &secret_forms {
                if !form.is_empty() {
                    s = s.replace(form, "[secret]");
                }
            }
            s
        };
        let mut out_headers = serde_json::Map::new();
        for (k, v) in resp_headers.iter() {
            if let Ok(vs) = v.to_str() {
                out_headers.insert(k.as_str().to_owned(), Value::String(blot(vs.to_owned())));
            }
        }
        let mut out = json!({ "status": status, "headers": out_headers });
        match std::str::from_utf8(&resp_bytes) {
            Ok(text) => out["body"] = Value::String(blot(text.to_owned())),
            Err(_) => out["body_base64"] = Value::String(b64.encode(&resp_bytes)),
        }
        Ok(out)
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
