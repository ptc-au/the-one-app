//! The files its person's agent tools read in their home folder, kept as their network says, by the program that's
//! this device: the desktop app on a computer, and `one serve run` on a headless server. It reads what the network
//! keeps through a view (`Subscription`), so its servers tell it when that changes (`notifications/one/changed`) and it
//! asks again only then, never on a timer: One Core's `agent_files` tool returns the network's own skills and whatever
//! files or skill folders any app visible to the person offers through the `agent_files` hook. Every minute it writes
//! again from what it holds, with no call, so a file deleted on the device is back within one.
//!
//! A tool that isn't on the device has no folder, and gets nothing. A skill's folder is written whole beside it and
//! moved in, so an agent tool never reads half of one. A file is written, or replaced with a link, only if it's missing
//! or what's under its leading comment is a revision the app has written, and a skill's folder only if it has the mark
//! of the owner that writes it, so what's edited on the device is never overwritten and says so once. A folder without
//! the mark is left alone, so a person takes one over by deleting its mark file.

use std::collections::{BTreeMap, HashSet};
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use std::{env, fs, io};

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{Notify, broadcast};

use crate::{Changed, Client, Subscription};

/// How long it waits between writing, which is also how long a file deleted on the device is gone, and between asking
/// again after a network that couldn't be reached.
const EVERY: Duration = Duration::from_secs(60);

/// One Core's tool that returns the network's skills and every app's `agent_files` hook output.
const TOOL: &str = "agent_files";

/// Each skill's files' text by their paths in it, by the skill's folder name.
type Skills = BTreeMap<String, BTreeMap<String, String>>;

/// What `agent_files` returns: individual synced files and sets of skill folders.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bundle {
    #[serde(default)]
    files: Vec<SyncedFile>,
    #[serde(default)]
    skill_sets: Vec<SkillSet>,
    #[serde(default)]
    errors: Vec<String>,
}

/// A file kept in the user's home folder, with optional symlinks pointing to it and prior revisions safe to overwrite.
#[derive(Clone, Deserialize)]
struct SyncedFile {
    path: String,
    content: String,
    #[serde(default)]
    revisions: Vec<String>,
    #[serde(default)]
    links: Vec<String>,
}

/// How a skill set recognizes folders it owns.
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum MatchMode {
    #[default]
    Exact,
    Exists,
}

fn default_roots() -> Vec<String> {
    vec!["claude".into(), "agents".into()]
}

/// A set of skill folders owned by one source (the network or an app), identified by its mark file.
#[derive(Clone, Deserialize)]
struct SkillSet {
    mark: String,
    marker: String,
    #[serde(rename = "match", default)]
    match_mode: MatchMode,
    #[serde(default)]
    takeover: Vec<String>,
    #[serde(default = "default_roots")]
    roots: Vec<String>,
    #[serde(default)]
    skills: Skills,
}

impl SkillSet {
    /// Whether `folder` is one this owner wrote.
    fn wrote(&self, folder: &Path) -> bool {
        match self.match_mode {
            MatchMode::Exists => folder.join(&self.mark).is_file(),
            MatchMode::Exact => fs::read_to_string(folder.join(&self.mark)).is_ok_and(|said| said == self.marker),
        }
    }

    /// Whether `folder` has a legacy mark this owner is taking over.
    fn before(&self, folder: &Path) -> bool {
        self.takeover.iter().any(|mark| single_name(mark) && folder.join(mark).is_file())
    }
}

/// Keeps the files for as long as the program runs, for a network that's somewhere: one on this machine, as a developer
/// starts to try a change (`tooling/network`), isn't one agent tools elsewhere in the home folder should follow.
pub fn keep(client: Arc<Client>) {
    let here = client.address().is_none_or(|address| {
        let host = address.split("//").last().unwrap_or_default().split([':', '/']).next().unwrap_or_default();
        matches!(host, "localhost" | "127.0.0.1" | "[::1]")
    });
    if here {
        return;
    }
    tokio::spawn(async move {
        let told = Arc::new(Notify::new());
        let view = Subscription::new(client.clone(), {
            let told = told.clone();
            move || told.notify_one()
        });
        let mut notices = client.notifications();
        let mut held: Option<Bundle> = None;
        let mut said = HashSet::new();
        let mut asking = true;
        loop {
            if asking {
                match ask(&client, &view, &mut held).await {
                    Ok(()) => {
                        asking = false;
                        if let Some(bundle) = &held {
                            for why in &bundle.errors {
                                say(&client, &mut said, "one.agent_files.asking", None, why, true);
                            }
                        }
                    }
                    Err(why) => {
                        // What couldn't be asked isn't read by the view yet, so no notice says when to ask it again.
                        asking = true;
                        say(&client, &mut said, "one.agent_files.asking", None, &format!("{why:#}"), true);
                    }
                }
            }
            if let Some(now) = held.clone() {
                let written = tokio::task::spawn_blocking(move || write(&now)).await;
                match written {
                    Ok(Ok(problems)) => {
                        for problem in problems {
                            say(&client, &mut said, "one.agent_files.left_alone", Some(&problem.file), &problem.why, false);
                        }
                    }
                    Ok(Err(why)) => say(&client, &mut said, "one.agent_files.writing", None, &why.to_string(), true),
                    Err(why) => say(&client, &mut said, "one.agent_files.writing", None, &why.to_string(), true),
                }
            }
            tokio::select! {
                // The view says when what it read changed, once the notice below has it asked again.
                () = told.notified() => asking = true,
                () = tokio::time::sleep(EVERY) => {}
                heard = notices.recv() => for changed in changes(heard, &mut notices).await {
                    view.refresh(&changed).await;
                },
            }
        }
    });
}

/// How long the notices must stop for before what they said is read: a release says one for each app it deploys, a
/// second apart, and each read of both would come back the same, 24 in 12 s on a device (PTC, 5 Dec).
const SETTLED: Duration = Duration::from_secs(3);
/// The longest it waits for them to stop.
const MOST: Duration = Duration::from_secs(30);

/// What the servers said changed, from the notice just heard and those that come until they stop, each once: as the
/// app's windows are, only the views that read it are asked again. A notice missed, as one dropped for a slow reader,
/// may have said anything.
async fn changes(heard: Result<(String, Value), broadcast::error::RecvError>, notices: &mut broadcast::Receiver<(String, Value)>) -> HashSet<Changed> {
    let mut changes = HashSet::new();
    let mut hear = |heard: Result<(String, Value), broadcast::error::RecvError>| match heard {
        Ok((_, message)) if message["method"] == "notifications/one/changed" => {
            changes.insert(Changed::of(&message["params"]));
        }
        Ok(_) => {}
        Err(broadcast::error::RecvError::Lagged(_)) => {
            changes.insert(Changed::Anything);
        }
        Err(broadcast::error::RecvError::Closed) => {}
    };
    hear(heard);
    let until = tokio::time::Instant::now() + MOST;
    while let Ok(heard) = tokio::time::timeout_at(until.min(tokio::time::Instant::now() + SETTLED), notices.recv()).await {
        let closed = matches!(heard, Err(broadcast::error::RecvError::Closed));
        hear(heard);
        if closed {
            break;
        }
    }
    changes
}

/// Reports a problem once, not every minute.
fn say(client: &Client, said: &mut HashSet<String>, name: &str, file: Option<&Path>, why: &str, error: bool) {
    let attributes = json!({"file": file.map(|file| file.display().to_string()), "why": why});
    if said.insert(format!("{name} {attributes}")) {
        let mut record = json!({"name": name, "attributes": attributes});
        if error {
            record["error"] = json!(why);
        }
        client.report(record);
    }
}

/// Reads `agent_files` through the view, and keeps it in `held`. The view asks again as the network says it changed, in
/// the background (`rpc::background`): what it reads changes only through calls that wake the network.
async fn ask(client: &Client, view: &Arc<Subscription>, held: &mut Option<Bundle>) -> Result<()> {
    if !client.lists(TOOL).await {
        return Ok(());
    }
    // Boxed, as a view asking may ask again from within itself, which has no end to compute a size for.
    let result = Box::pin(view.request("tools/call", json!({"name": TOOL, "arguments": {}, "_meta": {"background": true}}))).await?;
    if result["isError"] == true {
        bail!("{TOOL}: {}", result["content"][0]["text"].as_str().unwrap_or("it refused"));
    }
    *held = Some(serde_json::from_value(result["structuredContent"].clone()).with_context(|| format!("{TOOL}'s answer"))?);
    Ok(())
}

/// A file or folder left as it was, and why.
struct Problem {
    file: PathBuf,
    why: String,
}

fn left(problems: &mut Vec<Problem>, file: &Path, why: &str) {
    problems.push(Problem { file: file.to_owned(), why: why.to_owned() });
}

fn write(bundle: &Bundle) -> io::Result<Vec<Problem>> {
    let home = dirs::home_dir().ok_or_else(|| io::Error::other("this user has no home folder"))?;
    let claude = env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or_else(|| home.join(".claude"));
    let codex = env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".codex"));
    write_at(&home, &claude, &codex, bundle)
}

fn write_at(home: &Path, claude: &Path, codex: &Path, bundle: &Bundle) -> io::Result<Vec<Problem>> {
    let mut problems = Vec::new();
    for file in &bundle.files {
        keep_file(home, claude, codex, file, &mut problems)?;
    }
    for set in &bundle.skill_sets {
        if !single_name(&set.mark) {
            continue;
        }
        let roots: Vec<PathBuf> = set
            .roots
            .iter()
            .filter_map(|root| match root.as_str() {
                "claude" => Some(claude.join("skills")),
                "agents" => Some(home.join(".agents/skills")),
                "gemini" => Some(home.join(".gemini/config/skills")),
                _ => None,
            })
            .collect();
        keep_skills(&roots, set, &mut problems)?;
    }
    Ok(problems)
}

/// Resolves a relative home path or one starting with `$CLAUDE_CONFIG_DIR/` or `$CODEX_HOME/`, rejecting traversal.
fn resolve_path(home: &Path, claude: &Path, codex: &Path, raw: &str) -> Option<PathBuf> {
    if let Some(rest) = raw.strip_prefix("$CLAUDE_CONFIG_DIR/") {
        (!outside(rest)).then(|| claude.join(rest))
    } else if let Some(rest) = raw.strip_prefix("$CODEX_HOME/") {
        (!outside(rest)).then(|| codex.join(rest))
    } else {
        (!outside(raw)).then(|| home.join(raw))
    }
}

/// What a text says under the comment it starts with, if it starts with one, to its last line.
fn under_comment(text: &str) -> &str {
    let body = text.strip_prefix("<!--").and_then(|rest| rest.split_once("-->")).map_or(text, |(_, after)| after);
    body.trim_start().trim_end()
}

fn keep_file(home: &Path, claude: &Path, codex: &Path, file: &SyncedFile, problems: &mut Vec<Problem>) -> io::Result<()> {
    let Some(canonical) = resolve_path(home, claude, codex, &file.path) else {
        left(problems, Path::new(&file.path), "it isn't a path inside the home folder");
        return Ok(());
    };
    let written: HashSet<&str> = file.revisions.iter().map(|r| under_comment(r)).chain([under_comment(&file.content)]).collect();
    if let Some(parent) = canonical.parent() {
        fs::create_dir_all(parent)?;
    }
    match fs::read_to_string(&canonical) {
        Ok(now) if now == file.content => {}
        Ok(now) if written.contains(under_comment(&now)) => fs::write(&canonical, &file.content)?,
        Ok(_) => left(problems, &canonical, "it was edited on this device"),
        Err(why) if why.kind() == io::ErrorKind::NotFound => fs::write(&canonical, &file.content)?,
        Err(why) => return Err(why),
    }
    for raw in &file.links {
        let Some(link) = resolve_path(home, claude, codex, raw) else {
            left(problems, Path::new(raw), "it isn't a path inside the home folder");
            continue;
        };
        if link.parent().is_some_and(Path::is_dir) {
            link_to(&link, &canonical, &written, problems)?;
        }
    }
    Ok(())
}

fn link_to(link: &Path, target: &Path, written: &HashSet<&str>, problems: &mut Vec<Problem>) -> io::Result<()> {
    match fs::read_link(link) {
        Ok(now) if now == target => Ok(()),
        Ok(_) => {
            left(problems, link, "it links somewhere else");
            Ok(())
        }
        Err(why) if why.kind() == io::ErrorKind::NotFound => symlink(target, link),
        // Not a link: a file, which is replaced if it's a revision the app has written.
        Err(why) if why.kind() == io::ErrorKind::InvalidInput => match fs::read_to_string(link) {
            Ok(now) if written.contains(under_comment(&now)) => {
                let linking = link.with_extension("linking");
                let _ = fs::remove_file(&linking);
                symlink(target, &linking)?;
                fs::rename(&linking, link)
            }
            Ok(_) => {
                left(problems, link, "it was edited on this device");
                Ok(())
            }
            Err(_) => {
                left(problems, link, "it couldn't be read");
                Ok(())
            }
        },
        Err(why) => {
            left(problems, link, &why.to_string());
            Ok(())
        }
    }
}

/// Whether `name` is a single safe path component (no slashes, backslashes, `.` or `..`).
fn single_name(name: &str) -> bool {
    !name.is_empty() && !name.contains('/') && !name.contains('\\') && !matches!(name, "." | "..")
}

/// Whether a skill's file's path leads out of its folder.
fn outside(path: &str) -> bool {
    path.starts_with('/') || path.contains('\\') || path.split('/').any(|part| matches!(part, "" | "." | ".."))
}

fn keep_skills(roots: &[PathBuf], set: &SkillSet, problems: &mut Vec<Problem>) -> io::Result<()> {
    for root in roots.iter().filter(|root| root.parent().is_some_and(Path::is_dir)) {
        fs::create_dir_all(root)?;
        for (name, files) in &set.skills {
            if !single_name(name) {
                left(problems, &root.join(name), "it isn't a valid skill folder name");
                continue;
            }
            keep_skill(&root.join(name), files, set, problems)?;
        }
        for entry in fs::read_dir(root)? {
            let folder = entry?.path();
            let named = folder.file_name().and_then(|name| name.to_str()).is_some_and(|name| set.skills.contains_key(name));
            if !named && folder.is_dir() && set.wrote(&folder) {
                fs::remove_dir_all(&folder)?;
            }
        }
    }
    Ok(())
}

fn keep_skill(folder: &Path, files: &BTreeMap<String, String>, set: &SkillSet, problems: &mut Vec<Problem>) -> io::Result<()> {
    let ours = set.wrote(folder);
    if folder.exists() && !ours && !set.before(folder) {
        left(problems, folder, "it isn't a skill that's kept the same on every device");
        return Ok(());
    }
    if let Some(path) = files.keys().find(|path| outside(path)) {
        left(problems, folder, &format!("{path} isn't a path inside the skill"));
        return Ok(());
    }
    if ours && same(folder, files, &set.mark)? {
        return Ok(());
    }
    let writing = folder.with_extension("writing");
    let _ = fs::remove_dir_all(&writing);
    for (path, text) in files {
        let at = writing.join(path);
        fs::create_dir_all(at.parent().expect("it has a folder"))?;
        fs::write(at, text)?;
    }
    fs::write(writing.join(&set.mark), &set.marker)?;
    let _ = fs::remove_dir_all(folder);
    fs::rename(&writing, folder)
}

/// Whether `folder` has these files and no others but the mark.
fn same(folder: &Path, files: &BTreeMap<String, String>, mark: &str) -> io::Result<bool> {
    let mut on_disk = Vec::new();
    list(folder, folder, &mut on_disk)?;
    let mut wanted: Vec<&str> = files.keys().map(String::as_str).chain([mark]).collect();
    wanted.sort_unstable();
    on_disk.sort_unstable();
    Ok(on_disk == wanted && files.iter().all(|(path, text)| fs::read_to_string(folder.join(path)).is_ok_and(|now| now == *text)))
}

fn list(root: &Path, folder: &Path, found: &mut Vec<String>) -> io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let path = entry?.path();
        if path.is_dir() {
            list(root, &path, found)?;
        } else {
            found.push(path.strip_prefix(root).expect("it's inside").to_string_lossy().into_owned());
        }
    }
    Ok(())
}
