//! One Core's own tools, as `core/server/lib/one_core/tools/definitions.ex` lists them: what they say of themselves is
//! `tools.json` (as MCP lists them), and what runs each is here. They're no app's: a server runs them for whoever asks,
//! and a client that runs scripts (`_meta.mode: "code"`) is listed only the four that find and call the others.
use super::{Principal, Server};
use crate::mcp;
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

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

/// The owner a subject's things are: `users/<name>`, `groups/<name>` or `network`, or none (`OneCore.User.owner/1`).
fn owner(who: &str) -> Option<String> {
    let mut parts = who.split('/');
    match (parts.next(), parts.next()) {
        (Some(kind @ ("users" | "groups")), Some(name)) => Some(format!("{kind}/{name}")),
        (Some("network"), _) => Some("network".into()),
        _ => None,
    }
}

impl Server {
    /// Calls one of One Core's tools for `who`, or says it isn't one with `None`.
    pub(super) async fn core_call(&self, name: &str, args: &Value, who: &Principal) -> Option<Value> {
        let tool = TOOLS.iter().find(|t| t["name"] == name)?;
        if let Err(why) = mcp::check(&tool["inputSchema"], args) {
            return Some(mcp::invalid(&why));
        }
        let refused = |why: String| mcp::failure(&json!({ "name": "RefusedError", "message": why }).to_string());
        Some(match name {
            "apps" => mcp::answered(self.apps_listed(args["name"].as_str(), who)),
            "skills" => match self.skills_run(args) {
                Ok(answer) => mcp::answered(answer),
                Err(why) => refused(why),
            },
            "upload" => match self.upload(args["app"].as_str().unwrap_or_default(), who) {
                Ok(link) => mcp::answered(link),
                Err(why) => refused(why),
            },
            _ => return None,
        })
    }

    /// `apps`: the apps that run for whoever asks, by name, with their trust, where each came from and which others
    /// need it, directly or through another.
    fn apps_listed(&self, name: Option<&str>, who: &Principal) -> Value {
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
            .map(|(app, served)| {
                let from = if served.from.is_null() { Value::Null } else { served.from.clone() };
                json!({
                    "name": app,
                    "for": "network",
                    "app": format!("network/apps/{app}"),
                    "commit": from["commit"],
                    "trusted": served.untrusted.is_none(),
                    "requires": requires(served),
                    "platform": { "state": "runs", "why": null },
                    "from": from,
                    "required_by": required_by(app),
                })
            })
            .collect();
        json!({ "for": who.subject.as_deref().and_then(owner), "apps": listed })
    }
}
