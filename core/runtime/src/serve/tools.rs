//! One Core's own tools: what they say of themselves is
//! `tools.json` (as MCP lists them), and what runs each is here. They're no app's: a server runs them for whoever asks,
//! and a client that runs scripts (`_meta.mode: "code"`) is listed only the four that find and call the others.
use super::{Principal, Server, search};
use crate::mcp;
use serde_json::{Map, Value, json};
use std::sync::{Arc, LazyLock};

/// Every one of them, as `tools/list` gives them.
static TOOLS: LazyLock<Vec<Value>> =
    LazyLock::new(|| serde_json::from_str(include_str!("tools.json")).expect("tools.json is JSON"));

/// The tools a client that runs scripts is listed: the others it finds by searching.
const CODE: [&str; 4] = ["search", "execute", "call", "skills"];

/// One Core's tools, listed for a client of `mode`: only code mode's own in code mode, all but `search`, `execute` and
/// `call` otherwise (`skills` is listed in both).
pub fn listed(mode: Option<&str>) -> Vec<Value> {
    let code = mode == Some("code");
    TOOLS
        .iter()
        .filter(|t| {
            let name = t["name"].as_str().unwrap_or_default();
            if code { CODE.contains(&name) } else { !CODE.contains(&name) || name == "skills" }
        })
        .cloned()
        .collect()
}

/// The owner a subject's things are: `users/<name>`, `groups/<name>` or `network`, or none.
pub(super) fn owner(who: &str) -> Option<String> {
    let mut parts = who.split('/');
    match (parts.next(), parts.next()) {
        (Some(kind @ ("users" | "groups")), Some(name)) => Some(format!("{kind}/{name}")),
        (Some("network"), _) => Some("network".into()),
        _ => None,
    }
}

impl Server {
    /// Calls one of One Core's tools for `who`, or says it isn't one with `None`.
    pub(super) async fn core_call(self: &Arc<Self>, name: &str, args: &Value, who: &Principal, mode: &str) -> Option<Value> {
        let tool = TOOLS.iter().find(|t| t["name"] == name)?;
        if let Err(why) = mcp::check(&tool["inputSchema"], args) {
            return Some(mcp::invalid(&why));
        }
        let refused = |why: String| mcp::failure(&json!({ "name": "RefusedError", "message": why }).to_string());
        Some(match name {
            "apps" => mcp::answered(self.apps_listed(args["name"].as_str(), who).await),
            "search" => {
                let limit = args["limit"].as_u64().unwrap_or(8) as usize;
                let seen = self.seen(who.subject.as_deref()).await;
                match self.search_run(args["query"].as_str().unwrap_or_default(), limit, who, mode, &seen).await {
                    Ok(text) => mcp::answered(json!({ "text": text })),
                    Err(why) => refused(why),
                }
            }
            "deploy" => match self.deploy_tool(args["name"].as_str().unwrap_or_default(), args, who).await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => mcp::failure(&why),
            },
            "library_add" | "library_remove" => {
                match self.library_tool(args["app"].as_str().unwrap_or_default(), name == "library_add", who).await {
                    Ok(answer) => mcp::answered(answer),
                    Err(why) => mcp::failure(&why),
                }
            }
            "apps_move_data" => match self.move_data_tool(args, who).await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => mcp::failure(&why),
            },
            "apps_snapshot" | "apps_restore" => match self.snapshot_tool(args, who, name == "apps_restore").await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => mcp::failure(&why),
            },
            "events_move_data" => match self.move_events_tool(who).await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => mcp::failure(&why),
            },
            "apps_update" => match self.update_tool(args["name"].as_str().unwrap_or_default(), who).await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => mcp::failure(&why),
            },
            "open" => match self.open(args["name"].as_str().unwrap_or_default(), args["denied"].as_array(), who).await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => refused(why),
            },
            "services" => match self.services().await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => refused(why),
            },
            "install_service" | "uninstall_service" => match self.service(name, args, who).await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => refused(why),
            },
            "add_server" => match self.add_server(args["key"].as_str().unwrap_or_default(), who).await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => refused(why),
            },
            "remove_server" => match self.remove_server(args["key"].as_str().unwrap_or_default(), who).await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => refused(why),
            },
            "builds" => match self.builds(who).await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => refused(why),
            },
            "download" => match self.download(args["target"].as_str().unwrap_or_default()).await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => refused(why),
            },
            "update" => match self.update_now(who).await {
                Ok(answer) => answer,
                Err(why) => refused(why),
            },
            "execute" => match self.execute(args["code"].as_str().unwrap_or_default(), who).await {
                Ok(text) => mcp::answered(json!({ "text": text })),
                Err(why) => refused(why),
            },
            "call" => self.code_calls(&args["calls"], who).await,
            "skills" => {
                let seen = self.seen(who.subject.as_deref()).await;
                match self.at_edge("/network/skills", json!({ "inputs": args, "seen": seen.keys().collect::<Vec<_>>() })).await {
                    Ok(answer) => mcp::answered(answer),
                    Err(why) => refused(why),
                }
            }
            "agent_files" => mcp::answered(self.agent_files(who).await),
            "events_read" => match self.events_read(args["id"].as_str().unwrap_or_default(), who).await {
                Ok(answer) => mcp::answered(answer),
                Err(why) => refused(why),
            },
            "upload" => match self.upload(args["app"].as_str().unwrap_or_default(), who) {
                Ok(link) => mcp::answered(link),
                Err(why) => refused(why),
            },
            _ => {
                let res = if let Some(tool) = name.strip_prefix("encryption_") {
                    self.encryption_tool(tool, args, who).await?
                } else if let Some(tool) = name.strip_prefix("vault_") {
                    self.vault_tool(tool, args, who).await?
                } else if let Some(tool) = name.strip_prefix("permissions_") {
                    self.permissions_tool(tool, args, who).await
                } else if let Some(tool) = name.strip_prefix("soft-delete_") {
                    self.soft_delete_tool(tool, args, who).await
                } else {
                    return None;
                };
                match res {
                    Ok(answer) => mcp::answered(answer),
                    Err(why) => mcp::failure(&why),
                }
            }
        })
    }

    /// Calls a tool of One Core's own namespaces (including internal tools like `encryption_unlocked_on`) on behalf of
    /// an app (`env.APPS.call`), returning the raw JSON answer or error string.
    pub(super) async fn core_internal(
        &self,
        app: &str,
        tool: &str,
        args: Value,
        who: &Principal,
    ) -> Option<Result<Value, String>> {
        let args = if args.is_null() { json!({}) } else { args };
        match app {
            "encryption" => self.encryption_tool(tool, &args, who).await,
            "vault" => self.vault_tool(tool, &args, who).await,
            "permissions" => {
                let full = format!("permissions_{tool}");
                if let Some(def) = TOOLS.iter().find(|t| t["name"] == full)
                    && let Err(why) = mcp::check(&def["inputSchema"], &args)
                {
                    return Some(Err(json!({ "name": "InvalidInput", "message": why }).to_string()));
                }
                Some(self.permissions_tool(tool, &args, who).await)
            }
            "soft-delete" => {
                let full = format!("soft-delete_{tool}");
                if let Some(def) = TOOLS.iter().find(|t| t["name"] == full)
                    && let Err(why) = mcp::check(&def["inputSchema"], &args)
                {
                    return Some(Err(json!({ "name": "InvalidInput", "message": why }).to_string()));
                }
                Some(self.soft_delete_tool(tool, &args, who).await)
            }
            _ => None,
        }
    }

    /// `apps`: the apps that run for whoever asks, by name, with their trust, where each came from and which others
    /// need it, directly or through another.
    async fn apps_listed(&self, name: Option<&str>, who: &Principal) -> Value {
        let seen = self.seen(who.subject.as_deref()).await;
        let not_running = self.listed.lock().await;
        let apps = self.apps.read().unwrap();
        let requires = |app: &super::Served| -> Map<String, Value> {
            app.described["app"]["requires"].as_object().cloned().unwrap_or_default()
        };
        // The apps that require `name`, then those that require them, and so on.
        let required_by = |name: &str| -> Vec<String> {
            let (mut seen, mut names, mut found) = (vec![name.to_string()], vec![name.to_string()], vec![]);
            loop {
                let more: Vec<String> = apps
                    .iter()
                    .filter(|(other, app)| !seen.contains(other) && names.iter().any(|n| requires(app).contains_key(n)))
                    .map(|(other, _)| other.clone())
                    .collect();
                if more.is_empty() {
                    return found;
                }
                seen.extend(more.clone());
                found.extend(more.clone());
                names = more;
            }
        };
        let listed: Vec<Value> = apps
            .iter()
            .filter(|(app, _)| name.is_none_or(|n| n == app.as_str()))
            .filter_map(|(app, served)| Some((app, served, seen.get(app.as_str())?)))
            .map(|(app, served, whose)| {
                let from = if served.from.is_null() { Value::Null } else { served.from.clone() };
                json!({
                    "name": app,
                    "for": whose,
                    "app": format!("{}/apps/{app}", served.owner),
                    "commit": from["commit"],
                    "trusted": served.untrusted.is_none(),
                    "requires": requires(served),
                    "platform": { "state": "runs", "why": null },
                    "from": from,
                    "required_by": required_by(app),
                })
            })
            .collect();
        // What's deployed and this server couldn't run, which a person is told as `waiting_for_server`, with why.
        let own = who.subject.as_deref().and_then(owner);
        let stopped = not_running.iter().filter(|(app, _)| !apps.contains_key(app.as_str())).filter_map(|(app, seen)| {
            let owner = seen.key.strip_prefix("network/deployed/")?.rsplit_once('/')?.0;
            let whose = if owner == "network" { "network" } else { own.as_deref().filter(|own| *own == owner)? };
            let why = seen.why.as_deref()?;
            (name.is_none_or(|n| n == app)).then(|| {
                json!({
                    "name": app, "for": whose, "app": format!("{owner}/apps/{app}"), "commit": seen.from["commit"],
                    "trusted": null, "requires": {}, "from": seen.from, "required_by": [],
                    "platform": { "state": "waiting_for_server", "why": format!("{app} doesn't run on this server: {}", why) },
                })
            })
        });
        let listed: Vec<Value> = listed.into_iter().chain(stopped).collect();
        json!({ "for": own, "apps": listed })
    }
}

impl Server {
    /// `call`: one call, or several at once, each by its path as `search` gives it, answered in order with `ok` and its
    /// value or its error. What isn't text of an answer, a picture, comes after as MCP's content. Fails with them all where
    /// every one failed.
    async fn code_calls(self: &Arc<Self>, calls: &Value, who: &Principal) -> Value {
        let list: Vec<Value> = match calls {
            Value::Array(list) => list.clone(),
            one => vec![one.clone()],
        };
        let named = search::named(&self.entries(&self.scripted(who, &self.seen(who.subject.as_deref()).await)));
        let answers = futures::future::join_all(list.iter().map(|request| async {
            let path = request["path"].as_str().unwrap_or_default().to_string();
            let Some(name) = named.get(&path).and_then(Value::as_str) else {
                let why = format!("{path} isn't a tool's path. search gives each exactly, as tools.gmail.search.");
                return (path, Err(why));
            };
            let input = if request["input"].is_null() { json!({}) } else { request["input"].clone() };
            let params = json!({ "name": name, "arguments": input });
            let result = Box::pin(self.tools_call(&params, who)).await;
            let answer = if result["isError"] == true { Err(search::texts(&result["content"])) } else { Ok(result) };
            (path, answer)
        }))
        .await;
        let made: Vec<Value> = answers
            .iter()
            .map(|(path, answer)| match answer {
                Ok(result) => json!({ "path": path, "ok": true, "value": search::value(result) }),
                Err(why) => json!({ "path": path, "ok": false, "error": why }),
            })
            .collect();
        if answers.iter().all(|(_, a)| a.is_err()) {
            return mcp::failure(&json!({ "name": "Error", "message": serde_json_canonicalizer::to_string(&json!({ "calls": made })).unwrap_or_default() }).to_string());
        }
        let mut result = mcp::answered(json!({ "calls": made }));
        // What isn't text of an answer, as a picture is, stays MCP's content, for whoever called to see.
        for (_, answer) in &answers {
            for part in answer.iter().flat_map(|r| r["content"].as_array().into_iter().flatten()).filter(|p| p["type"] != "text") {
                result["content"].as_array_mut().unwrap().push(part.clone());
            }
        }
        result
    }
}

impl Server {
    /// `open`: an app opened by a person, as a phone's app is: its data is made, as its requirements' are, and what it
    /// needs that they haven't allowed yet is asked for, then and there. What's asked is read again each time, never kept.
    /// Its data is `<whose>/own/<app>/`, where `opened` is written once and a Don't Allow is a blob of its own,
    /// `denied/<permission>`, so two devices that each deny one don't write over each other.
    async fn open(&self, name: &str, denied: Option<&Vec<Value>>, who: &Principal) -> Result<Value, String> {
        let app = self.served(name).ok_or_else(|| format!("There's no app named {name}"))?;
        let requires = |app: &str| -> Map<String, Value> {
            self.served(app).and_then(|a| a.described["app"]["requires"].as_object().cloned()).unwrap_or_default()
        };
        let mine = requires(name);
        // Every app it requires names, and those each requires in turn, each with why the opened app needs it: the whys of
        // its own requirements it's reached through, and for one it requires itself, what it says there.
        let reach = |from: &str| -> Vec<String> {
            let (mut seen, mut todo) = (vec![], vec![from.to_string()]);
            while let Some(next) = todo.pop() {
                if next == "core" || owns_namespace(&next) || seen.contains(&next) {
                    continue;
                }
                todo.extend(requires(&next).keys().cloned());
                seen.push(next);
            }
            seen
        };
        let mut whys: std::collections::BTreeMap<String, Vec<String>> = Default::default();
        for (required, why) in mine.iter().filter(|(n, _)| *n != "core" && !owns_namespace(n)) {
            for reached in reach(required) {
                let list = whys.entry(reached).or_default();
                let why = why.as_str().unwrap_or_default().to_string();
                if !list.contains(&why) {
                    list.push(why);
                }
            }
        }
        let closure: std::collections::BTreeMap<String, String> = whys
            .into_iter()
            .map(|(n, whys)| {
                let why = match mine.get(&n).and_then(Value::as_str) {
                    Some(own) => own.to_string(),
                    None if whys.len() == 1 => whys[0].clone(),
                    None => format!("{} and {}", whys[..whys.len() - 1].join(", "), whys[whys.len() - 1]),
                };
                (n, why)
            })
            .collect();
        let subject = who.subject.clone().unwrap_or_else(|| "network".into());
        let data = |app: &str| format!("{subject}/own/{app}/");
        let (bucket, prefix) = (self.config.bucket.clone(), data(name));
        let made: Vec<String> = closure.keys().filter(|r| self.served(r).is_some()).map(|r| data(r)).collect();
        let denied_now: Vec<String> = denied.into_iter().flatten().filter_map(|d| d.as_str().map(String::from)).collect();
        let (before, listed) = {
            let (bucket, prefix, denied_now, made) = (bucket.clone(), prefix.clone(), denied_now.clone(), made.clone());
            tokio::task::spawn_blocking(move || -> Result<(bool, Vec<String>), String> {
                use crate::database::bucket::BucketStore;
                let e = |e: anyhow::Error| e.to_string();
                let before = bucket.read(&format!("{prefix}opened")).map_err(e)?.is_some();
                let listed = bucket.list(&format!("{prefix}denied/")).map_err(e)?;
                for name in &denied_now {
                    bucket.write(&format!("{prefix}denied/{name}"), b"").map_err(e)?;
                }
                // Its requirements' data is made with it, so their scheduled jobs run for them too.
                for at in &made {
                    if bucket.read(&format!("{at}opened")).map_err(e)?.is_none() {
                        bucket.write(&format!("{at}opened"), opened().as_bytes()).map_err(e)?;
                    }
                }
                Ok((before, listed.iter().filter_map(|k| k.rsplit('/').next().map(String::from)).collect()))
            })
            .await
            .map_err(|e| e.to_string())??
        };
        // Each requirement that answers `permission` with something to ask, as its tool, its title and why it's needed.
        let about = json!({ "app": name, "requires": closure.keys().collect::<Vec<_>>() });
        let (collected, _failed) = self.heard("collect", "permission", about, who).await?;
        let mut parts: Vec<(&String, &Value)> = collected.as_object().into_iter().flatten().collect();
        parts.sort_by(|a, b| a.0.cmp(b.0));
        let permissions: Vec<Value> = parts
            .into_iter()
            .filter(|(by, part)| closure.contains_key(*by) && part["tool"].is_string())
            .map(|(by, part)| {
                let title = self.served(by).and_then(|a| a.described["app"]["title"].as_str().map(String::from)).unwrap_or(by.clone());
                json!({
                    "name": by, "title": title, "why": closure[by],
                    "tool": format!("{by}_{}", part["tool"].as_str().unwrap_or_default()),
                    "inputs": if part["inputs"].is_null() { json!({}) } else { part["inputs"].clone() },
                })
            })
            .collect();
        let all_denied: Vec<&String> = listed.iter().chain(&denied_now).collect();
        let asks: Vec<&Value> = permissions.iter().filter(|p| !all_denied.iter().any(|d| *d == p["name"].as_str().unwrap_or_default())).collect();
        if !before {
            let (bucket, at) = (bucket.clone(), format!("{prefix}opened"));
            tokio::task::spawn_blocking(move || {
                use crate::database::bucket::BucketStore;
                bucket.write(&at, opened().as_bytes()).map_err(|e| e.to_string())
            })
            .await
            .map_err(|e| e.to_string())??;
        }
        // The requirements that don't run for them, each by the app that requires it.
        let missing: Vec<Value> = mine
            .iter()
            .filter(|(n, _)| *n != "core" && !owns_namespace(n) && self.served(n).is_none())
            .map(|(n, why)| json!({ "name": n, "title": n, "by": name, "why": why }))
            .collect();
        Ok(json!({ "title": app.described["app"]["title"], "asks": asks, "missing": missing }))
    }
}

fn opened() -> String {
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    json!({ "at": at }).to_string()
}

impl Server {
    /// Whether whoever asked may act for the network as an owner of it: its first owner (`network/owner`, which Permissions
    /// records as an owner when it's set) is without asking Permissions, whose own data is what `apps_move_data` brings to
    /// Workers, and any other as the tuples say.
    pub(super) async fn owns_network(&self, who: &Principal) -> Result<(), String> {
        let actor = who.actor.as_deref().unwrap_or("network");
        if self.network_owner().await?.as_str() == Some(actor) {
            return Ok(());
        }
        self.reaches(actor, "owner", "network").await
    }

    /// `services`: the servers acting for the network, what each machine is called, and the services of the apps. An app
    /// here keeps its programs running itself (`env.PROGRAM`), so none declares a service to install.
    async fn services(&self) -> Result<Value, String> {
        let servers = self.servers().await?;
        let keys: Vec<&Value> = servers.as_array().into_iter().flatten().map(|s| &s["key"]).collect();
        let names: Map<String, Value> = servers
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|s| Some((s["key"].as_str()?.to_string(), s["name"].clone())))
            .collect();
        Ok(json!({ "server": self.config.key, "servers": keys, "names": names, "services": [] }))
    }

    /// `install_service` and `uninstall_service`: an owner of the network starts or stops an app's service on a server. No app
    /// here declares one, so what's refused is the app's having none.
    async fn service(&self, tool: &str, args: &Value, who: &Principal) -> Result<Value, String> {
        self.owns_network(who).await?;
        let name = args["app"].as_str().unwrap_or_default();
        self.served(name).ok_or_else(|| format!("There's no app named {name}"))?;
        if tool == "install_service" {
            Err(format!("network/apps/{name} has no services"))
        } else {
            Err(format!("{} of network/apps/{name} isn't installed on this server", args["service"].as_str().unwrap_or_default()))
        }
    }

    /// `add_server`: the network's edge puts a server on its list for an owner whose device signed this call: being on
    /// it is being handed its people's keys, which a hacked server alone mustn't choose.
    async fn add_server(&self, key: &str, who: &Principal) -> Result<Value, String> {
        self.owns_network(who).await?;
        let asker = who.actor.clone().or(who.subject.clone());
        let mut asked = json!({ "ask": "add_server", "who": asker, "server": key });
        if who.caller["client"]["signed"].is_object() {
            asked["signed"] = who.caller["client"]["signed"].clone();
            asked["asker"] = json!(asker);
        }
        if self.config.address.is_none() {
            return Err("The network has no address, so no edge to add a server at.".into());
        }
        let (status, answer) = self.ask_edge("/sign-in/ask", asked.to_string()).await?;
        match answer["error"].as_str() {
            Some(why) => return Err(why.to_string()),
            None if status == 200 => {}
            None => return Err(format!("The network's edge answered {status}")),
        }
        let joined = json!({ "server": key, "by": self.config.key });
        // Told to the apps that observe it: Sign-In puts the server's owner on it. Nothing it does fails the call.
        let _ = self.heard("collect", "joined", joined, who).await;
        Ok(json!({ "server": key }))
    }

    /// `remove_server`: an owner of the network takes a server off its list, which keeps its last.
    async fn remove_server(&self, key: &str, who: &Principal) -> Result<Value, String> {
        self.owns_network(who).await?;
        let (bucket, key) = (self.config.bucket.clone(), key.to_string());
        let kept = key.clone();
        let failed = tokio::task::spawn_blocking(move || -> Result<Option<String>, String> {
            use crate::database::bucket::BucketStore;
            let refused = std::sync::Mutex::new(None);
            bucket
                .update("network/servers", &|was| {
                    let listed: Vec<String> = was.and_then(|b| serde_json::from_slice(b).ok()).unwrap_or_default();
                    if listed.len() == 1 && listed[0] == key {
                        *refused.lock().unwrap() = Some("The network keeps a server. Add another before this one goes.".to_string());
                        return was.unwrap_or_default().to_vec();
                    }
                    let left: Vec<&String> = listed.iter().filter(|k| **k != key).collect();
                    serde_json::to_vec(&left).unwrap_or_default()
                })
                .map_err(|e| e.to_string())?;
            let why = refused.lock().unwrap().take();
            Ok(why)
        })
        .await
        .map_err(|e| e.to_string())??;
        match failed {
            Some(why) => Err(why),
            None => Ok(json!({ "server": kept, "server": kept })),
        }
    }
}

/// Whether One Core's own tool `name` only reads, as its listing says (`readOnlyHint`).
pub fn read_only(name: &str) -> bool {
    TOOLS.iter().any(|t| t["name"] == name && t["annotations"]["readOnlyHint"] == true)
}

/// Whether `name` is a tool of One Core's own that this server answers.
pub fn has(name: &str) -> bool {
    TOOLS.iter().any(|t| t["name"] == name)
}

/// Whether `namespace` (e.g., `"encryption"`, `"vault"`) is served by One Core itself rather than a deployed app.
pub fn owns_namespace(namespace: &str) -> bool {
    TOOLS.iter().any(|t| t["_meta"]["app"].as_str() == Some(namespace))
}

/// The namespace (`_meta.app`) of a core tool, if it belongs to a named core subsystem.
pub fn app_of(name: &str) -> Option<&'static str> {
    TOOLS.iter().find(|t| t["name"] == name).and_then(|t| t["_meta"]["app"].as_str())
}

/// Whether One Core's own tool `name` says `noStore` (its answer may not be kept unencrypted by clients or write logs).
pub fn no_store(name: &str) -> bool {
    TOOLS.iter().any(|t| t["name"] == name && t["_meta"]["noStore"] == true)
}

/// Whether One Core's own tool `name` may be called by a sharing link's holder (`byLink`).
pub fn by_link(name: &str) -> bool {
    TOOLS.iter().any(|t| t["name"] == name && t["_meta"]["byLink"] == true)
}

/// One Core's own tools that a sharing link's holder may call.
pub fn listed_by_link() -> Vec<Value> {
    TOOLS.iter().filter(|t| t["_meta"]["byLink"] == true).cloned().collect()
}

/// Whether `(app, tool)` is a mutating tool of One Core's own (for `env.APPS.call` inside a query).
pub fn is_mutation(app: &str, tool: &str) -> bool {
    if matches!(
        (app, tool),
        (
            "vault",
            "jwt" | "encrypt" | "decrypt" | "keep" | "remove" | "rename" | "contents_write" | "contents_keep" | "contents_read"
        )
    ) {
        return true;
    }
    let full = format!("{app}_{tool}");
    TOOLS.iter().any(|t| t["name"] == full && t["annotations"]["readOnlyHint"] != true)
}
