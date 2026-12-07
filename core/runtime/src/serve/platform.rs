//! What a server gives an app's code beyond the runtime's own bindings (`bindings::Platform`): the other apps
//! (`env.APPS`), their hooks (`env.HOOKS`), the network's bucket (`env.BLOBS`), its servers and devices, whether the
//! caller owns a subject (`ctx.owns`), and a fetch with a Vault item (`env.FETCH(url, { vault })`).
use super::{Principal, Served, Server};
use crate::bindings::{Platform, PlatformAnswer, PlatformCall};
use crate::database::bucket::{BucketStore, List, Page, S3Bucket, WriteStatus};
use anyhow::Result;
use futures::FutureExt;
use futures::future::BoxFuture;
use rusty_s3::S3Action;
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

/// The network's bucket under a prefix of this server's, so what it keeps never meets what One Core's servers keep
/// beside it.
pub struct Prefixed(pub Arc<S3Bucket>, pub String);

impl Prefixed {
    fn key(&self, key: &str) -> String {
        format!("{}{key}", self.1)
    }
}

impl BucketStore for Prefixed {
    fn read(&self, key: &str) -> Result<Option<(Vec<u8>, String)>> {
        self.0.read(&self.key(key))
    }
    fn write_if_absent(&self, key: &str, data: &[u8]) -> Result<WriteStatus> {
        self.0.write_if_absent(&self.key(key), data)
    }
    fn write_if_match(&self, key: &str, data: &[u8], etag: Option<&str>) -> Result<WriteStatus> {
        self.0.write_if_match(&self.key(key), data, etag)
    }
    fn write(&self, key: &str, data: &[u8]) -> Result<()> {
        self.0.write(&self.key(key), data)
    }
    fn page(&self, list: &List) -> Result<Page> {
        let ours = self.1.len();
        let mut page = self.0.page(&List {
            prefix: self.key(&list.prefix),
            start_after: list.start_after.as_deref().map(|k| self.key(k)),
            ..list.clone()
        })?;
        for object in &mut page.objects {
            object.key.drain(..ours);
        }
        for prefix in &mut page.prefixes {
            prefix.drain(..ours);
        }
        Ok(page)
    }
    fn remove(&self, key: &str) -> Result<()> {
        self.0.remove(&self.key(key))
    }
}

/// The platform a server gives its apps' code.
pub struct Given {
    pub server: Arc<OnceLock<Weak<Server>>>,
}

impl Platform for Given {
    fn call(&self, call: PlatformCall) -> BoxFuture<'static, PlatformAnswer> {
        let Some(server) = self.server.get().and_then(Weak::upgrade) else {
            return async { Err("the server is stopping".to_string()) }.boxed();
        };
        let rt = server.rt.clone();
        async move { rt.spawn(async move { server.given(call).await }).await.map_err(|e| e.to_string())? }.boxed()
    }

    fn codec(
        &self,
        _app: &str,
        subject: &str,
        caller: Option<&str>,
        artifact: &str,
    ) -> Result<crate::database::bucket::Codec, String> {
        let Some(server) = self.server.get().and_then(Weak::upgrade) else {
            return Err("the server is stopping".to_string());
        };
        server.open_encrypted_sync(artifact, subject, caller)
    }
}

/// A refusal, as `failure` in `js/runtime.js` writes one, which the app's code gets as a `RefusedError`.
fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

fn status(code: &str, reason: &str, why: &str) -> String {
    json!({ "name": "StatusError", "code": code, "reason": reason, "message": why }).to_string()
}

/// How long a device function called with `env.DEVICES.call` is waited for, where its caller says no less.
const DEVICE_WAITS: Duration = Duration::from_secs(60);

impl Server {
    /// What a binding the server gives answers, for an app's code here or on a device of the caller's.
    pub(super) async fn given(self: &Arc<Self>, call: PlatformCall) -> PlatformAnswer {
        let caller: Value = call.caller.as_deref().and_then(|c| serde_json::from_str(c).ok()).unwrap_or(Value::Null);
        let who = Principal {
            actor: caller["user"].as_str().or(caller["link"].as_str()).map(String::from),
            subject: call.subject.clone(),
            caller: if caller.is_null() { json!({ "kind": "housekeeping", "permissions": [] }) } else { caller },
        };
        let args = &call.args;
        let plain = |v: Value| Ok((v, None));
        match call.what.as_str() {
            "fetch" => self.vault_fetch(&call, &who).await,
            "apps.call" => {
                let (app, tool) = (args["app"].as_str().unwrap_or_default(), args["tool"].as_str().unwrap_or_default());
                let mutation = match self.served(app) {
                    Some(s) => s.tool(tool).is_some_and(|t| t["kind"] == "mutation"),
                    None => super::tools::is_mutation(app, tool),
                };
                if args["reading"] == true && mutation {
                    return Err(refused(format!("A query only reads, so it calls no mutation: {app}_{tool} is one.")));
                }
                // The app called is told which app called it, for the person (`Caller`'s `app`).
                let mut who = self.for_subject(&who, args["subject"].as_str()).await?;
                // An alarm's call for its database's subject is housekeeping, and says its app as a person's does.
                if matches!(who.caller["kind"].as_str(), Some("person" | "housekeeping")) {
                    who.caller["app"] = json!(call.app);
                }
                plain(self.apps_call(app, tool, args["args"].clone(), &who).await?)
            }
            "apps.list" => {
                let subject = args["subject"].as_str().map(String::from).or(who.subject.clone());
                let seen = self.seen(subject.as_deref()).await;
                let owner = subject.as_deref().and_then(super::tools::owner).unwrap_or_else(|| "network".into());
                let added = self.added(&owner).await?;
                plain(Value::Array(self.installed(&seen, &owner, &added)))
            }
            "apps.deployed" => plain(Value::Array(self.deployed())),
            "vault.apps" => plain(self.vault_apps(&who).await?),
            // Only the edge's Vault asks it: no app is called vault.
            "vault.contents" if call.app == "vault" => plain(self.vault_contents(args, &who).await?),
            "apps.skills" => plain(Value::Array(self.skills(&self.seen(who.subject.as_deref()).await))),
            "apps.readSkill" => plain(
                self.read_skill(args["uri"].as_str().unwrap_or_default(), &self.seen(who.subject.as_deref()).await),
            ),
            "hooks.collect" | "hooks.validate" | "hooks.mutate" => {
                // A hook the app offers is `<app>.<hook>`; one it doesn't is the platform's own (`reach`, `renamed`).
                let named = args["hook"].as_str().unwrap_or_default();
                let offers = self.served(&call.app).is_some_and(|a| {
                    a.described["app"]["hooks"].as_array().into_iter().flatten().any(|h| h["name"] == named)
                });
                let hook = if offers { format!("{}.{named}", call.app) } else { named.to_string() };
                let who = self.for_subject(&who, args["subject"].as_str()).await?;
                plain(self.hook(call.what.trim_start_matches("hooks."), &hook, args["about"].clone(), &who).await?)
            }
            "assets.fetch" => self.asset(&call),
            "owns" => plain(json!(self.owns(&who, args["subject"].as_str().unwrap_or_default()).await)),
            "devices.list" => plain(self.devices_list(&who, args["user"].as_str()).await?),
            "devices.call" => {
                // One of the app's own functions that run on a device, by its export, or else one of the device's
                // built-in tools, by its name.
                let named = args["tool"].as_str().unwrap_or_default();
                let own =
                    self.served(&call.app).is_some_and(|s| s.tools().any(|t| t["export"] == named && s.on_device(t)));
                let tool = if own { format!("{}_{named}", call.app) } else { named.to_string() };
                let device = args["device"].as_str().unwrap_or_default();
                plain(self.device_call(device, &tool, args["args"].clone(), &who, DEVICE_WAITS).await?)
            }
            what if super::DEVICE_OPS.iter().any(|b| what.starts_with(b)) => self.on_device_op(&call, &who).await,
            what if what.starts_with("blobs.") || what.starts_with("artifacts.") => self.blobs(&call, &who).await,
            what if super::bindings::answers(what) => self.bindings(&call, &who).await,
            what if super::security::answers(what) => self.security(&call, &who).await,
            what => Err(format!("this server has no {what}")),
        }
    }

    /// A device binding's call (`env.CHROME`, `env.SHELL`, ...) made from here, where a function that also uses a server's
    /// runs: asked of one of the caller's devices (`runtime_op`), which runs it as its own, bytes and all.
    async fn on_device_op(self: &Arc<Self>, call: &PlatformCall, who: &Principal) -> PlatformAnswer {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD;
        let name = format!("{}'s {}", call.app, call.what);
        let device = self.device_for(who, &name, &call.args).await?;
        let args = json!({
            "app": call.app, "what": call.what, "args": call.args,
            "body": call.body.as_ref().map(|b| b64.encode(b)),
        });
        let answer = self.device_call(&device, "runtime_op", args, who, DEVICE_WAITS).await?;
        let body = answer["body"].as_str().map(|b| b64.decode(b)).transpose().map_err(|e| e.to_string())?;
        Ok((answer["value"].clone(), body.map(Into::into)))
    }

    /// Whoever a call of another app's (`APPS.call`, `HOOKS`) runs for where the app names `subject`: a call running
    /// for the network, a network app's record of someone's thing, runs it for anyone; a sharing link's holder's, run by
    /// a `byLink` tool, for the person or group the link leads to, which the tool's code asks for once it has checked the
    /// link, as an Elixir app sets its call's subject (`Vault.SignIns.callback/2`), and never for the network; anyone
    /// else only for what they're a member of (`reach`).
    pub(super) async fn for_subject(&self, who: &Principal, subject: Option<&str>) -> Result<Principal, String> {
        let Some(subject) = subject.filter(|s| Some(*s) != who.subject.as_deref()) else { return Ok(who.clone()) };
        let led = who.actor.as_deref().filter(|a| who.subject.as_deref() == Some(*a)).and_then(super::led);
        if led.is_some() && subject == "network" {
            return Err(refused("A sharing link's holder never runs as the network"));
        }
        if who.subject.as_deref() != Some("network") && led != Some(subject) {
            let asking = who.actor.as_deref().or(who.subject.as_deref()).unwrap_or("network");
            self.reaches(asking, "member", subject)
                .await
                .map_err(|why| refused(format!("This call can't run for {subject}: {why}")))?;
        }
        Ok(Principal { subject: Some(subject.to_string()), ..who.clone() })
    }

    /// `ctx.owns(subject)`: whether whoever called is `subject`, or its owner: one of the network's owners for the
    /// network, or whom One Core's permissions tuples say owns a group.
    pub(super) async fn owns(&self, who: &Principal, subject: &str) -> bool {
        let Some(actor) = who.actor.as_deref() else { return who.caller["kind"] == "housekeeping" };
        actor == subject
            || (subject == "network" && self.config.owners.iter().any(|o| o == actor))
            || self.reaches(actor, "owner", subject).await.is_ok()
    }

    /// Another app's query or mutation, as the same subject: one this server runs, or one of One Core's own namespaces
    /// (Encryption, Vault, Permissions, Soft Delete).
    pub(super) async fn apps_call(&self, app: &str, tool: &str, args: Value, who: &Principal) -> Result<Value, String> {
        if let Some(served) = self.served(app) {
            // An app reaches only the apps that run for whoever its call is for, as a person does.
            if self.viewer(who.subject.as_deref()).sees(&served).await.is_none() {
                return Err(
                    json!({ "name": "RefusedError", "message": format!("There's no tool {app}_{tool}.") }).to_string()
                );
            }
            return self.call(&served, tool, args, who, true).await;
        }
        if let Some(result) = Box::pin(self.core_internal(app, tool, args.clone(), who)).await {
            return result;
        }
        Err(json!({ "name": "RefusedError", "message": format!("There's no tool {app}_{tool}.") }).to_string())
    }

    /// Answers each app that subscribes to `hook` with `onHook` gives, by app; for `validate`, the first that
    /// refuses; for `mutate`, `about` as each changes it in turn.
    pub(super) async fn hook(&self, kind: &str, hook: &str, about: Value, who: &Principal) -> Result<Value, String> {
        let (answer, unheard) = self.heard(kind, hook, about, who).await?;
        if !unheard.is_empty() {
            let named: Vec<String> = unheard.iter().map(|(app, why)| format!("{app} ({why})")).collect();
            return Err(json!({ "name": "Error", "message": format!("{hook} wasn't heard by {}", named.join(", ")) })
                .to_string());
        }
        Ok(answer)
    }

    /// `hook`, giving with the answer each app that subscribes to a `collect` and failed, and why.
    pub(super) async fn heard(
        &self,
        kind: &str,
        hook: &str,
        about: Value,
        who: &Principal,
    ) -> Result<(Value, Vec<(String, String)>), String> {
        // A moment is hooked into by the apps that run for whoever it's for, the network's among them, and by nobody
        // else's: what one person deploys has no say in another's. An untrusted app is asked
        // nothing, as One Core's sandbox hooks it into nothing it could answer.
        let all: Vec<Arc<Served>> = self.apps.read().unwrap().values().cloned().collect();
        let mut viewer = self.viewer(who.subject.as_deref());
        let mut apps = vec![];
        for app in all {
            if app.trusted && Box::pin(viewer.sees(&app)).await.is_some() {
                apps.push(app);
            }
        }
        let mut collected = serde_json::Map::new();
        let mut about = about;
        let mut unheard: Vec<(String, String)> = vec![];
        if kind == "collect" && hook == "backups.changing" {
            match self.soft_delete_changing().await {
                Ok(prefixes) => {
                    collected.insert("soft-delete".into(), json!(prefixes));
                }
                Err(why) => unheard.push(("soft-delete".into(), why)),
            }
        }
        for app in apps {
            let subscribed: Vec<String> = app.described["triggers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|t| t["kind"] == "hook" && t["hook"] == hook)
                .filter_map(|t| t["export"].as_str().map(String::from))
                .collect();
            for export in subscribed {
                let (_task, answer) =
                    self.invoke(&app.name, &export, &about, who.subject.as_deref(), Some(&who.caller));
                let answer = match answer.await {
                    Ok(answer) => answer,
                    Err(why) if kind == "collect" => {
                        let why: Value = serde_json::from_str(&why).unwrap_or_else(|_| json!({ "message": why }));
                        unheard.push((app.name.clone(), why["message"].as_str().unwrap_or("it failed").to_string()));
                        continue;
                    }
                    Err(why) => return Err(why),
                };
                match kind {
                    "collect" => {
                        collected.insert(app.name.clone(), answer);
                    }
                    "validate" if answer["ok"] == false => return Ok((answer, unheard)),
                    "mutate" if answer.is_object() => about = answer,
                    _ => {}
                }
            }
        }
        if hook == "soft-delete.moved" {
            match Box::pin(self.vault_call("moved", &about, who)).await.map(|_| ()) {
                Ok(()) if kind == "collect" => {
                    collected.insert("vault".into(), Value::Null);
                }
                Ok(()) => {}
                Err(why) if kind == "collect" => {
                    let why: Value = serde_json::from_str(&why).unwrap_or_else(|_| json!({ "message": why }));
                    unheard.push(("vault".into(), why["message"].as_str().unwrap_or("it failed").to_string()));
                }
                Err(why) => return Err(why),
            }
        }
        Ok((
            match kind {
                "collect" => Value::Object(collected),
                "validate" => json!({ "ok": true }),
                _ => about,
            },
            unheard,
        ))
    }

    /// An app's icon as a client reads it, by an address named for what's in it:
    /// `ui://icons/<sha256>/icon.<ext>`, or null where it isn't one of the app's files.
    pub(super) fn file(&self, app: &Served, path: Option<&str>) -> Value {
        path.and_then(|p| super::icon(&app.folder, p)).map_or(Value::Null, Value::String)
    }

    /// An app's screens. One from the App Store has none until an owner of the network trusts it: a page runs as
    /// whoever opens it, and may call any tool they may, so a stranger's would reach past its wall (`library`).
    pub(super) fn entrypoints(&self, app: &Served) -> Vec<Value> {
        if app.stored() {
            return vec![];
        }
        let title = &app.described["app"]["title"];
        app.routes
            .iter()
            .filter(|r| r.entrypoint)
            .map(|r| {
                let route = r.route();
                let page = if route.is_empty() { "client/index.html".into() } else { format!("client/index.html?route=/{route}") };
                let mut e = json!({ "page": page, "name": title, "icon": self.file(app, app.described["app"]["icon"].as_str()) });
                if let Some(category) = &r.category {
                    e["category"] = json!(category);
                }
                if let Some(badge) = &r.badge {
                    e["badge"] = json!(badge);
                }
                e
            })
            .collect()
    }

    /// An app's widgets, which are its pages too: none for one from the App Store until it's trusted (`entrypoints`).
    pub(super) fn widgets(&self, app: &Served) -> Vec<Value> {
        if app.stored() {
            return vec![];
        }
        let title = &app.described["app"]["title"];
        app.described["app"]["widgets"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|w| {
                let tool = app.tool(w["query"].as_str().unwrap_or_default()).and_then(|t| t["name"].as_str()).or(w["query"].as_str());
                json!({ "name": w.get("name").unwrap_or(title), "tool": format!("{}_{}", app.name, tool.unwrap_or_default()), "sizes": w["sizes"] })
            })
            .collect()
    }

    /// `env.APPS.list()`: the apps that run for a subject (`seen`), each for whoever it runs for, and whether it's in
    /// the App Library of the subject's `owner`, whose list is `added`.
    fn installed(&self, seen: &super::visible::Seen, owner: &str, added: &super::library::Added) -> Vec<Value> {
        self.apps
            .read()
            .unwrap()
            .values()
            .filter_map(|app| Some((app, seen.get(&app.name)?)))
            .map(|(app, whose)| {
                let m = &app.described["app"];
                let settings: Vec<Value> = m["settings"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|s| {
                        let mut s = s.clone();
                        if let Some(badge) =
                            s["badge"].as_str().and_then(|b| app.tool(b)).and_then(|t| t["name"].as_str())
                        {
                            s["badge"] = json!(badge);
                        }
                        s
                    })
                    .collect();
                json!({
                    "name": app.name, "app": format!("{}/apps/{}", app.owner, app.name), "for": whose,
                    "title": m["title"], "subtitle": m["subtitle"], "category": m["category"],
                    "icon": self.file(app, m["icon"].as_str()), "code": app.code, "trusted": app.trusted,
                    "settings": settings, "entrypoints": self.entrypoints(app), "widgets": self.widgets(app),
                    "hooks": answered_hooks(app), "library": app.in_library(owner, added), "store": app.stored(),
                })
            })
            .collect()
    }

    /// `env.APPS.deployed()`: every app the network has, as an App Store lists it, and whether it was added to the App
    /// Store from outside the network (`store`).
    pub(super) fn deployed(&self) -> Vec<Value> {
        self.apps
            .read()
            .unwrap()
            .values()
            .map(|app| {
                let m = &app.described["app"];
                json!({
                    "app": format!("{}/apps/{}", app.owner, app.name), "title": m["title"], "subtitle": m["subtitle"], "about": m["about"],
                    "category": m["category"], "icon": self.file(app, m["icon"].as_str()),
                    "entrypoints": self.entrypoints(app), "widgets": self.widgets(app),
                    "tools": app.exposed().filter_map(|t| t["name"].as_str().or(t["export"].as_str())).collect::<Vec<_>>(),
                    "trusted": app.trusted, "requires": m["requires"].as_object().cloned().unwrap_or_default(),
                    "runsFor": [app.owner], "from": app.from, "store": app.stored(),
                })
            })
            .collect()
    }

    /// `env.APPS.skills()`: each app's skill, `skill://<app>/SKILL.md`, and the files beside it.
    fn skills(&self, seen: &super::visible::Seen) -> Vec<Value> {
        self.apps
            .read()
            .unwrap()
            .values()
            .filter(|app| seen.contains_key(&app.name) && app.folder.join("SKILL.md").is_file())
            .map(|app| {
                let uri = format!("skill://{}/SKILL.md", app.name);
                json!({ "uri": uri, "resources": [{ "uri": uri }] })
            })
            .collect()
    }

    fn read_skill(&self, uri: &str, seen: &super::visible::Seen) -> Value {
        let Some((app, path)) = uri.strip_prefix("skill://").and_then(|r| r.split_once('/')) else {
            return Value::Null;
        };
        match self.served(app).filter(|s| seen.contains_key(&s.name)) {
            Some(served) if !path.contains("..") => {
                std::fs::read_to_string(served.folder.join(path)).map(Value::String).unwrap_or(Value::Null)
            }
            _ if path == "SKILL.md" => super::skills::core_skill(app).map(|(text, _)| Value::String(text)).unwrap_or(Value::Null),
            _ => Value::Null,
        }
    }

    /// `env.FETCH(url, { vault, account })`: a request the Vault makes with its item `vault` (one of the app's, picked
    /// by `account`), on behalf of the app that asks: so whether the app may use it,
    /// renewing its sign-in and what a use while its person is away asks are the Vault's alone.
    async fn vault_fetch(self: &Arc<Self>, call: &PlatformCall, who: &Principal) -> PlatformAnswer {
        let args = &call.args;
        let raw_url = args["url"].as_str().unwrap_or_default();
        url::Url::parse(raw_url).map_err(|e| refused(format!("That isn't a web address: {e}")))?;
        let extra = {
            let mut query = url::form_urlencoded::Serializer::new(String::new());
            for (k, v) in args["query"].as_object().into_iter().flatten() {
                for v in v.as_array().cloned().unwrap_or_else(|| vec![v.clone()]) {
                    if !v.is_null() && v != "" {
                        query.append_pair(k, &v.as_str().map_or_else(|| v.to_string(), String::from));
                    }
                }
            }
            query.finish()
        };
        // Keep `{{field}}` placeholders intact for Vault substitution (`url::Url::as_str` percent-encodes `{` and `}`).
        let url = if extra.is_empty() {
            raw_url.to_string()
        } else if raw_url.contains('?') {
            format!("{raw_url}&{extra}")
        } else {
            format!("{raw_url}?{extra}")
        };
        let mut request = json!({ "item": args["vault"], "url": url, "method": args["method"].as_str().unwrap_or("GET"), "headers": args["headers"] });
        if let Some(account) = args["account"].as_str() {
            request["account"] = json!(account);
        }
        // A body of text is sent as it is, so the Vault fills in its `{{field}}`s; any other as its bytes.
        match call.body.as_deref().map(std::str::from_utf8) {
            Some(Ok(text)) => request["body"] = json!(text),
            Some(Err(_)) => {
                use base64::Engine;
                request["body_base64"] =
                    json!(base64::engine::general_purpose::STANDARD.encode(call.body.as_deref().unwrap_or_default()));
            }
            None => {}
        }
        let mut on_behalf = who.clone();
        on_behalf.caller["app"] = json!(call.app);
        on_behalf.subject = Some(self.owner_of(&call.app, who.subject.as_deref()));
        let answer = self.vault_call("fetch", &request, &on_behalf).await?;
        let bytes = match (answer["body_base64"].as_str(), answer["body"].as_str()) {
            (Some(b64), _) => {
                use base64::Engine;
                base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?
            }
            (None, body) => body.unwrap_or_default().as_bytes().to_vec(),
        };
        Ok((json!({ "status": answer["status"], "headers": answer["headers"] }), Some(bytes.into())))
    }

    /// `env.BLOBS.open(name, relation)`: another artifact's blobs, where whoever the call is by may reach it so: one
    /// its subject made (`<subject>/made/…`), or one the `reach` hook says they may, as One Core's `Call.reach/3`: an
    /// app's own artifact for someone (`<owner>/own/<app>`, as `env.BLOBS.name` says it) or one made.
    async fn blobs_open(&self, call: &PlatformCall, who: &Principal) -> PlatformAnswer {
        let name = call.args["name"].as_str().unwrap_or_default();
        let relation = call.args["relation"].as_str().unwrap_or("viewer");
        if !matches!(relation, "viewer" | "editor" | "owner") {
            return Err(refused(format!(
                "An artifact's blobs are opened as its viewer, editor or owner, not {relation}"
            )));
        }
        let parts = name.split('/').collect::<Vec<_>>();
        let made = parts.iter().position(|p| *p == "made").is_some_and(|at| at > 0 && parts.len() > at + 2);
        let own = parts.iter().position(|p| *p == "own").is_some_and(|at| at > 0 && parts.len() == at + 2);
        if name.contains("..") || !(made || own) {
            return Err(refused(format!("{name} isn't an artifact's name")));
        }
        // What's someone's sits under their prefix by what it is, what an app made for
        // them or an app's own; whoever asked is asked about, and the app too for what another app made.
        let subject = call.subject.as_deref().unwrap_or("network");
        let asking = who.actor.as_deref().unwrap_or(subject);
        let kind: Vec<&str> = if parts[0] == "network" {
            parts[1..].iter().take(2).copied().collect()
        } else {
            parts[2..].iter().take(2).copied().collect()
        };
        let app = self
            .served(&call.app)
            .map_or_else(|| format!("network/apps/{}", call.app), |a| format!("{}/apps/{}", a.owner, call.app));
        let about: Vec<&str> = if name == format!("{}/own/{}", self.owner_of(&call.app, Some(subject)), call.app) {
            vec![asking]
        } else if kind.first() == Some(&"own") {
            return Err(no_access(format!("{name} is an app's own artifact, which only that app reaches")));
        } else if kind == ["made", call.app.as_str()] && name.starts_with(&format!("{subject}/")) {
            vec![]
        } else if kind == ["made", call.app.as_str()] {
            vec![asking]
        } else {
            vec![asking, app.as_str()]
        };
        for about in about {
            self.reaches(about, relation, name).await.map_err(no_access)?;
        }
        Ok((json!({ "name": name }), None))
    }

    /// Whose `app`'s own things are, for a call for `subject`: the network's, whoever calls, for an app that keeps the
    /// network's (`own: "network"`), else the subject's.
    pub(super) fn owner_of(&self, app: &str, subject: Option<&str>) -> String {
        // One from the App Store keeps each person's own, whatever it says: what it keeps for one is no one else's.
        let network = self.served(app).is_some_and(|app| app.described["app"]["own"] == "network" && !app.stored());
        if network { "network" } else { subject.unwrap_or("network") }.to_string()
    }

    /// The artifact name an `env.BLOBS` call targets: the app's own for its subject (`""`), or one it made or opened.
    pub(super) fn blob_artifact(&self, call: &PlatformCall, artifact: &str) -> String {
        if artifact.is_empty() {
            format!("{}/own/{}", self.owner_of(&call.app, call.subject.as_deref()), call.app)
        } else {
            artifact.to_string()
        }
    }

    /// The bucket's key of an artifact's blob: the app's own for its subject (`""`), or one it made or was given. It's
    /// One Core's, `<artifact>/<key>`, so an artifact's blobs stay where they are as a network moves to the runtime.
    fn blob_key(&self, call: &PlatformCall, artifact: &str, key: &str) -> Result<String, String> {
        if key.contains("..") || key.starts_with('/') {
            return Err(refused(format!("{key} isn't a blob's name")));
        }
        // `env.ARTIFACTS`: every artifact's blobs, by their paths `<artifact>/<key>`.
        if call.what.starts_with("artifacts.") {
            return Ok(key.to_string());
        }
        let base = self.blob_artifact(call, artifact);
        Ok(format!("{base}/{key}"))
    }

    /// `env.BLOBS`: an artifact's blobs, as an R2 bucket's, in the network's bucket; and `env.ARTIFACTS`, every one's.
    async fn blobs(self: &Arc<Self>, call: &PlatformCall, who: &Principal) -> PlatformAnswer {
        let args = call.args.clone();
        let artifact = args["artifact"].as_str().unwrap_or_default().to_string();
        let bucket = self.config.bucket.clone();
        let what = call.what.split_once('.').map_or("", |(_, op)| op).to_string();
        match what.as_str() {
            "create" => {
                let id = args["id"].as_str().unwrap_or_default();
                let subject = call.subject.as_deref().unwrap_or("network");
                return Ok((json!({ "name": format!("{subject}/made/{}/{id}", call.app) }), None));
            }
            "open" => return self.blobs_open(call, who).await,
            "reencrypt" => {
                let base = self.blob_artifact(call, &artifact);
                return Ok((self.reencrypt_artifact(&base, who).await?, None));
            }
            "move" => {
                let to_path = |p: &str| format!("{}/", p.trim_end_matches('/'));
                let (from, to) = (
                    to_path(args["from"].as_str().unwrap_or_default()),
                    to_path(args["to"].as_str().unwrap_or_default()),
                );
                let deployed = call.what.starts_with("artifacts.")
                    && (from.starts_with("network/deployed/") || to.starts_with("network/deployed/"));
                tokio::task::spawn_blocking(move || super::bindings::moved(&*bucket, &from, &to))
                    .await
                    .map_err(|e| e.to_string())??;
                if deployed && let Err(e) = self.listings().await {
                    eprintln!("the listings of the apps deployed: {e:#}");
                }
                return Ok((Value::Null, None));
            }
            "list" => {
                // A page of them, as R2's `list`: after `startAfter` or `cursor`, at most `limit`, and with `delimiter`
                // the keys' prefixes up to it, as folders.
                let base = self.blob_key(call, &artifact, "")?;
                let text = |name: &str| args[name].as_str().filter(|s| !s.is_empty()).map(str::to_string);
                let list = List {
                    prefix: format!("{base}{}", text("prefix").unwrap_or_default()),
                    start_after: text("startAfter").map(|after| format!("{base}{after}")),
                    cursor: text("cursor"),
                    limit: Some(args["limit"].as_u64().map_or(1000, |l| l.clamp(1, 1000)) as usize),
                    delimiter: text("delimiter"),
                };
                let page = tokio::task::spawn_blocking(move || bucket.page(&list))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                let skip = base.len();
                let objects: Vec<Value> = page
                    .objects
                    .iter()
                    .map(|o| json!({ "key": &o.key[skip..], "etag": o.etag, "size": o.size }))
                    .collect();
                let folders: Vec<&str> = page.prefixes.iter().map(|p| &p[skip..]).collect();
                let mut answer =
                    json!({ "objects": objects, "truncated": page.cursor.is_some(), "delimitedPrefixes": folders });
                if let Some(cursor) = page.cursor {
                    answer["cursor"] = json!(cursor);
                }
                return Ok((answer, None));
            }
            "delete" => {
                let keys: Vec<String> = args["keys"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|k| k.as_str())
                    .map(|k| self.blob_key(call, &artifact, k))
                    .collect::<Result<_, _>>()?;
                let deployed = call.what.starts_with("artifacts.")
                    && keys.iter().any(|k| k.starts_with("network/deployed/"));
                tokio::task::spawn_blocking(move || keys.iter().try_for_each(|k| bucket.remove(k)))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                if deployed && let Err(e) = self.listings().await {
                    eprintln!("the listings of the apps deployed: {e:#}");
                }
                return Ok((Value::Null, None));
            }
            _ => {}
        }
        let key = args["key"].as_str().unwrap_or_default().to_string();
        let full = self.blob_key(call, &artifact, &key)?;
        let raw_artifacts = call.what.starts_with("artifacts.");
        let base = if raw_artifacts { String::new() } else { self.blob_artifact(call, &artifact) };
        match what.as_str() {
            "head" | "get" => {
                let read = tokio::task::spawn_blocking(move || bucket.read(&full))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                Ok(match read {
                    None => (Value::Null, None),
                    Some((bytes, etag)) => {
                        let bytes = if what == "get" && !raw_artifacts {
                            let codec = self.blob_codec(&base, &key, who).await?;
                            codec.open(&format!("{base}/{key}"), &bytes).map_err(|e| e.to_string())?
                        } else {
                            bytes
                        };
                        let meta = json!({ "key": key, "size": bytes.len(), "etag": etag.trim_matches('"') });
                        (meta, (what == "get").then(|| bytes.into()))
                    }
                })
            }
            "put" => {
                let body = call.body.clone().unwrap_or_default();
                let size = body.len();
                let stored: Vec<u8> = if !raw_artifacts {
                    let codec = self.blob_codec(&base, &key, who).await?;
                    codec.seal(&format!("{base}/{key}"), &body).map_err(|e| e.to_string())?
                } else {
                    body.to_vec()
                };
                // S3's and R2's etag of a blob put in one request: its MD5.
                let etag = hex::encode(<md5::Md5 as md5::Digest>::digest(&stored));
                let only_if = &args["onlyIf"];
                let condition = match (only_if["etagDoesNotMatch"].as_str(), only_if["etagMatches"].as_str()) {
                    (Some("*"), _) => Some(None),
                    (_, Some(tag)) => Some(Some(format!("\"{}\"", tag.trim_matches('"')))),
                    _ => None,
                };
                let deployed = raw_artifacts && full.starts_with("network/deployed/");
                let written = tokio::task::spawn_blocking(move || match condition {
                    None => bucket.write(&full, &stored).map(|_| true),
                    Some(tag) => {
                        bucket.write_if_match(&full, &stored, tag.as_deref()).map(|w| matches!(w, WriteStatus::Ok))
                    }
                })
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;
                // A put whose condition failed is `null`, as R2's.
                if !written {
                    return Ok((Value::Null, None));
                }
                if deployed && let Err(e) = self.listings().await {
                    eprintln!("the listings of the apps deployed: {e:#}");
                }
                Ok((json!({ "key": key, "size": size, "etag": etag, "httpMetadata": args["httpMetadata"] }), None))
            }
            "link" => {
                let mut get = bucket.bucket.get_object(Some(&bucket.credentials), &full);
                let filename = args["filename"]
                    .as_str()
                    .map(String::from)
                    .unwrap_or_else(|| key.rsplit('/').next().unwrap_or_default().to_string());
                get.query_mut().insert(
                    "response-content-disposition",
                    format!("attachment; filename=\"{}\"", filename.replace('"', "")),
                );
                let expires = args["expiresIn"].as_u64().unwrap_or(3600);
                Ok((json!({ "url": get.sign(Duration::from_secs(expires)).to_string() }), None))
            }
            what => Err(format!("this server has no {what}")),
        }
    }
}

/// The hooks an app answers (`onHook`): `<app>.<hook>` for another app's, bare for the platform's.
fn answered_hooks(app: &Served) -> Vec<Value> {
    let triggers = app.described["triggers"].as_array().cloned().unwrap_or_default();
    triggers.iter().filter(|t| t["kind"] == "hook").filter_map(|t| t["hook"].as_str()).map(|h| json!(h)).collect()
}

/// What someone may not reach, as One Core says it: a screen draws it as no access.
fn no_access(why: String) -> String {
    status("permission_denied", "NO_ACCESS", &format!("You don't have access to this.\n\n{why}"))
}

impl Server {
    /// `env.ASSETS.fetch`: one of the files deployed with the app, by its path in its code's folder (`code`), as Workers' static
    /// assets: its bytes and type, or a 404.
    fn asset(&self, call: &PlatformCall) -> PlatformAnswer {
        let path = call.args["path"].as_str().unwrap_or_default().trim_start_matches('/');
        let folder = self.served(&call.app).and_then(|s| crate::apps::code(&s.folder)).ok_or("the app isn't here")?;
        let found = (!path.is_empty() && !path.split('/').any(|p| p == ".." || p.is_empty()))
            .then(|| std::fs::read(folder.join(path)).ok())
            .flatten();
        Ok(match found {
            Some(bytes) => {
                let kind = mime_guess::from_path(path).first_or_octet_stream().to_string();
                (json!({ "status": 200, "headers": { "content-type": kind } }), Some(bytes.into()))
            }
            None => (json!({ "status": 404, "headers": {} }), None),
        })
    }
}
