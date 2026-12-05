//! Skills: text for agents on when and how to use an app's tools, each a `SKILL.md` as Agent Skills has it
//! (https://agentskills.io/specification), at `skill://<path>/<file>`. Whoever asks sees One Core's own (`building-apps`,
//! `adding-apps`, the UI library's `ui`, and Solid's and `design` beneath it) and each app's: its `SKILL.md`, and a folder
//! of `skills/` each. An app's path is `<name it runs by>/<its own name>/…`, and a skill's name is its folder's.
use super::Server;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;

const BUILDING_APPS: &str = include_str!("../../SKILL.md");
const ADDING_APPS: &str = include_str!("../../skills/adding-apps/SKILL.md");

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

/// A skill's frontmatter, or why its `SKILL.md` isn't one: as `OneCore.Skills.read/2` says.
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
    let segments_ok = name
        .split(['-', '.'])
        .all(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()));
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
        let name = if at.is_empty() {
            root.to_string()
        } else {
            at.trim_end_matches('/').rsplit('/').next().unwrap_or_default().to_string()
        };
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
        let path = std::iter::once(prefix.to_string())
            .chain(at.split('/').filter(|s| !s.is_empty()).map(String::from))
            .collect::<Vec<_>>()
            .join("/");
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
            From::Folder(folder) => (file == "SKILL.md" || self.files.iter().any(|(f, ..)| f == file))
                .then(|| std::fs::read_to_string(folder.join(format!("{}{file}", self.at))).ok())
                .flatten(),
        }
    }
}

impl Server {
    /// Every skill there is, One Core's own first, then the UI library's, then each app's in the order of their names.
    pub fn skills_found(&self, seen: &super::visible::Seen) -> Vec<Skill> {
        let mut found = vec![own("building-apps", BUILDING_APPS), own("adding-apps", ADDING_APPS)];
        for skill in in_folder(&self.library().folder, "ui", "ui", None) {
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
}
