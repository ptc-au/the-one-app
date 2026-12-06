//! `search`, and the signatures `call` and `execute` write: the tools for a task among those whoever asks has, best
//! first, each with the exact way to call it, what it does, whether it only reads and whether it runs as a task, then the
//! skill of each app they're in. It ranks as the `search()` in a code mode script does (OpenCode's, `@opencode/codemode`),
//! over the same tools: BM25 over each tool's name, its app's name, its description, its inputs' names and what its app
//! says it's for, with the same weights, words and stems.
use super::Server;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::LazyLock;

/// About how much of an answer the matches may take, in characters, before their descriptions are cut short, and how
/// much their apps' skills may, best match's first, before the rest are only named.
const MATCHES: usize = 6_000;
const SKILLS: usize = 8_000;
/// OpenCode's ranking: BM25 (k1 1.2, b 0.75) with each field weighted, a query word of 4 or more letters matching longer
/// words it starts with at 0.3, and a score raised for a short name.
const WEIGHTS: [(&str, f64); 5] = [("name", 3.0), ("namespace", 2.0), ("description", 1.0), ("namespaceDescription", 0.4), ("parameters", 0.3)];
const K1: f64 = 1.2;
const B: f64 = 0.75;
const BREVITY: f64 = 0.5;
const PREFIX: f64 = 0.3;

static CAMEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[A-Za-z0-9]*[a-z0-9][A-Z][A-Za-z0-9]*").unwrap());
static HUMP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([a-z0-9])([A-Z])").unwrap());
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());
static PLAIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_$][A-Za-z0-9_$]*$").unwrap());

/// A tool as a script reaches it.
pub struct Entry {
    pub path: String,
    pub app: Option<String>,
    pub name: String,
    pub description: String,
    pub inputs: Value,
    pub outputs: Value,
    pub read_only: bool,
    pub task: bool,
    fields: Vec<(&'static str, Vec<String>)>,
    length: usize,
}

fn split(text: &str) -> Vec<String> {
    let spaced = HUMP.replace_all(text, "$1 $2").to_lowercase();
    spaced.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit())).filter(|s| !s.is_empty()).map(String::from).collect()
}

/// Plural endings only: settings is setting, statuses status, vms vm.
fn stem(word: String) -> String {
    let n = word.chars().count();
    let ends = |s: &str| word.ends_with(s);
    if n > 4 && ends("ies") {
        format!("{}y", &word[..word.len() - 3])
    } else if n > 4 && ["sses", "shes", "ches", "xes", "zes", "uses"].iter().any(|e| ends(e)) {
        word[..word.len() - 2].to_string()
    } else if n > 2 && ends("s") && !(ends("ss") || ends("us") || ends("is")) {
        word[..word.len() - 1].to_string()
    } else {
        word
    }
}

/// A text's words as OpenCode splits them: at case changes and anything but ASCII letters and digits, with each camelCase
/// word whole too, each without a plural's ending.
fn words(text: &str) -> Vec<String> {
    let whole = CAMEL.find_iter(text).map(|m| m.as_str().to_lowercase());
    split(text).into_iter().chain(whole).map(stem).collect()
}

fn f32r(n: f64) -> f64 {
    n as f32 as f64
}

/// The properties of a schema, their names.
fn property_names(schema: &Value) -> Vec<String> {
    schema["properties"].as_object().map(|p| p.keys().cloned().collect()).unwrap_or_default()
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

/// A JSON Schema as a TypeScript type, as a code mode signature shows it.
pub fn ts(schema: &Value) -> String {
    let schema = if schema.is_null() { &json!({}) } else { schema };
    let (kind, properties) = (&schema["type"], &schema["properties"]);
    if let Some(one_of) = schema["enum"].as_array().filter(|e| !e.is_empty()) {
        return one_of.iter().map(|v| v.to_string()).collect::<Vec<_>>().join(" | ");
    }
    if let Some(types) = kind.as_array().filter(|t| !t.is_empty()) {
        return types
            .iter()
            .map(|t| {
                let mut one = schema.clone();
                one["type"] = t.clone();
                ts(&one)
            })
            .collect::<Vec<_>>()
            .join(" | ");
    }
    if kind.is_null() && properties.is_null() && schema["anyOf"].is_array() {
        return schema["anyOf"].as_array().unwrap().iter().map(ts).collect::<Vec<_>>().join(" | ");
    }
    match kind.as_str() {
        Some("null") => "null".into(),
        Some("string") => "string".into(),
        Some("integer" | "number") => "number".into(),
        Some("boolean") => "boolean".into(),
        Some("array") => {
            let item = ts(&schema["items"]);
            if item.contains(' ') { format!("({item})[]") } else { format!("{item}[]") }
        }
        Some("object") | None if properties.is_object() => object(schema),
        Some("object") => "object".into(),
        _ => "unknown".into(),
    }
}

/// The inputs a schema says, those it needs first (in the order `required` has them), then the others by name.
fn inputs(schema: &Value) -> (Vec<(String, Value)>, Vec<(String, Value)>) {
    let required: Vec<&str> = schema["required"].as_array().into_iter().flatten().filter_map(|r| r.as_str()).collect();
    let properties = schema["properties"].as_object().cloned().unwrap_or_default();
    let needed = required.iter().filter_map(|n| properties.get(*n).map(|p| (n.to_string(), p.clone()))).collect();
    let mut optional: Vec<(String, Value)> = properties.into_iter().filter(|(n, _)| !required.contains(&n.as_str())).collect();
    optional.sort_by(|a, b| a.0.cmp(&b.0));
    (needed, optional)
}

fn object(schema: &Value) -> String {
    let (needed, optional) = inputs(schema);
    let fields: Vec<String> = needed
        .iter()
        .map(|(n, i)| format!("{n}: {}", ts(i)))
        .chain(optional.iter().map(|(n, i)| format!("{n}?: {}", ts(i))))
        .collect();
    if fields.is_empty() { "{}".into() } else { format!("{{ {} }}", fields.join(", ")) }
}

/// A tool's inputs as the command line takes them, those it needs first.
fn flags(schema: &Value) -> Vec<String> {
    let (needed, optional) = inputs(schema);
    needed
        .iter()
        .map(|(n, i)| format!("--{n} <{}>", ts(i)))
        .chain(optional.iter().map(|(n, i)| {
            if i["type"] == "boolean" { format!("[--{n}]") } else { format!("[--{n} <{}>]", ts(i)) }
        }))
        .collect()
}

/// A tool as `mode` (`code`, `cli`, or any other for MCP) calls it, `app`'s or One Core's own (none), with its inputs as
/// TypeScript has them, and in a script what it answers.
pub fn call(app: Option<&str>, entry: &Entry, mode: &str) -> String {
    let full = match app {
        Some(app) => format!("{app}_{}", entry.name),
        None => entry.name.clone(),
    };
    let command = format!("one {}", full.replacen('_', " ", 1));
    if mode == "cli" {
        return std::iter::once(command).chain(flags(&entry.inputs)).collect::<Vec<_>>().join(" ");
    }
    format!("{}({}): Promise<{}>", path(&entry.path), ts(&entry.inputs), ts(&entry.outputs))
}

/// Descriptions that fit in `room` characters between them: as written when they do, else each cut to its first sentence,
/// else to an equal share of the room.
fn fit(described: Vec<String>, room: i64) -> Vec<String> {
    let total = |texts: &[String]| texts.iter().map(|t| t.chars().count() as i64).sum::<i64>();
    if total(&described) <= room {
        return described;
    }
    let first: Vec<String> =
        described.iter().map(|t| format!("{}.", t.splitn(2, ". ").next().unwrap_or_default().trim_end_matches('.'))).collect();
    let share = room / (first.len().max(1) as i64);
    if total(&first) <= room {
        return first;
    }
    first
        .into_iter()
        .map(|t| {
            if t.chars().count() as i64 > share {
                let cut: String = t.chars().take((share - 3).max(0) as usize).collect();
                format!("{}...", cut.trim_end())
            } else {
                t
            }
        })
        .collect()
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
        let apps = self.apps.read().unwrap();
        let mut out: Vec<Entry> = tools
            .iter()
            .map(|listed| {
                let app = listed["_meta"]["app"].as_str().map(String::from);
                let full = listed["name"].as_str().unwrap_or_default();
                let name = match &app {
                    Some(app) => full.strip_prefix(&format!("{app}_")).unwrap_or(full).to_string(),
                    None => full.to_string(),
                };
                let description = listed["description"].as_str().unwrap_or_default().to_string();
                let about = app
                    .as_ref()
                    .and_then(|a| apps.get(a).and_then(|a| self.app_skill(a)).or_else(|| super::skills::core_skill(a)))
                    .map(|(_, d)| d);
                let task = app.is_none() && super::tasks::OWN.contains(&name.as_str());
                Entry {
                    path: app.iter().cloned().chain([name.clone()]).collect::<Vec<_>>().join("."),
                    fields: vec![
                        ("name", vec![name.clone()]),
                        ("namespace", app.iter().cloned().collect()),
                        ("description", vec![description.clone()]),
                        ("namespaceDescription", about.into_iter().collect()),
                        ("parameters", property_names(&listed["inputSchema"])),
                    ],
                    length: split(&name).len(),
                    inputs: listed["inputSchema"].clone(),
                    outputs: listed["outputSchema"].clone(),
                    read_only: listed["annotations"]["readOnlyHint"] == true,
                    app,
                    name,
                    description,
                    task,
                }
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

    /// The answer to `query`: at most `limit` of the tools, their calls written for `mode`.
    pub(super) fn search_run(&self, query: &str, limit: usize, who: &super::Principal, mode: &str, seen: &super::visible::Seen) -> String {
        let tools = self.scripted(who, seen);
        let entries = self.entries(&tools);
        let matches = rank(query, &entries);
        let matches: Vec<&Entry> = matches.into_iter().take(limit.max(1)).collect();
        let apps = self.apps.read().unwrap();
        if matches.is_empty() {
            let names: Vec<&str> = apps.keys().filter(|a| seen.contains_key(a.as_str())).map(String::as_str).collect();
            let make = if mode == "cli" {
                "If no app does it yet, make one: `one building-apps` says how.".to_string()
            } else {
                r#"If no app does it yet, make one: the skill building-apps says how, `skills { name: "building-apps" }`."#.to_string()
            };
            return format!("Nothing matches. Try other words, or an app's name: {}. {make}", names.join(", "));
        }
        let calls: Vec<String> = matches.iter().map(|e| call(e.app.as_deref(), e, mode)).collect();
        let room = MATCHES as i64 - calls.iter().map(|c| c.chars().count() as i64 + 4).sum::<i64>();
        let described = fit(matches.iter().map(|e| SPACES.replace_all(&e.description, " ").trim().to_string()).collect(), room);
        let mut lines: Vec<String> = matches
            .iter()
            .zip(&calls)
            .zip(&described)
            .map(|((e, call), about)| {
                let reads = if e.read_only { " It only reads." } else { "" };
                let task = if e.task { " It runs as a task." } else { "" };
                format!("{call}\n  {about}{reads}{task}")
            })
            .collect();
        let mut shown: Vec<&str> = vec![];
        for app in matches.iter().filter_map(|e| e.app.as_deref()) {
            if !shown.contains(&app) {
                shown.push(app);
            }
        }
        // The skill of each app (or core subsystem) a match is in, as many as fit, and how to read the rest.
        let skills: Vec<(String, String)> = shown
            .iter()
            .filter_map(|name| {
                let (title, text) = match apps.get(*name) {
                    Some(app) => (
                        app.described["app"]["title"].as_str().unwrap_or(name).to_string(),
                        self.app_skill(app)?.0,
                    ),
                    None => super::skills::core_skill_with_title(name)?,
                };
                let body = text.splitn(3, "---").nth(2).unwrap_or(&text).trim().to_string();
                Some((name.to_string(), format!("## {title} ({name})\n\n{body}")))
            })
            .collect();
        let (mut used, mut rest) = (0usize, vec![]);
        for (at, (name, text)) in skills.iter().enumerate() {
            used += text.chars().count();
            if at == 0 || used <= SKILLS {
                lines.push(text.clone());
            } else {
                rest.push(if mode == "cli" {
                    format!("`one {name}`")
                } else if apps.contains_key(name.as_str()) {
                    format!(r#"skills {{ app: "{name}", name: "{name}" }}"#)
                } else {
                    format!(r#"skills {{ name: "{name}" }}"#)
                });
            }
        }
        if !rest.is_empty() {
            lines.push(format!("The other apps' skills: {}.", rest.join(", ")));
        }
        lines.join("\n\n")
    }
}

/// The entries for `query`, best first: a query that's a tool's path is that tool alone.
fn rank<'a>(query: &str, entries: &'a [Entry]) -> Vec<&'a Entry> {
    let trimmed = query.trim();
    let wanted = trimmed.strip_prefix("tools.").unwrap_or(trimmed);
    if !wanted.is_empty()
        && let Some(exact) = entries.iter().find(|e| e.path == wanted || path(&e.path) == trimmed)
    {
        return vec![exact];
    }
    bm25(&words(wanted), entries)
}

/// What field-weighted BM25 ranks the entries by: each word's weight in each entry, rounded as OpenCode keeps it, in a
/// Float32Array, so scores, and so ties, are the same.
fn bm25<'a>(terms: &[String], entries: &'a [Entry]) -> Vec<&'a Entry> {
    if terms.is_empty() {
        return vec![];
    }
    let fields: Vec<HashMap<&str, Vec<String>>> =
        entries.iter().map(|e| e.fields.iter().map(|(f, texts)| (*f, texts.iter().flat_map(|t| words(t)).collect())).collect()).collect();
    let count = entries.len() as f64;
    let average: HashMap<&str, f64> = WEIGHTS
        .iter()
        .map(|(field, _)| {
            let total: usize = fields.iter().map(|w| w[field].len()).sum();
            (*field, if total == 0 { 1.0 } else { total as f64 / count })
        })
        .collect();
    let mut postings: HashMap<String, Vec<(usize, f64)>> = HashMap::new();
    for (position, words) in fields.iter().enumerate() {
        let mut weighted: HashMap<&str, f64> = HashMap::new();
        for (field, weight) in WEIGHTS {
            let weight = weight / (1.0 - B + B * words[field].len() as f64 / average[field]);
            for word in &words[field] {
                *weighted.entry(word).or_insert(0.0) += weight;
            }
        }
        for (word, weight) in weighted {
            postings.entry(word.to_string()).or_default().push((position, f32r(weight)));
        }
    }
    let mut scores: HashMap<usize, f64> = HashMap::new();
    for term in terms {
        let mut tries: Vec<(&str, f64)> = vec![(term, 1.0)];
        if term.chars().count() >= 4 {
            tries.extend(postings.keys().filter(|w| *w != term && w.starts_with(term.as_str())).map(|w| (w.as_str(), PREFIX)));
        }
        // Each entry counts a query word once, through its best match.
        let mut best: HashMap<usize, f64> = HashMap::new();
        for (word, factor) in tries {
            let posting = postings.get(word).map(Vec::as_slice).unwrap_or_default();
            let found = posting.len() as f64;
            let idf = (1.0 + (count - found + 0.5) / (found + 0.5)).ln();
            for (position, weight) in posting {
                let score = factor * idf * weight * (K1 + 1.0) / (weight + K1);
                let at = best.entry(*position).or_insert(0.0);
                if score > *at {
                    *at = score;
                }
            }
        }
        for (position, score) in best {
            *scores.entry(position).or_insert(0.0) += score;
        }
    }
    let mut ranked: Vec<(f64, &Entry)> =
        scores.into_iter().map(|(p, s)| (s * (1.0 + BREVITY / entries[p].length.max(1) as f64), &entries[p])).collect();
    ranked.sort_by(|(l, a), (r, b)| r.partial_cmp(l).unwrap().then_with(|| a.path.cmp(&b.path)));
    ranked.into_iter().map(|(_, e)| e).collect()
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
