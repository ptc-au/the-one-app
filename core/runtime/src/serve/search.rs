//! `search` (the edge answers it, `core/edge/search/search.ts`, over the tools whoever asks has, which this lists), and the
//! tools a code mode script reaches, `call` and `execute`, by their paths there.
use super::Server;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

static PLAIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_$][A-Za-z0-9_$]*$").unwrap());

/// A tool as a script reaches it.
pub struct Entry {
    pub path: String,
    pub app: Option<String>,
    pub name: String,
}

/// A tool's path in a code mode script: `tools.gmail.search`, `tools["google-calendar"].events`, `tools.deploy`.
pub fn path(dotted: &str) -> String {
    let mut out = "tools".to_string();
    for segment in dotted.split('.') {
        if PLAIN.is_match(segment) {
            out.push('.');
            out.push_str(segment);
        } else {
            out.push_str(&format!("[{}]", Value::String(segment.into())));
        }
    }
    out
}

impl Server {
    /// The tools a script has, and `search` finds among: those every client is listed but code mode's own, and but those
    /// a device fills in with what only it holds, which a script on a server has none of.
    pub(super) fn scripted(&self, who: &super::Principal, seen: &super::visible::Seen) -> Vec<Value> {
        self.listed(who, None, seen)
            .into_iter()
            .filter(|t| {
                !t["inputSchema"]["properties"]
                    .as_object()
                    .into_iter()
                    .flat_map(|p| p.values())
                    .any(|p| matches!(p["format"].as_str(), Some("device" | "device-name")))
            })
            .collect()
    }

    /// Each tool as a script reaches it, by its path there, in order of it.
    pub(super) fn entries(&self, tools: &[Value]) -> Vec<Entry> {
        let mut out: Vec<Entry> = tools
            .iter()
            .map(|listed| {
                let app = listed["_meta"]["app"].as_str().map(String::from);
                let full = listed["name"].as_str().unwrap_or_default();
                let name = match &app {
                    Some(app) => full.strip_prefix(&format!("{app}_")).unwrap_or(full).to_string(),
                    None => full.to_string(),
                };
                Entry { path: app.iter().cloned().chain([name.clone()]).collect::<Vec<_>>().join("."), app, name }
            })
            .collect();
        out.sort_by(|a, b| a.path.cmp(&b.path));
        out
    }

    /// An app's own skill: its path's text and description, if it has one.
    pub(super) fn app_skill(&self, app: &super::Served) -> Option<(String, String)> {
        let text = std::fs::read_to_string(app.folder.join("SKILL.md")).ok()?;
        let frontmatter = super::skills::read(&app.name, &text).ok()?;
        Some((text, frontmatter["description"].as_str()?.to_string()))
    }

    /// The answer to `query`: at most `limit` of the tools, their calls written for `mode`, which the edge ranks and writes.
    pub(super) async fn search_run(&self, query: &str, limit: usize, who: &super::Principal, mode: &str, seen: &super::visible::Seen) -> Result<String, String> {
        let tools = self.scripted(who, seen);
        let (apps, titles): (Vec<String>, Map<String, Value>) = {
            let apps = self.apps.read().unwrap();
            let titles = apps.values().filter_map(|a| Some((a.name.clone(), a.described["app"]["title"].clone())).filter(|(_, t)| t.is_string())).collect();
            (apps.keys().filter(|a| seen.contains_key(a.as_str())).cloned().collect(), titles)
        };
        let body = json!({ "query": query, "limit": limit, "mode": mode, "tools": tools, "apps": apps, "titles": titles, "tasks": super::tasks::OWN });
        let text = self.at_edge("/network/search", body).await?;
        Ok(text.as_str().unwrap_or_default().to_string())
    }
}

/// The text of what a call answered, as JSON has it: its `structuredContent`, or its text, as JSON where it is.
pub fn value(result: &Value) -> Value {
    if let Some(structured) = result.get("structuredContent").filter(|s| !s.is_null()) {
        return structured.clone();
    }
    let text = texts(&result["content"]);
    serde_json::from_str(&text).unwrap_or(Value::String(text))
}

pub fn texts(content: &Value) -> String {
    content.as_array().into_iter().flatten().filter(|c| c["type"] == "text").filter_map(|c| c["text"].as_str()).collect::<Vec<_>>().join("\n")
}

/// Not every tool's arguments: a script's call as `call` takes it.
pub fn named(entries: &[Entry]) -> Map<String, Value> {
    let mut out = Map::new();
    for e in entries {
        let full = match &e.app {
            Some(app) => format!("{app}_{}", e.name),
            None => e.name.clone(),
        };
        for path in [path(&e.path), e.path.clone()] {
            out.insert(path, Value::String(full.clone()));
        }
    }
    out
}
