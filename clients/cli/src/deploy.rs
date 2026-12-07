//! Deploying an app: from a folder of a git repo (`--files-from`), whose remote and commit the server fetches, or
//! from a git repo anywhere, someone else's as well as yours (`one deploy <git url>`), as `go install` takes a
//! module's path. An app's version is a commit: going back is deploying an earlier one (`--ref <commit>`). Where it
//! came from (`deploy`'s `from`) the network keeps with the app, and `apps` gives back. Nothing watches a repo: a newer
//! commit is taken when someone deploys it or presses Update (`one apps update`).

use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

use anyhow::{Context, Result, bail};
use client::Client;
use serde_json::{Value, json};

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
/// (its remote's URL, or the folder of a repo with none), whether that's a remote, and the folder's path in the repo.
struct Pushed {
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
    let source = match &remote {
        Ok(url) => url.clone(),
        Err(_) => git(folder, &["rev-parse", "--show-toplevel"])?,
    };
    Ok(Some(Pushed { commit, dirty, source, remote: remote.is_ok(), path }))
}

pub struct RepoArgs {
    pub source: String,
    pub name: String,
    pub path: Option<String>,
    pub reference: Option<String>,
    pub new: Option<String>,
}

/// Parses `one deploy <git url> [--name <name>] [--path <folder>] [--ref <ref>] [--new <value>]`.
pub fn parse_repo(source: &str, flags: &[String]) -> std::result::Result<RepoArgs, Refused> {
    let (mut name, mut path, mut reference, mut new) = (None, None, None, None);
    let mut iter = flags.iter();
    while let Some(flag) = iter.next() {
        let Some(value) = iter.next() else {
            return Err(Refused::new(format!("{flag} takes a value")));
        };
        match flag.as_str() {
            "--name" => name = Some(value.clone()),
            "--path" => path = Some(value.clone()),
            "--ref" => reference = Some(value.clone()),
            "--new" => new = Some(value.clone()),
            _ => return Err(Refused::new(format!("{} deploy <repo> doesn't take {flag}", client::command()))),
        }
    }
    let name = name.unwrap_or_else(|| {
        source.trim_end_matches('/').trim_end_matches(".git").rsplit(['/', ':']).next().unwrap_or_default().to_owned()
    });
    Ok(RepoArgs { source: source.to_owned(), name, path, reference, new })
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
    let mut command = vec!["deploy".to_owned(), "--name".to_owned(), parsed.name, "--from".to_owned(), from.to_string()];
    if let Some(value) = parsed.new {
        command.extend(["--new".to_owned(), value]);
    }
    crate::command(client, &command).await
}

/// `one deploy ... --files-from <folder> [--force]`. From a folder in a git repo with a remote, the deploy sends the
/// remote and the commit (`from`), and the server fetches its files there. With changes not committed, it sends the
/// files, marked `dirty`, as a build does, which only a network being built takes (`OneCore.Tools.Apps`), so what's live is a commit on the default branch. As `git push`
/// refuses a non-fast-forward, it's refused where the live version came from a commit that one doesn't contain, so
/// it would drop changes that are live, unless `--force`. And, as `tooling/release` refuses a build, it's refused
/// where its repo has a remote and the commit isn't on the remote's default branch, fetched if it isn't there yet,
/// which `--force` doesn't change: a commit nobody pushed, such as one from before a rebase, would be live from no
/// branch, and the next deploy from the branch would be refused for not containing it (19 Nov, twice). That's
/// decided here, since only the repo knows which commits contain which; the network only keeps the commit. From a
/// folder in no git repo, it's deployed as it is. The repo is looked at while the network says what's live.
pub async fn deploy_folder(client: &Client, args: &[String]) -> Result<ExitCode> {
    let force = args.iter().any(|arg| arg == "--force");
    let mut args: Vec<String> = args.iter().filter(|arg| *arg != "--force").cloned().collect();
    let after = |flag: &str| args.iter().position(|arg| arg == flag).and_then(|at| args.get(at + 1)).cloned();
    let (Some(folder), Some(name)) = (after("--files-from"), after("--name")) else {
        return crate::command(client, &args).await;
    };
    let folder = PathBuf::from(folder);
    let looked = tokio::task::spawn_blocking({
        let (folder, name) = (folder.clone(), name.clone());
        move || pushed(&folder, &name)
    });
    let (asked, looked) = tokio::join!(call(client, None, "apps", json!({"name": name})), looked);
    let asked: Value = serde_json::from_str(&asked?)?;
    let of = asked["for"].as_str().context("`apps` says who it lists for")?.to_owned();
    let apps = asked["apps"].as_array().cloned().unwrap_or_default();
    let Some(Pushed { commit, dirty, source, remote, path }) = looked?? else { return crate::command(client, &args).await };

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
    } else if remote {
        // What's live is that commit, which the server fetches from the remote, so its files aren't sent.
        if let Some(at) = args.iter().position(|arg| arg == "--files-from") {
            args.drain(at..(at + 2).min(args.len()));
        }
    }
    args.extend(["--from".to_owned(), from.to_string()]);
    let deployed = crate::command(client, &args).await?;
    if dirty && deployed == ExitCode::SUCCESS {
        println!(
            "{} has changes not committed, so this build is marked dirty, from {}.dirty.",
            folder.display(),
            &commit[..12]
        );
    }
    Ok(deployed)
}
