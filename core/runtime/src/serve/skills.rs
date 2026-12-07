//! Skills: text for agents on when and how to use an app's tools, each a `SKILL.md` as Agent Skills has it
//! (https://agentskills.io/specification). The edge answers `skills` and `search` and writes the network's skill set
//! (`core/edge/skills/`, `core/edge/search/`); this is what the server still reads of one: One Core's own subsystem
//! skills, and an app's `SKILL.md` as its manifest's description.
use super::{Principal, Server};
use serde_json::{Value, json};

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

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

impl Server {
    /// Asks the network's edge `path` with `body`, as this server, and gives its `value`, or the refusal it says.
    pub(super) async fn at_edge(&self, path: &str, body: Value) -> Result<Value, String> {
        let address = self.config.address.clone().ok_or_else(|| refused("This network has no edge"))?;
        let secret = self.secret().map_err(refused)?;
        let (status, answer) = crate::bindings::edge::run(&address, path, body.to_string(), &secret, "network").await?;
        if status != 200 {
            return Err(format!("the network's edge answered {status}: {answer}"));
        }
        match answer["refused"].as_str() {
            Some(why) => Err(refused(why)),
            None => Ok(answer["value"].clone()),
        }
    }

    /// `agent_files`: the files and skill folders each device writes where its agent tools read them — this network's
    /// own skills (every app's `SKILL.md` plus One Core's own, and the network's root index skill, which the edge
    /// makes) and whatever apps visible to `who` offer via the `agent_files` hook.
    pub async fn agent_files(&self, who: &Principal) -> Value {
        let seen = self.seen(who.subject.as_deref()).await;
        let mut files: Vec<Value> = Vec::new();
        let mut skill_sets: Vec<Value> = Vec::new();
        let mut errors: Vec<String> = Vec::new();
        let seen: Vec<&String> = seen.keys().collect();
        match self.at_edge("/network/agent-skills", json!({ "address": self.config.address, "seen": seen })).await {
            Ok(Value::Null) => {}
            Ok(network) => skill_sets.push(network),
            Err(why) => errors.push(why),
        }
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
}
