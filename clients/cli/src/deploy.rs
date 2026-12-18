//! Deploying an app: from a folder of a git repo (`--files-from`), or from a git repo anywhere, someone else's as well
//! as yours (`one deploy <git url>`), as `go install` takes a module's path. An app's version is a commit: going back
//! is deploying an earlier one (`--ref <commit>`). Where it came from (`deploy`'s `from`) the network keeps with the
//! app, and `apps` gives back. Nothing watches a repo: a newer commit is taken when someone deploys it or presses
//! Update (`one apps update`).
//!
//! The app is built here (`local`), and what's sent is its source and its build, which the network checks loads and lists.
//! `--sandbox` has the network's build sandbox do it instead, from the commit the repo's remote has, for a machine with no
//! Bun.

use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

use anyhow::{Result, bail};
use client::Client;
use data_encoding::BASE64;
use serde_json::{Map, Value, json};

use crate::local::{self, Built};
use crate::{Refused, refused};

/// Runs git as this device's person: a repo of the network's is read as whoever deploys, not whoever it's for.
fn git(folder: &Path, args: &[&str]) -> Result<String> {
    let mut git = Command::new("git");
    git.arg("-C").arg(folder).args(args).env("GIT_TERMINAL_PROMPT", "0").env_remove("ONE_SUBJECT");
    let ran = git.output()?;
    if !ran.status.success() {
        bail!("git {} said: {}", args.join(" "), String::from_utf8_lossy(&ran.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&ran.stdout).trim().to_owned())
}

/// Calls a tool for `of` (a user, a group or the network), as `ONE_SUBJECT` would have it, and gives its MCP result.
async fn call_raw(client: &Client, of: Option<&str>, tool: &str, arguments: Value) -> Result<Value> {
    let mut params = json!({"name": tool, "arguments": arguments});
    if let Some(of) = of {
        params["_meta"]["subject"] = json!(of);
    }
    client.request("tools/call", params).await
}

/// Calls a tool for `of` (a user, a group or the network), as `ONE_SUBJECT` would have it, and gives its text.
async fn call(client: &Client, of: Option<&str>, tool: &str, arguments: Value) -> Result<String> {
    crate::said(call_raw(client, of, tool, arguments).await?)
}

/// Whether `commit` is in `descendant`'s history, fetching its remote's first where this repo doesn't have both yet.
fn contains(folder: &Path, descendant: &str, commit: &str) -> Result<bool> {
    let contains = || git(folder, &["merge-base", "--is-ancestor", commit, descendant]).is_ok();
    if contains() || git(folder, &["remote", "get-url", "origin"]).is_err() {
        return Ok(contains());
    }
    git(folder, &["fetch", "--quiet", "origin"])?;
    Ok(contains())
}

/// Where a folder's files are in git: the commit they came from, whether it has changes not committed, the repo
/// (its remote's URL, or the folder of a repo with none), whether that's a remote, the folder's path in the repo, and the
/// repo's own folder here.
struct Pushed {
    top: PathBuf,
    commit: String,
    dirty: bool,
    source: String,
    remote: bool,
    path: String,
}

/// Where a folder's files are in git, or `None` for a folder in no git repo. A commit the remote's default branch
/// doesn't have, fetched if it isn't here yet, is refused, as `deploy_folder` says.
fn pushed(folder: &Path, name: &str) -> Result<Option<Pushed>> {
    let Ok(commit) = git(folder, &["rev-parse", "HEAD"]) else { return Ok(None) };
    let dirty = !git(folder, &["status", "--porcelain", "--", "."])?.is_empty();
    let remote = git(folder, &["remote", "get-url", "origin"]);
    if remote.is_ok() {
        // The remote's default branch, as `git clone` names it; a repo that never had it named asks the remote.
        let branch = git(folder, &["rev-parse", "--abbrev-ref", "origin/HEAD"]).or_else(|_| {
            git(folder, &["remote", "set-head", "origin", "--auto"])?;
            git(folder, &["rev-parse", "--abbrev-ref", "origin/HEAD"])
        })?;
        if !contains(folder, &branch, &commit)? {
            return Err(refused(format!(
                "{name} wasn't deployed: commit {} isn't on {branch}, so what's live would come from a commit no \
                 branch has. Rebase onto {branch}, push, then deploy.",
                &commit[..12]
            )));
        }
    }
    let path = git(folder, &["rev-parse", "--show-prefix"])?.trim_end_matches('/').to_owned();
    let top = git(folder, &["rev-parse", "--show-toplevel"])?;
    let source = match &remote {
        Ok(url) => url.clone(),
        Err(_) => top.clone(),
    };
    Ok(Some(Pushed { top: top.into(), commit, dirty, source, remote: remote.is_ok(), path }))
}

pub struct RepoArgs {
    pub source: String,
    pub name: String,
    pub path: Option<String>,
    pub reference: Option<String>,
    pub new: Option<String>,
    pub store: Option<String>,
    pub sandbox: bool,
}

/// Parses `one deploy <git url> [--name <name>] [--path <folder>] [--ref <ref>] [--new <value>] [--store <value>] [--sandbox]`.
pub fn parse_repo(source: &str, flags: &[String]) -> std::result::Result<RepoArgs, Refused> {
    let (mut name, mut path, mut reference, mut new, mut store, mut sandbox) = (None, None, None, None, None, false);
    let mut iter = flags.iter();
    while let Some(flag) = iter.next() {
        if flag == "--sandbox" {
            sandbox = true;
            continue;
        }
        let Some(value) = iter.next() else {
            return Err(Refused::new(format!("{flag} takes a value")));
        };
        match flag.as_str() {
            "--name" => name = Some(value.clone()),
            "--path" => path = Some(value.clone()),
            "--ref" => reference = Some(value.clone()),
            "--new" => new = Some(value.clone()),
            "--store" => store = Some(value.clone()),
            _ => return Err(Refused::new(format!("{} deploy <repo> doesn't take {flag}", client::command()))),
        }
    }
    let name = name.unwrap_or_else(|| {
        source.trim_end_matches('/').trim_end_matches(".git").rsplit(['/', ':']).next().unwrap_or_default().to_owned()
    });
    Ok(RepoArgs { source: source.to_owned(), name, path, reference, new, store, sandbox })
}

/// Deploys the app at a git repository URL via the `deploy` tool.
pub async fn deploy_repo(client: &Client, parsed: RepoArgs) -> Result<ExitCode> {
    let mut from = json!({"source": parsed.source});
    if let Some(path) = parsed.path {
        from["path"] = json!(path);
    }
    if let Some(reference) = parsed.reference {
        from["ref"] = json!(reference);
    }
    // The App Store builds an app for everyone, in a sandbox of its own.
    if parsed.sandbox || parsed.store.is_some() {
        let mut command = vec!["deploy".to_owned(), "--name".to_owned(), parsed.name, "--from".to_owned(), from.to_string()];
        if let Some(value) = parsed.new {
            command.extend(["--new".to_owned(), value]);
        }
        if let Some(value) = parsed.store {
            command.extend(["--store".to_owned(), value]);
        }
        return crate::command(client, &command).await;
    }
    let apps = listed(client).await?;
    let built = local::build(client, &parsed.name, from, None, others(&apps.1), None).await?;
    send(client, &parsed.name, parsed.new, built).await
}

/// `one apps update --name <name> [--sandbox]`: takes the app to the latest commit of the repo it came from, built here
/// as `deploy` builds it.
pub async fn update(client: &Client, name: &str) -> Result<ExitCode> {
    let (_, apps) = listed(client).await?;
    let app = apps.iter().find(|app| app["name"] == name).ok_or_else(|| refused(format!("There's no app named {name} here.")))?;
    let source = app["from"]["source"].as_str().filter(|source| !source.is_empty());
    let source = source.ok_or_else(|| refused(format!("{name} wasn't deployed from a git repo, so it has nothing to update from.")))?;
    let mut from = json!({"source": source});
    for key in ["ref", "path"] {
        if !app["from"][key].is_null() {
            from[key] = app["from"][key].clone();
        }
    }
    let current = app["from"]["commit"].as_str();
    let built = local::build(client, name, from, None, others(&apps), current).await?;
    send(client, name, None, built).await
}

/// What the network lists (`apps`): who it's for, and each app.
async fn listed(client: &Client) -> Result<(String, Vec<Value>)> {
    let asked: Value = serde_json::from_str(&call(client, None, "apps", json!({})).await?)?;
    let of = asked["for"].as_str().unwrap_or_default().to_owned();
    Ok((of, asked["apps"].as_array().cloned().unwrap_or_default()))
}

/// Each app of `apps` with where it's from, as the build tells forks (`fork` in `job.ts`).
fn others(apps: &[Value]) -> Value {
    apps.iter().filter(|app| app["from"].is_object() && app["app"].is_string()).map(|app| json!({"artifact": app["app"], "from": app["from"]})).collect()
}

/// Deploys `built`: its source and its build are sent for the network to check and list.
async fn send(client: &Client, name: &str, new: Option<String>, built: Built) -> Result<ExitCode> {
    let mut inputs = Map::new();
    inputs.insert("name".to_owned(), json!(name));
    if let Some(new) = new {
        inputs.insert("new".to_owned(), json!(new != "false"));
    }
    inputs.insert("from".to_owned(), built.from);
    inputs.insert("built".to_owned(), json!({"source": BASE64.encode(&built.source), "build": BASE64.encode(&built.build)}));
    crate::tasks::call(client, "deploy", Value::Object(inputs), false).await
}

/// `one deploy ... --files-from <folder> [--force] [--sandbox]`. The folder's app is built here from its repo's files as
/// they are (marked `dirty` where they have changes not committed, as the network lists it), and sent. With `--sandbox`,
/// from a folder in a git repo with a remote and no changes not committed, what's sent is the remote and the commit
/// (`from`), which the network's sandbox fetches and builds. As `git push`
/// refuses a non-fast-forward, it's refused where the live version came from a commit that one doesn't contain, so
/// it would drop changes that are live, unless `--force`. And, as `tooling/release` refuses a build, it's refused
/// where its repo has a remote and the commit isn't on the remote's default branch, fetched if it isn't there yet,
/// which `--force` doesn't change: a commit nobody pushed, such as one from before a rebase, would be live from no
/// branch, and the next deploy from the branch would be refused for not containing it (19 Nov, twice). That's
/// decided here, since only the repo knows which commits contain which; the network only keeps the commit. The repo is
/// looked at while the network says what's live.
pub async fn deploy_folder(client: &Client, args: &[String]) -> Result<ExitCode> {
    let force = args.iter().any(|arg| arg == "--force");
    let sandbox = args.iter().any(|arg| arg == "--sandbox");
    let mut args: Vec<String> = args.iter().filter(|arg| *arg != "--force" && *arg != "--sandbox").cloned().collect();
    let after = |flag: &str| args.iter().position(|arg| arg == flag).and_then(|at| args.get(at + 1)).cloned();
    let (Some(folder), Some(name)) = (after("--files-from"), after("--name")) else {
        return crate::command(client, &args).await;
    };
    let folder = PathBuf::from(folder);
    let looked = tokio::task::spawn_blocking({
        let (folder, name) = (folder.clone(), name.clone());
        move || pushed(&folder, &name)
    });
    let (asked, looked) = tokio::join!(listed(client), looked);
    let (of, apps) = asked?;
    if of.is_empty() {
        bail!("`apps` says who it lists for");
    }
    let Some(Pushed { top, commit, dirty, source, remote, path }) = looked?? else {
        return Err(refused(format!("{name} wasn't deployed: {} isn't in a git repo, which says what its files are.", folder.display())));
    };

    let live = apps.iter().find(|app| app["name"] == name.as_str() && app["for"] == of.as_str());
    let live = live.and_then(|app| app["from"]["commit"].as_str());
    if let Some(live) = live.filter(|live| !force && *live != commit) {
        if !contains(&folder, &commit, live)? {
            return Err(refused(format!(
                "{name} wasn't deployed: its live version is from commit {}, which yours ({}) doesn't contain, so \
                 deploying it would drop changes that are live. Pull or rebase onto it and deploy again, or pass \
                 --force to replace it anyway.",
                &live[..12],
                &commit[..12]
            )));
        }
    }

    let mut from = json!({"source": source, "commit": commit, "path": path});
    if dirty {
        from["dirty"] = json!(true);
    }
    let deployed = if sandbox {
        // What's live is that commit, which the network's sandbox fetches from the remote, so no files are sent.
        if !remote {
            return Err(refused(format!("{name} wasn't deployed: the sandbox fetches a commit from the repo's remote, and {} has none.", top.display())));
        }
        if let Some(at) = args.iter().position(|arg| arg == "--files-from") {
            args.drain(at..(at + 2).min(args.len()));
        }
        args.extend(["--from".to_owned(), from.to_string()]);
        crate::command(client, &args).await?
    } else {
        let built = local::build(client, &name, from, Some(&top), others(&apps), None).await?;
        send(client, &name, after("--new"), built).await?
    };
    if dirty && deployed == ExitCode::SUCCESS {
        writeln!(io::stdout(), 
            "{} has changes not committed, so this build is marked dirty, from {}.dirty.",
            folder.display(),
            &commit[..12]
        )?;
    }
    Ok(deployed)
}
