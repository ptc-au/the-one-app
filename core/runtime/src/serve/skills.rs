//! Skills: text for agents on when and how to use an app's tools, each a `SKILL.md` as Agent Skills has it
//! (https://agentskills.io/specification), at `skill://<path>/<file>`. Whoever asks sees One Core's own (`building-apps`,
//! `adding-apps`, the UI library's `ui`, and Solid's and `design` beneath it) and each app's: its `SKILL.md`, and a folder
//! of `skills/` each. An app's path is `<name it runs by>/<its own name>/…`, and a skill's name is its folder's.
use super::{Principal, Server};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path;

const BUILDING_APPS: &str = include_str!("../../SKILL.md");
const ADDING_APPS: &str = include_str!("../../skills/adding-apps/SKILL.md");
const ENCRYPTION: &str = include_str!("../../skills/encryption/SKILL.md");
const VAULT: &str = include_str!("../../skills/vault/SKILL.md");
const PERMISSIONS: &str = include_str!("../../skills/permissions/SKILL.md");
const SOFT_DELETE: &str = include_str!("../../skills/soft-delete/SKILL.md");

/// One Core's own subsystem skills, keyed by tool namespace (`_meta.app`).
pub fn core_skill(name: &str) -> Option<(String, String)> {
    let text = match name {
        "encryption" => ENCRYPTION,
        "vault" => VAULT,
        "permissions" => PERMISSIONS,
        "soft-delete" => SOFT_DELETE,
        _ => return None,
    };
    let frontmatter = read(name, text).ok()?;
    Some((text.to_string(), frontmatter["description"].as_str()?.to_string()))
}

/// Title and full `SKILL.md` text for a core subsystem skill.
pub fn core_skill_with_title(name: &str) -> Option<(String, String)> {
    let (text, _) = core_skill(name)?;
    let frontmatter = read(name, &text).ok()?;
    let title = frontmatter["metadata"]["title"].as_str().unwrap_or(name).to_string();
    Some((title, text))
}

/// Where a skill's files are read from.
enum From {
    Text(&'static str),
    Folder(std::path::PathBuf),
}

/// A skill found: its path, its folder's path under its source (`""` or `skills/<name>/`), its frontmatter, its other
/// files and where they come from.
pub struct Skill {
    pub path: String,
    pub app: Option<String>,
    pub name: String,
    pub frontmatter: Value,
    pub digest: String,
    pub size: usize,
    pub files: Vec<(String, String, usize)>,
    from: From,
    at: String,
}

fn digest(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

/// A skill's frontmatter, or why its `SKILL.md` isn't one.
pub fn read(name: &str, text: &str) -> Result<Value, String> {
    let example = format!("---\nname: {name}\ndescription: Read before ...\n---");
    let yaml = text.strip_prefix("---\n").and_then(|rest| rest.split_once("\n---")).map(|(yaml, _)| yaml);
    let Some(yaml) = yaml else {
        return Err(format!(
            "SKILL.md doesn't start with its skill's name and when an agent should read it, between two lines of `---`.\n\n{example}"
        ));
    };
    let frontmatter: Value = serde_yaml_ng::from_str(yaml)
        .map_err(|e| format!("SKILL.md's first lines, between its two lines of `---`, aren't YAML: {e}"))?;
    let (named, description) = (frontmatter["name"].as_str(), frontmatter["description"].as_str());
    let (Some(named), Some(description)) = (named, description) else {
        let missing: Vec<&str> = ["name", "description"].into_iter().filter(|k| frontmatter.get(k).is_none()).collect();
        return Err(format!(
            "SKILL.md's first lines, between its two lines of `---`, lack {}.\n\n{example}",
            missing.join(" and ")
        ));
    };
    if named != name {
        return Err(format!(
            "SKILL.md names its skill {named:?}. A skill is named as its folder is, the app's at its root: `name: {name}`."
        ));
    }
    // Agent Skills names have no dots, but Solid's skills are named for its version (`solid-2.0`).
    let segments_ok = name.split(['-', '.']).all(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()));
    if !(segments_ok && name.len() <= 64) {
        return Err(format!(
            "A skill's name is at most 64 lowercase letters, digits and single hyphens or dots, which {name} isn't. An app by that name has no SKILL.md."
        ));
    }
    if description.trim().is_empty() || description.chars().count() > 1024 {
        return Err("SKILL.md's `description` says when an agent should read it, in at most 1024 characters.".into());
    }
    Ok(frontmatter)
}

/// Every file under `folder`, by its path from there, sorted.
fn tree(folder: &Path) -> Vec<String> {
    let mut out = vec![];
    let mut walk = vec![folder.to_path_buf()];
    while let Some(at) = walk.pop() {
        for entry in std::fs::read_dir(&at).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk.push(path);
            } else if let Ok(rel) = path.strip_prefix(folder) {
                out.push(rel.to_string_lossy().into_owned());
            }
        }
    }
    out.sort();
    out
}

/// The skills in a folder's files: its root's, named `root`, and each folder of `skills/`, named for it.
fn in_folder(folder: &Path, root: &str, prefix: &str, app: Option<&str>) -> Vec<Skill> {
    let files = tree(folder);
    let mut ats: Vec<String> = files
        .iter()
        .filter_map(|f| {
            let rest = f.strip_prefix("skills/")?;
            Some(format!("skills/{}/", rest.split('/').next()?))
        })
        .collect();
    ats.sort();
    ats.dedup();
    if files.iter().any(|f| f == "SKILL.md") {
        ats.insert(0, String::new());
    }
    let mut found = vec![];
    for at in ats {
        let name = if at.is_empty() { root.to_string() } else { at.trim_end_matches('/').rsplit('/').next().unwrap_or_default().to_string() };
        let Ok(text) = std::fs::read_to_string(folder.join(format!("{at}SKILL.md"))) else { continue };
        let Ok(frontmatter) = read(&name, &text) else { continue };
        let others = files
            .iter()
            // The app's own skill has no other files: what's beside it is its code. A skill of `skills/` has its folder's.
            .filter(|f| !at.is_empty() && f.starts_with(&at) && **f != format!("{at}SKILL.md"))
            .filter_map(|f| {
                let bytes = std::fs::read(folder.join(f)).ok()?;
                Some((f[at.len()..].to_string(), digest(&bytes), bytes.len()))
            })
            .collect();
        let path = std::iter::once(prefix.to_string()).chain(at.split('/').filter(|s| !s.is_empty()).map(String::from)).collect::<Vec<_>>().join("/");
        found.push(Skill {
            path,
            app: app.map(String::from),
            name,
            frontmatter,
            digest: digest(text.as_bytes()),
            size: text.len(),
            files: others,
            from: From::Folder(folder.to_path_buf()),
            at,
        });
    }
    found
}

fn own(name: &str, text: &'static str) -> Skill {
    Skill {
        path: name.into(),
        app: None,
        name: name.into(),
        frontmatter: read(name, text).expect("One Core's own skills are skills"),
        digest: digest(text.as_bytes()),
        size: text.len(),
        files: vec![],
        from: From::Text(text),
        at: String::new(),
    }
}

impl Skill {
    /// A file of it by its path in its folder (`SKILL.md` too), or none.
    fn file(&self, file: &str) -> Option<String> {
        match &self.from {
            From::Text(text) => (file == "SKILL.md").then(|| text.to_string()),
            From::Folder(folder) => {
                (file == "SKILL.md" || self.files.iter().any(|(f, ..)| f == file))
                    .then(|| std::fs::read_to_string(folder.join(format!("{}{file}", self.at))).ok())
                    .flatten()
            }
        }
    }
}

impl Server {
    /// Every skill there is, One Core's own first, then the UI library's, then each app's in the order of their names.
    pub fn skills_found(&self, seen: &super::visible::Seen) -> Vec<Skill> {
        let mut found = vec![
            own("building-apps", BUILDING_APPS),
            own("adding-apps", ADDING_APPS),
            own("encryption", ENCRYPTION),
            own("vault", VAULT),
            own("permissions", PERMISSIONS),
            own("soft-delete", SOFT_DELETE),
        ];
        for skill in in_folder(&self.code().library().folder, "ui", "ui", None) {
            found.push(skill);
        }
        let apps = self.apps.read().unwrap();
        for (name, app) in apps.iter().filter(|(name, _)| seen.contains_key(*name)) {
            found.extend(in_folder(&app.folder, name, &format!("{name}/{name}"), Some(name)));
        }
        found
    }

    /// `skills`: the skills there are, or one app's, or one skill's file. Gives its answer or why it can't.
    pub fn skills_run(&self, inputs: &Value, seen: &super::visible::Seen) -> Result<Value, String> {
        let found = self.skills_found(seen);
        let (app, name, file) = (inputs["app"].as_str(), inputs["name"].as_str(), inputs["file"].as_str());
        let listed: Vec<&Skill> = found.iter().filter(|s| app.is_none_or(|a| s.app.as_deref() == Some(a))).collect();
        let named: Vec<&Skill> = listed.iter().copied().filter(|s| name.is_none_or(|n| s.name == n)).collect();
        match (name, named.as_slice()) {
            (None, _) if file.is_some() => {
                Err(r#"file is one of a skill's files, so it needs the skill's name: { name: "building-apps", file: "..." }."#.into())
            }
            (None, []) => Err(format!("{} has no skills here. skills {{}} lists every one.", app.unwrap_or_default())),
            (None, skills) => {
                let list: Vec<Value> = skills
                    .iter()
                    .map(|s| {
                        let mut skill = serde_json::Map::new();
                        if let Some(app) = &s.app {
                            skill.insert("app".into(), json!(app));
                        }
                        skill.insert("name".into(), s.frontmatter["name"].clone());
                        skill.insert("description".into(), s.frontmatter["description"].clone());
                        if !s.files.is_empty() {
                            skill.insert("files".into(), json!(s.files.iter().map(|f| &f.0).collect::<Vec<_>>()));
                        }
                        Value::Object(skill)
                    })
                    .collect();
                Ok(json!({ "skills": list }))
            }
            (Some(name), []) => Err(format!(
                "There's no skill {name}{}. skills {{}} lists every one.",
                app.map(|a| format!(" in {a}")).unwrap_or_default()
            )),
            (Some(_), [skill]) => {
                let file = file.unwrap_or("SKILL.md");
                skill.file(file).map(|text| json!({ "text": text })).ok_or_else(|| {
                    format!("{} has no file {file}. Its files: {}", skill.name, skill.files.iter().map(|f| f.0.as_str()).collect::<Vec<_>>().join(", "))
                })
            }
            (Some(name), several) => Err(format!(
                "Several apps have a skill {name}: say which, as app, one of {}.",
                several.iter().filter_map(|s| s.app.as_deref()).collect::<Vec<_>>().join(", ")
            )),
        }
    }

    /// `agent_files`: the files and skill folders each device writes where its agent tools read them — this network's
    /// own skills (every app's `SKILL.md` plus One Core's own, and the network's root index skill) and whatever apps
    /// visible to `who` offer via the `agent_files` hook.
    pub async fn agent_files(&self, who: &Principal) -> Value {
        let seen = self.seen(who.subject.as_deref()).await;
        let mut files: Vec<Value> = Vec::new();
        let mut skill_sets: Vec<Value> = Vec::new();
        if let Some(network) = self.network_skills(&seen) {
            skill_sets.push(network);
        }
        let mut errors: Vec<String> = Vec::new();
        match self.heard("collect", "agent_files", json!({}), who).await {
            Ok((Value::Object(answers), unheard)) => {
                for (_app, answer) in answers {
                    if let Some(list) = answer["files"].as_array() {
                        files.extend(list.iter().filter(|v| v.is_object()).cloned());
                    }
                    if answer["skills"].is_object() {
                        skill_sets.push(answer["skills"].clone());
                    }
                    if let Some(list) = answer["skillSets"].as_array() {
                        skill_sets.extend(list.iter().filter(|v| v.is_object()).cloned());
                    }
                }
                for (app, why) in unheard {
                    errors.push(format!("{app}: {why}"));
                }
            }
            Ok((_, unheard)) => {
                for (app, why) in unheard {
                    errors.push(format!("{app}: {why}"));
                }
            }
            Err(why) => errors.push(why),
        }
        json!({ "files": files, "skillSets": skill_sets, "errors": errors })
    }

    /// This network's skills as a skill set for devices: each app's skill and One Core's own, named `<network>-<app>`,
    /// plus a root index skill named `<network>`.
    fn network_skills(&self, seen: &super::visible::Seen) -> Option<Value> {
        let address = self.config.address.as_deref()?;
        let host = url::Url::parse(address).ok().and_then(|u| u.host_str().map(String::from))?;
        let net_name = kebab(&host);
        if net_name.is_empty() {
            return None;
        }
        let mut folders: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
        let mut descriptions: BTreeMap<String, String> = BTreeMap::new();
        for skill in self.skills_found(seen) {
            let top = skill.app.as_deref().unwrap_or_else(|| skill.path.split('/').next().unwrap_or(&skill.name));
            let folder = format!("{net_name}-{}", kebab(top));
            if let Some(text) = skill.file("SKILL.md") {
                let rel = if skill.at.is_empty() { "SKILL.md".to_string() } else { format!("{}SKILL.md", skill.at) };
                folders.entry(folder.clone()).or_default().insert(rel, text);
                if skill.at.is_empty() {
                    descriptions.insert(folder.clone(), skill.frontmatter["description"].as_str().unwrap_or("").to_string());
                }
            }
            for (file, ..) in &skill.files {
                if let Some(text) = skill.file(file) {
                    folders.entry(folder.clone()).or_default().insert(format!("{}{file}", skill.at), text);
                }
            }
        }
        for (folder, files) in &mut folders {
            if let Some(text) = files.get_mut("SKILL.md") {
                *text = rename_frontmatter(text, folder);
            }
        }
        let root = root_skill(&host, &net_name, &folders, &descriptions);
        folders.insert(net_name, root);
        Some(json!({
            "mark": ".agent-skills",
            "marker": format!("Agent Skills writes this skill for {host}, from what its app says, and keeps it current. Delete this file to take the folder over.\n"),
            "match": "exact",
            "roots": ["claude", "agents"],
            "skills": folders,
        }))
    }
}

fn kebab(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut dash = false;
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            if dash && !out.is_empty() {
                out.push('-');
            }
            out.push(ch.to_ascii_lowercase());
            dash = false;
        } else {
            dash = true;
        }
    }
    out
}

fn rename_frontmatter(text: &str, folder: &str) -> String {
    let Some(rest) = text.strip_prefix("---\n").or_else(|| text.strip_prefix("---\r\n")) else {
        return text.to_string();
    };
    let prefix_len = text.len() - rest.len();
    let mut out = String::with_capacity(text.len() + folder.len());
    out.push_str(&text[..prefix_len]);
    let mut replaced = false;
    let mut pos = 0;
    for line in rest.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if !replaced && trimmed == "---" {
            out.push_str(&rest[pos..]);
            return out;
        }
        if !replaced && trimmed.starts_with("name:") {
            let ending = &line[trimmed.len()..];
            out.push_str("name: ");
            out.push_str(folder);
            out.push_str(ending);
            replaced = true;
        } else {
            out.push_str(line);
        }
        pos += line.len();
    }
    out
}

fn root_skill(
    host: &str,
    name: &str,
    skills: &BTreeMap<String, BTreeMap<String, String>>,
    descriptions: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let desc = serde_json::to_string(&format!(
        "Read before using the network of the One App at {host}, by its MCP tools (<app>_<tool>) or the `one` command, and whenever the user mentions the One App or wants something done with what they keep there: their email, messages, calendar, files, devices, keys and more. It lists a skill for each of its apps."
    ))
    .unwrap_or_default();
    let mut lines = vec![
        "---".to_string(),
        format!("name: {name}"),
        format!("description: {desc}"),
        "---".to_string(),
        String::new(),
        format!("# {host}"),
        String::new(),
        "This is a network of the One App: what one user, family or workplace keeps and makes, which you use as whoever you".to_string(),
        "act for. Its tools are its apps', each the MCP tool `<app>_<tool>` and the command `one <app> <tool>`".to_string(),
        "(`--help` says what it takes), and One Core's own, which add and remove apps, servers and services.".to_string(),
        String::new(),
        "Read an app's skill before using its tools. Each is a skill here:".to_string(),
        String::new(),
    ];
    for (folder, files) in skills {
        if files.contains_key("SKILL.md") {
            let description = descriptions.get(folder).map(String::as_str).unwrap_or("");
            lines.push(format!("- `{folder}`: {description}"));
        }
    }
    lines.push(String::new());
    BTreeMap::from([("SKILL.md".to_string(), lines.join("\n"))])
}
