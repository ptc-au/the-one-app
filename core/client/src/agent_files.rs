//! The files its person's agent tools read in their home folder, kept as their network says, by the program that's
//! this device: the desktop app on a computer, and `one serve run` on a headless server. It reads what the network
//! keeps through a view (`Subscription`), so its servers tell it when that changes (`notifications/one/changed`) and it
//! asks again only then, never on a timer: AGENTS.md (the app `agents-md`) and the skills of its apps (`agent-skills`).
//! Every minute it writes again from what it holds, with no call, so a file deleted on the device is back within one.
//!
//! `~/.agents/AGENTS.md` is the one file on the device, and each agent tool's instructions path links to it. A tool
//! that isn't on the device has no folder, and gets nothing. A skill's folder is written whole beside it and moved in,
//! so an agent tool never reads half of one. A file is written, or replaced with a link, only if it's missing or what's
//! under its comment is a text AGENTS.md has had, and a skill's folder only if it has the mark of the app that writes
//! it, so what's edited on the device is never overwritten and says so once. A folder without the mark is left alone, so a
//! person takes one over by deleting its mark file.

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

/// The tools that say what to write: the instructions, and the skills.
const INSTRUCTIONS: &str = "agents-md_files";
const SKILLS: &str = "agent-skills_files";

/// A skill's folder `agents-md` writes has this file in it. It's the name the app as it ran before marked its skills
/// with, so a device that had them is taken over rather than left with two of each; `BUILT_IN` was the mark on that
/// app's own skills, which are taken over too.
const MARK: &str = ".synced-one-agents";
const BUILT_IN: &str = ".synced-one";
const MARK_TEXT: &str =
    "This skill is kept the same on every device. Change it with agents-md_skill_set; delete this file to take the folder over.\n";

/// Each skill's files' text by their paths in it, by the skill's folder name.
type Skills = BTreeMap<String, BTreeMap<String, String>>;

/// AGENTS.md's text, its skills, and every text it has had.
#[derive(Clone, Deserialize)]
struct Instructions {
    text: String,
    skills: Skills,
    revisions: Vec<String>,
}

/// The skills of the apps, with what each folder's mark says.
#[derive(Clone, Deserialize)]
struct Apps {
    marker: String,
    skills: Skills,
}

/// What this device last had of each tool's answer.
type Held<T> = Option<T>;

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
        let (mut instructions, mut apps): (Held<Instructions>, Held<Apps>) = (None, None);
        let mut said = HashSet::new();
        let mut asking = true;
        loop {
            if asking {
                let asked = (
                    ask(&client, &view, INSTRUCTIONS, &mut instructions).await,
                    ask(&client, &view, SKILLS, &mut apps).await,
                );
                // What couldn't be asked isn't read by the view yet, so no notice says when to ask it again.
                asking = asked.0.is_err() || asked.1.is_err();
                for why in [asked.0, asked.1].into_iter().filter_map(Result::err) {
                    say(&client, &mut said, "one.agent_files.asking", None, &format!("{why:#}"), true);
                }
            }
            let (now_instructions, now_apps) = (instructions.clone(), apps.clone());
            let written = tokio::task::spawn_blocking(move || write(now_instructions.as_ref(), now_apps.as_ref())).await;
            match written {
                Ok(Ok(problems)) => {
                    for problem in problems {
                        say(&client, &mut said, "one.agent_files.left_alone", Some(&problem.file), &problem.why, false);
                    }
                }
                Ok(Err(why)) => say(&client, &mut said, "one.agent_files.writing", None, &why.to_string(), true),
                Err(why) => say(&client, &mut said, "one.agent_files.writing", None, &why.to_string(), true),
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

/// Reads what `tool` keeps through the view, and keeps it in `held`. A network without the tool, as one without
/// `agents-md` is, writes none of it. The view asks again as the network says it changed, in the background
/// (`rpc::background`): what it reads changes only through calls that wake the network.
async fn ask<T: for<'de> Deserialize<'de>>(client: &Client, view: &Arc<Subscription>, tool: &str, held: &mut Held<T>) -> Result<()> {
    if !client.lists(tool).await {
        return Ok(());
    }
    // Boxed, as a view asking may ask again from within itself, which has no end to compute a size for.
    let result = Box::pin(view.request("tools/call", json!({"name": tool, "arguments": {}, "_meta": {"background": true}}))).await?;
    if result["isError"] == true {
        bail!("{tool}: {}", result["content"][0]["text"].as_str().unwrap_or("it refused"));
    }
    *held = Some(serde_json::from_value(result["structuredContent"].clone()).with_context(|| format!("{tool}'s answer"))?);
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

fn write(instructions: Option<&Instructions>, apps: Option<&Apps>) -> io::Result<Vec<Problem>> {
    let home = dirs::home_dir().ok_or_else(|| io::Error::other("this user has no home folder"))?;
    let claude = env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or_else(|| home.join(".claude"));
    let mut problems = Vec::new();
    if let Some(Instructions { text, skills, revisions }) = instructions {
        if !text.is_empty() {
            keep_instructions(&home, &claude, text, revisions, &mut problems)?;
        }
        let roots = [claude.join("skills"), home.join(".agents/skills"), home.join(".gemini/config/skills")];
        keep_skills(&roots, skills, &Owner::Instructions, &mut problems)?;
    }
    if let Some(Apps { marker, skills }) = apps {
        keep_skills(&[claude.join("skills"), home.join(".agents/skills")], skills, &Owner::Apps(marker), &mut problems)?;
    }
    Ok(problems)
}

/// What a text says under the comment it starts with, if it starts with one, to its last line: the comment is
/// AGENTS.md's, and has said different things as the app changed.
fn under_comment(text: &str) -> &str {
    let body = text.strip_prefix("<!--").and_then(|rest| rest.split_once("-->")).map_or(text, |(_, after)| after);
    body.trim_start().trim_end()
}

fn keep_instructions(home: &Path, claude: &Path, text: &str, revisions: &[String], problems: &mut Vec<Problem>) -> io::Result<()> {
    let text = format!(
        "<!-- AGENTS.md in the One App keeps this the same on every device: change it with agents-md_set (`one agents-md set`), and add a skill for every agent with agents-md_skill_set. Edited here, it stays on this device and stops updating for every tool linked to it. -->\n\n{}\n",
        under_comment(text)
    );
    let written: HashSet<&str> = revisions.iter().map(|revision| under_comment(revision)).collect();
    let canonical = home.join(".agents/AGENTS.md");
    fs::create_dir_all(canonical.parent().expect("it has a folder"))?;
    match fs::read_to_string(&canonical) {
        Ok(now) if now == text => {}
        Ok(now) if written.contains(under_comment(&now)) => fs::write(&canonical, &text)?,
        Ok(_) => left(problems, &canonical, "it was edited on this device"),
        Err(why) if why.kind() == io::ErrorKind::NotFound => fs::write(&canonical, &text)?,
        Err(why) => return Err(why),
    }
    let codex = env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".codex"));
    let links = [
        codex.join("AGENTS.md"),
        home.join(".config/amp/AGENTS.md"),
        home.join(".config/opencode/AGENTS.md"),
        claude.join("CLAUDE.md"),
        home.join(".fx/AGENTS.md"),
        home.join(".gemini/AGENTS.md"),
    ];
    for link in links.iter().filter(|link| link.parent().is_some_and(Path::is_dir)) {
        link_to(link, &canonical, &written, problems)?;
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
        // Not a link: a file, which is replaced if it's a text AGENTS.md has had.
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

/// Which app writes a skill, and so which folders are its to write and remove.
enum Owner<'a> {
    /// `agents-md`: a folder with its mark file in it.
    Instructions,
    /// `agent-skills`: a folder whose mark file says what the app says, which names its network.
    Apps(&'a str),
}

impl Owner<'_> {
    fn mark(&self) -> (&'static str, &str) {
        match self {
            Owner::Instructions => (MARK, MARK_TEXT),
            Owner::Apps(text) => (".agent-skills", text),
        }
    }

    /// Whether `folder` is one this owner wrote.
    fn wrote(&self, folder: &Path) -> bool {
        let (file, text) = self.mark();
        match self {
            Owner::Instructions => folder.join(file).is_file(),
            Owner::Apps(_) => fs::read_to_string(folder.join(file)).is_ok_and(|said| said == text),
        }
    }

    /// Whether `folder` is one the app wrote before its mark was this one, which is taken over.
    fn before(&self, folder: &Path) -> bool {
        matches!(self, Owner::Instructions) && folder.join(BUILT_IN).is_file()
    }
}

/// Whether a skill's file's path leads out of its folder.
fn outside(path: &str) -> bool {
    path.starts_with('/') || path.contains('\\') || path.split('/').any(|part| matches!(part, "" | "." | ".."))
}

fn keep_skills(roots: &[PathBuf], skills: &Skills, owner: &Owner, problems: &mut Vec<Problem>) -> io::Result<()> {
    for root in roots.iter().filter(|root| root.parent().is_some_and(Path::is_dir)) {
        fs::create_dir_all(root)?;
        for (name, files) in skills {
            keep_skill(&root.join(name), files, owner, problems)?;
        }
        for entry in fs::read_dir(root)? {
            let folder = entry?.path();
            let named = folder.file_name().and_then(|name| name.to_str()).is_some_and(|name| skills.contains_key(name));
            if !named && folder.is_dir() && owner.wrote(&folder) {
                fs::remove_dir_all(&folder)?;
            }
        }
    }
    Ok(())
}

fn keep_skill(folder: &Path, files: &BTreeMap<String, String>, owner: &Owner, problems: &mut Vec<Problem>) -> io::Result<()> {
    let (mark, said) = owner.mark();
    let ours = owner.wrote(folder);
    if folder.exists() && !ours && !owner.before(folder) {
        left(problems, folder, "it isn't a skill that's kept the same on every device");
        return Ok(());
    }
    if let Some(path) = files.keys().find(|path| outside(path)) {
        left(problems, folder, &format!("{path} isn't a path inside the skill"));
        return Ok(());
    }
    if ours && same(folder, files, mark)? {
        return Ok(());
    }
    let writing = folder.with_extension("writing");
    let _ = fs::remove_dir_all(&writing);
    for (path, text) in files {
        let at = writing.join(path);
        fs::create_dir_all(at.parent().expect("it has a folder"))?;
        fs::write(at, text)?;
    }
    fs::write(writing.join(mark), said)?;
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
