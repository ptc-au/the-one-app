//! Demo mode's network: apps built as a server builds them, run on the device by the same runtime that runs a device's
//! functions (`quick`), each with an in-memory SQLite (`database`), answering the calls the edge would. The client asks
//! it in place of its network (`client::Demo`), so the Home Screen and every app work with no network, and what's added
//! is gone when the program is.
//!
//! The program gives the built apps as a table of files by path: `<app>/server/index.js` (its server, bundled),
//! `<app>/build.json` (its screens), `<app>/icon.svg` and `<app>/client/…` (its page, built). The UI library its
//! pages import comes with it (`ui`), and the first thing asked starts the apps, once.
use crate::bindings::PlatformCall;
use crate::database::Databases;
use crate::device::{Device, Platform};
use crate::mcp;
use crate::quick::Quick;
use anyhow::{Context, Result};
use client::native::Natives;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};

/// Files by the path each is served at.
pub type Files = &'static [(&'static str, &'static [u8])];

/// The version every app's files are listed at.
const CODE: &str = "demo";

/// Who the demo is, which each app runs for: a person's subject, as a signed-in device's is.
const SUBJECT: &str = "users/demo";

/// The once-only tips Home Screen shows (`home-screen_tips`), all seen: a reviewer is shown the Home Screen, not its welcome.
const TIPS: [&str; 7] = ["connect-ai", "get-app", "pull-home", "shortcut", "vault", "vault-unlock", "welcome"];

/// The apps, which Home Screen opens on the first page, in this order.
const PAGE: [&str; 4] = ["visits", "directory", "photos", "demo"];

pub struct Demo {
    files: Files,
    ui: Files,
    runtime_version: u32,
    started: tokio::sync::OnceCell<Started>,
}

/// The apps once they've started.
struct Started {
    files: Files,
    quick: Quick,
    databases: Arc<Databases>,
    apps: Vec<App>,
}

struct App {
    name: String,
    described: Value,
    routes: Vec<Value>,
}

fn find(files: Files, path: &str) -> Option<&'static [u8]> {
    files.iter().find(|(file, _)| *file == path).map(|(_, bytes)| *bytes)
}

/// What a file is, as the edge lists it: a page is an MCP App's.
fn kind(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or_default() {
        "html" => "text/html;profile=mcp-app",
        "js" => "text/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn refused(message: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": message.into() }).to_string()
}

fn missing(message: String) -> Value {
    json!({ "code": -32000, "message": message })
}

impl Demo {
    /// A demo of the apps in `files`, whose pages import the UI library `ui` (its files by `/ui/<path>`), for a runtime
    /// that needs a page's `runtime_version`. Nothing runs until it's first asked.
    pub fn new(files: Files, ui: Files, runtime_version: u32) -> Self {
        Self { files, ui, runtime_version, started: Default::default() }
    }

    async fn started(&self) -> Result<&Started> {
        self.started.get_or_try_init(|| self.start()).await
    }

    /// Loads each app, with its database, and arranges the first page of the Home Screen as a person does.
    async fn start(&self) -> Result<Started> {
        let databases = Arc::new(Databases::default());
        let installed: Arc<OnceLock<Vec<Value>>> = Arc::default();
        let platform: Platform = {
            let installed = installed.clone();
            Arc::new(move |call| platform(&installed, call))
        };
        let mut key = [0u8; 32];
        getrandom::fill(&mut key).context("a key")?;
        let (name, folder) = ("Demo".to_owned(), std::env::temp_dir());
        let device = Device {
            key: iroh::SecretKey::from_bytes(&key),
            native: Arc::new(Natives::new(name.clone(), folder.clone(), None)),
            name,
            folder,
            programs: Default::default(),
            helpers: Default::default(),
            client: Default::default(),
            databases: Some(databases.clone()),
            platform: Some(platform),
        };
        let quick = Quick::start(Arc::new(device));
        let mut started = Started { files: self.files, quick, databases, apps: Vec::new() };
        for (path, _) in self.files {
            let Some(name) = path.strip_suffix("/build.json") else { continue };
            let described = started.load(name).await?;
            started.databases.declare(name, migrations(&described));
            let build: Value = serde_json::from_slice(find(self.files, path).context("build.json")?)?;
            started.apps.push(App { name: name.to_owned(), described, routes: build["routes"].as_array().cloned().unwrap_or_default() });
        }
        let _ = installed.set(started.installed());
        for tip in TIPS {
            started.call("home-screen_tip", &json!({ "name": tip, "seen": true }), SUBJECT).await.map_err(|e| anyhow::anyhow!("{e}"))?;
        }
        let items: Vec<Value> = PAGE.iter().map(|app| json!({ "entrypoint": format!("{app}/client/index.html") })).collect();
        started.call("home-screen_arrange", &json!({ "items": items }), SUBJECT).await.map_err(|e| anyhow::anyhow!("{e}"))?;
        Ok(started)
    }
}

/// The SQL an app declares to run once each, in order (`defineApp({ migrations })`).
fn migrations(described: &Value) -> Vec<String> {
    described["app"]["migrations"].as_array().into_iter().flatten().filter_map(|sql| sql.as_str().map(str::to_owned)).collect()
}

/// What an app calls of the network, which a demo answers: who's installed, and that its person owns what it's for.
fn platform(installed: &OnceLock<Vec<Value>>, call: &PlatformCall) -> Option<Result<Value, String>> {
    match call.what.as_str() {
        "apps.list" => {
            let subject = call.args["subject"].as_str();
            Some(Ok(json!(if subject.is_none_or(|subject| subject == "network") { installed.get().cloned().unwrap_or_default() } else { Vec::new() })))
        }
        "owns" => Some(Ok(json!(true))),
        "apps.call" => Some(Err(refused(format!("The demo has no {}.", call.args["app"].as_str().unwrap_or_default())))),
        _ => None,
    }
}

/// What the network itself answers (its core services), for the tools the Home Screen asks that a demo has no answer to
/// but "nobody": no groups, nobody else.
fn network(tool: &str) -> Option<Value> {
    Some(match tool {
        "permissions_groups" => json!({ "groups": [] }),
        "sign-in_people" => json!({ "people": [{ "who": SUBJECT, "called": "Demo", "email": null }] }),
        _ => return None,
    })
}

impl Started {
    /// Loads `name`'s server, which the runtime lets go of when it's idle: its database is kept here, not in it.
    async fn load(&self, name: &str) -> Result<Value> {
        let server = find(self.files, &format!("{name}/server/index.js")).with_context(|| format!("{name} has no server"))?;
        let files = BTreeMap::from([("server/index.js".to_owned(), server.to_vec())]);
        Ok(serde_json::from_str(&self.quick.load(name, files, "server/index.js").await?)?)
    }

    fn app(&self, name: &str) -> Option<&App> {
        self.apps.iter().find(|app| app.name == name)
    }

    /// Each app's tools, as `tools/list` lists them.
    fn tools(&self) -> Vec<Value> {
        let mut tools = vec![json!({ "name": "open", "description": "Opens an app.", "inputSchema": { "type": "object" } })];
        for app in &self.apps {
            for tool in app.described["tools"].as_array().into_iter().flatten().filter(|tool| tool["internal"] != true) {
                tools.push(mcp::listed_tool(&app.name, tool));
            }
        }
        tools
    }

    /// Each app, as `env.APPS.list()` gives it: its screens by where each is, and its icon.
    fn installed(&self) -> Vec<Value> {
        self.apps
            .iter()
            .map(|app| {
                let m = &app.described["app"];
                let icon = json!(format!("ui://icons/{}/icon.svg", app.name));
                let entrypoints: Vec<Value> = app
                    .routes
                    .iter()
                    .filter(|route| route["entrypoint"] == true)
                    .map(|route| {
                        let path: Vec<&str> = route["file"].as_str().unwrap_or_default().rsplit_once('.').map_or("", |(stem, _)| stem).split('/').filter(|part| *part != "index").collect();
                        let page = if path.is_empty() { "client/index.html".to_owned() } else { format!("client/index.html?route=/{}", path.join("/")) };
                        let mut entrypoint = json!({ "page": page, "name": m["title"], "icon": icon });
                        for key in ["category", "badge"] {
                            if route[key].is_string() {
                                entrypoint[key] = route[key].clone();
                            }
                        }
                        entrypoint
                    })
                    .collect();
                json!({
                    "name": app.name,
                    "app": format!("network/apps/{}", app.name),
                    "for": "network",
                    "title": m["title"],
                    "subtitle": m["subtitle"],
                    "category": m["category"],
                    "icon": icon,
                    "code": CODE,
                    "trusted": true,
                    // Where Settings would list it: the demo has no Settings.
                    "settings": [],
                    "entrypoints": entrypoints,
                    "widgets": [],
                    "hooks": [],
                    "library": true,
                    "store": false,
                })
            })
            .collect()
    }

    /// `name` (`<app>_<tool>`) with `args`, for the demo's person: its `tools/call` result, or what an app threw as text.
    async fn call(&self, name: &str, args: &Value, subject: &str) -> Result<Value, String> {
        let (app, tool) = name.split_once('_').ok_or_else(|| format!("There's no tool {name}."))?;
        let found = self.app(app).and_then(|app| app.described["tools"].as_array()?.iter().find(|t| t["name"].as_str().or(t["export"].as_str()) == Some(tool)));
        let found = found.ok_or_else(|| format!("There's no tool {name}."))?;
        let export = found["export"].as_str().unwrap_or(tool);
        let args = if args.is_null() { json!({}) } else { args.clone() };
        if let Err(why) = mcp::check(&found["args"], &args) {
            return Ok(mcp::invalid(&why));
        }
        let run = || self.quick.call(app, export, &args, Some(subject), None);
        let answer = match run().await {
            Some(answer) => answer,
            None => {
                self.load(app).await.map_err(|e| format!("{app}: {e:#}"))?;
                run().await.ok_or_else(|| format!("{app} isn't running."))?
            }
        };
        let mut answered = match answer {
            Ok(answer) => mcp::answered(answer),
            Err(why) => mcp::failure(&why),
        };
        // Everything a demo answers is asked again, as nothing it kept could be known to be current.
        mcp::meta(&mut answered).insert("noStore".into(), json!(true));
        Ok(answered)
    }
}

#[async_trait::async_trait]
impl client::Demo for Demo {
    async fn answer(&self, method: &str, params: &Value) -> Result<Value, Value> {
        if method == "ping" {
            return Ok(json!({}));
        }
        let started = self.started().await.map_err(|e| missing(format!("The demo didn't start: {e:#}")))?;
        match method {
            "tools/list" => Ok(json!({ "tools": started.tools() })),
            "resources/list" => Ok(json!({ "resources": self.resources(started) })),
            "tools/call" => {
                let name = params["name"].as_str().unwrap_or_default();
                if name == "open" {
                    let app = params["arguments"]["name"].as_str().unwrap_or_default().split('/').next().unwrap_or_default();
                    let title = started.app(app).map(|app| app.described["app"]["title"].clone());
                    return Ok(json!({ "content": [{ "type": "text", "text": json!({ "title": title, "asks": [], "missing": [] }).to_string() }], "structuredContent": { "title": title, "asks": [], "missing": [] }, "_meta": { "noStore": true } }));
                }
                if let Some(answer) = network(name) {
                    return Ok(json!({ "content": [{ "type": "text", "text": answer.to_string() }], "structuredContent": answer, "_meta": { "noStore": true } }));
                }
                started.call(name, &params["arguments"], params["_meta"]["subject"].as_str().unwrap_or(SUBJECT)).await.map_err(missing)
            }
            other => Err(missing(format!("The demo has no {other}."))),
        }
    }

    fn file(&self, uri: &str) -> Option<(String, Vec<u8>)> {
        let (app, rest) = uri.strip_prefix("ui://")?.split_once('/')?;
        if app == "icons" {
            let name = rest.strip_suffix("/icon.svg")?;
            return Some(("image/svg+xml".into(), find(self.files, &format!("{name}/icon.svg"))?.to_vec()));
        }
        let path = rest.strip_prefix(CODE)?.strip_prefix('/')?;
        let body = match app {
            "ui" => find(self.ui, &format!("/ui/{path}"))?,
            _ => find(self.files, &format!("{app}/{path}"))?,
        };
        Some((kind(path).to_owned(), body.to_vec()))
    }
}

impl Demo {
    /// `resources/list`: the UI library's files, then each app's page and what it loads, its first screen an MCP App's page.
    fn resources(&self, started: &Started) -> Vec<Value> {
        let loaded = |path: &str| !path.ends_with(".ts") && !path.ends_with(".map") && kind(path) != "application/octet-stream";
        let library = self.ui.iter().filter_map(|(path, _)| path.strip_prefix("/ui/")).map(|path| json!({ "uri": format!("ui://ui/{CODE}/{path}"), "name": path, "mimeType": kind(path) }));
        let apps = started.apps.iter().flat_map(|app| {
            let first = app.routes.iter().find(|route| matches!(route["file"].as_str(), Some(file) if file.rsplit_once('.').is_some_and(|(stem, _)| stem.split('/').all(|part| part == "index"))));
            let name = app.name.clone();
            let m = app.described["app"].clone();
            let category = first.map(|route| route["category"].clone());
            let version = self.runtime_version;
            self.files.iter().filter_map(move |(path, _)| {
                let file = path.strip_prefix(name.as_str())?.strip_prefix('/')?;
                if !file.starts_with("client/") || !loaded(file) {
                    return None;
                }
                let uri = format!("ui://{name}/{CODE}/{file}");
                if file != "client/index.html" {
                    return Some(json!({ "uri": uri, "name": file, "mimeType": kind(file).replace(";profile=mcp-app", "") }));
                }
                let mut meta = json!({ "trusted": true, "runtimeVersion": version });
                if let Some(category) = category.as_ref().filter(|category| category.is_string()) {
                    meta["category"] = category.clone();
                }
                Some(json!({ "uri": uri, "name": m["title"], "mimeType": kind(file), "icons": [{ "src": format!("ui://icons/{name}/icon.svg") }], "_meta": meta }))
            })
        });
        library.chain(apps).collect()
    }
}
