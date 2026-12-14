//! Building an app on this machine, as `one deploy` and `one apps update` do: with the very step the network's build
//! sandbox and a release's run use (`core/edge/deploy/job/job.ts`), from the tools the network's edge serves
//! (`/deploy-tools.tgz`). It needs Bun and git here; without them it says how to get them, and `--sandbox` builds in the
//! network's sandbox instead. What a build runs is the app's own code (its route lister loads it), so only what you'd
//! run anyway is built here: your own checkout, or the repo you named after reading it (`adding-apps`).

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};
use client::Client;
use serde_json::{Value, json};

use crate::refused;

/// An app built here: what it's from, its files as a zip, and its build.
pub struct Built {
    pub from: Value,
    pub source: Vec<u8>,
    pub build: Vec<u8>,
}

/// The folders of the tools that have packages to install.
const PACKAGES: [&str; 4] = ["v8/bundle", "v8/check", "ui/build", "job"];

/// Whether `program` runs here.
fn runs(program: &str) -> bool {
    Command::new(program).arg("--version").stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|status| status.success())
}

/// Says what's missing here for a build, and how to get it.
fn needs() -> Result<()> {
    let missing: Vec<&str> = ["bun", "git"].into_iter().filter(|program| !runs(program)).collect();
    if missing.is_empty() {
        return Ok(());
    }
    let how = |program: &&str| match *program {
        "bun" => "bun (https://bun.sh/install)",
        _ => "git (https://git-scm.com/downloads)",
    };
    let list = missing.iter().map(how).collect::<Vec<_>>().join(" and ");
    Err(refused(format!(
        "Building the app here needs {list}, which this machine hasn't: install it and run this again. Or pass --sandbox, \
         and the network's sandbox builds it."
    )))
}

/// The folder the tools are put in, by the build the edge serves them from.
async fn tools(client: &Client) -> Result<PathBuf> {
    let address = client.address().context("this device isn't in a network that has an address")?;
    let url = format!("{address}/deploy-tools.tgz");
    let web = client::web()?;
    let head = web.head(&url).send().await?.error_for_status()?;
    let tag = head.headers().get("etag").and_then(|tag| tag.to_str().ok()).unwrap_or_default();
    let tag: String = tag.chars().filter(char::is_ascii_alphanumeric).collect();
    if tag.is_empty() {
        bail!("{url} has no ETag");
    }
    let base = dirs::cache_dir().context("this machine has no cache folder")?.join(client::command()).join("deploy-tools");
    let folder = base.join(&tag);
    if folder.join(".ready").exists() {
        return Ok(folder);
    }
    let bytes = web.get(&url).send().await?.error_for_status()?.bytes().await?;
    let making = base.join(format!("{tag}.{}", std::process::id()));
    tokio::task::spawn_blocking({
        let making = making.clone();
        move || -> Result<()> {
            fs::remove_dir_all(&making).ok();
            fs::create_dir_all(&making)?;
            fs::write(making.join("tools.tgz"), &bytes)?;
            run(Command::new("tar").args(["-xzf", "tools.tgz"]).current_dir(&making), "unpacking the build tools")?;
            // Their packages, all at once, as the sandbox installs them.
            let mut installs = Vec::new();
            for folder in PACKAGES {
                let child = Command::new("bun").args(["install", "--frozen-lockfile", "--production"]).current_dir(making.join(folder)).stdout(Stdio::null()).stderr(Stdio::piped()).spawn()?;
                installs.push((folder, child));
            }
            for (folder, child) in installs {
                let done = child.wait_with_output()?;
                if !done.status.success() {
                    bail!("installing the build tools' packages in {folder}: {}", String::from_utf8_lossy(&done.stderr).trim());
                }
            }
            fs::write(making.join(".ready"), "")?;
            Ok(())
        }
    })
    .await??;
    // Another run may have put them in meanwhile, which is as good.
    if fs::rename(&making, &folder).is_err() {
        fs::remove_dir_all(&making).ok();
    }
    // Only the build the edge serves now is kept.
    for entry in fs::read_dir(&base)?.flatten() {
        if entry.path() != folder && !entry.file_name().to_string_lossy().contains('.') {
            fs::remove_dir_all(entry.path()).ok();
        }
    }
    Ok(folder)
}

/// Runs `command`, and says why where it failed.
fn run(command: &mut Command, what: &str) -> Result<()> {
    let done = command.output().with_context(|| format!("couldn't run {what}"))?;
    if !done.status.success() {
        bail!("{what}: {}{}", String::from_utf8_lossy(&done.stderr).trim(), String::from_utf8_lossy(&done.stdout).trim());
    }
    Ok(())
}

/// Runs one step of the job in `folder`, whose `job.json` says what to do, and reads its `done.json`.
fn step(tools: &Path, step: &str, folder: &Path, job: &Value) -> Result<()> {
    fs::write(folder.join("job.json"), job.to_string())?;
    let mut bun = Command::new("bun");
    bun.arg(tools.join("job/job.ts")).arg(step).arg(folder).env("GIT_TERMINAL_PROMPT", "0").env_remove("ONE_SUBJECT");
    run(&mut bun, &format!("the {step} step"))?;
    let done: Value = serde_json::from_slice(&fs::read(folder.join("done.json"))?)?;
    match done["error"].as_str() {
        Some(error) if done["refused"] == true => Err(refused(error)),
        Some(error) => bail!("{error}"),
        None => Ok(()),
    }
}

/// Builds the app `name` from `from` here. With `repo`, the folder of a git repo here, it's read from there (the files
/// as they are on disk where `from.dirty`), and otherwise cloned from `from.source`. `others` are the network's apps
/// with where each is from (`apps`), for telling forks. With `live`, the commit the app is at, it's refused where the
/// repo has nothing newer.
pub async fn build(client: &Client, name: &str, from: Value, repo: Option<&Path>, others: Value, live: Option<&str>) -> Result<Built> {
    needs()?;
    let tools = tools(client).await?;
    let (name, repo, live) = (name.to_owned(), repo.map(Path::to_owned), live.map(str::to_owned));
    tokio::task::spawn_blocking(move || -> Result<Built> {
        let work = tempfile::tempdir()?;
        // Git runs as this person for a checkout of theirs and for a repo the network's git remote helper reads (`one::users/…`,
        // `ptc::…`, each network's own, named by the helper installed beside the program), and over https alone, signed in as
        // nobody, for any other. `ext::` and `fd::` run commands, so they're no helper.
        let helper = from["source"].as_str().and_then(|source| source.split_once("::")).is_some_and(|(helper, _)| !matches!(helper, "" | "ext" | "fd") && helper.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
        let trusted = repo.is_some() || helper;
        let job = json!({"name": name, "from": from, "trusted": trusted, "local": repo, "others": others});
        step(&tools, "fetch", work.path(), &job)?;
        let fetched: Value = serde_json::from_slice(&fs::read(work.path().join("from.json"))?)?;
        let commit = fetched["commit"].as_str().context("the fetch step says no commit")?;
        if live.as_deref() == Some(commit) {
            let source = fetched["from"]["source"].as_str().unwrap_or_default();
            return Err(refused(format!("{name} is up to date: {source} has nothing newer.")));
        }
        step(&tools, "build", work.path(), &json!({"name": name, "code": commit, "trusted": trusted}))?;
        Ok(Built { from: fetched["from"].clone(), source: fs::read(work.path().join("source.zip"))?, build: fs::read(work.path().join("build.zip"))? })
    })
    .await?
}
