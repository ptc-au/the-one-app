//! The server's code, `server-code` in `tooling/release`: the UI library (`ui/`), the bundler (`v8/bundle`), the
//! route lister (`v8/check`) and code mode's interpreter (`v8/codemode.js`), which a server build ships beside the
//! runtime, with the network's edge (`edge/`), which only the deployer reads, from the core's release. None of it runs
//! in an isolate: a deploy runs the bundler, the route lister and the page builder (`ui/build`) with Bun, a page is
//! sent the UI library's files (`ui/client`), and `execute` loads code mode's interpreter.
//!
//! So a build that changes only this is taken with no restart, as an app's deploy is: where the network's update
//! names a build whose runtime is the one running, the server downloads its code (`take`) into `<work>/code/<build>`,
//! and each call after takes the new code while each one under way keeps the code it began with (`Server::code`,
//! an `Arc` each call holds), whose folder goes once the last call holding it ends (`Held`). Only a new runtime, or a
//! new `one` that runs servers, restarts a server, by the program keeping it running (`clients/cli/src/serving`).
//! Checked by `checks/code_swap.rs`: no call is lost or answered twice, and none reads two builds' code.
use super::Server;
use super::resources::Library;
use crate::apps::Tools;
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

/// One build's code, which a call holds from when it begins until it ends.
pub struct Code {
    /// The server build it's of, which the server says it is.
    pub build: String,
    pub tools: Tools,
    library: OnceLock<Library>,
    codemode: OnceLock<String>,
    /// Its folder in `<work>/code`, where it was taken in place: none for the build the server was started on.
    _held: Option<Held>,
}

impl Code {
    /// The code of the build the server was started as.
    pub fn booted(build: String, tools: Tools) -> Code {
        Code { build, tools, library: OnceLock::new(), codemode: OnceLock::new(), _held: None }
    }

    /// The UI library's build, read once for this code.
    pub fn library(&self) -> &Library {
        self.library.get_or_init(|| Library::read(&self.tools.ui))
    }

    /// Code mode's interpreter, read once for this code.
    pub fn codemode(&self) -> Result<&str> {
        if let Some(bundle) = self.codemode.get() {
            return Ok(bundle);
        }
        let bundle = crate::codemode::bundle(&self.tools)?;
        Ok(self.codemode.get_or_init(|| bundle))
    }
}

/// A folder of code taken in place, held with a shared lock on its `.lock` while any of this server's calls holds it,
/// so no server on this machine removes it under them: a build started beside this one, as the program keeping it
/// running starts a new runtime, shares the work folder. It goes once the last holder lets go.
struct Held {
    folder: PathBuf,
    lock: Option<File>,
}

impl Held {
    fn new(folder: PathBuf) -> Result<Held> {
        let lock = File::create(folder.join(".lock"))?;
        lock.lock_shared()?;
        Ok(Held { folder, lock: Some(lock) })
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        drop(self.lock.take());
        remove_unheld(&self.folder);
    }
}

/// Removes the folder of code `folder` where no server holds it.
fn remove_unheld(folder: &Path) {
    let Ok(lock) = File::options().write(true).open(folder.join(".lock")) else {
        let _ = fs::remove_dir_all(folder);
        return;
    };
    if lock.try_lock().is_ok() {
        let _ = fs::remove_dir_all(folder);
    }
}

/// The runtime a server build was put together from: its file `runtime`, beside `v8/` (`tooling/release`). None for
/// a checkout's, which takes no builds.
pub fn runtime_of(tools: &Tools) -> Option<String> {
    fs::read_to_string(tools.runtime.join("../runtime")).ok().map(|r| r.trim().to_string()).filter(|r| !r.is_empty())
}

/// Which folder of code a server started as `build` on the runtime `runtime` runs, of those `found` in `<work>/code`
/// (each its build and the runtime it's for): the newest for the same runtime, where that's newer than `build`, as
/// when it took a code-only build and its machine then restarted it on the build its program last put in place. None
/// is its own build's code. Every other folder goes, where no server holds it.
pub fn started_on(build: &str, runtime: Option<&str>, found: &[(String, Option<String>)]) -> Option<String> {
    let count = super::presence::count;
    found
        .iter()
        .filter(|(name, of)| runtime.is_some() && of.as_deref() == runtime && count(name) > count(build))
        .max_by_key(|(name, _)| count(name))
        .map(|(name, _)| name.clone())
}

/// Whether the network's update to `target` (a server build and the `one` that runs it) is taken in place: the
/// core's release lists that build's code with the runtime this server runs, `runtime`, and this server's `one`,
/// `program`, is as new as the target's. Any other build is taken by the program keeping the server running, which
/// restarts it.
pub fn in_place_to(runtime: Option<&str>, listed_runtime: Option<&str>, listed_code: Option<&str>, target: &super::presence::Pair, program: Option<&str>) -> bool {
    let count = super::presence::count;
    let program_on = match (target.program.as_deref(), program) {
        (Some(want), Some(has)) => count(has) >= count(want),
        (Some(_), None) => false,
        (None, _) => true,
    };
    runtime.is_some() && listed_runtime == runtime && listed_code.is_some() && listed_code == target.build.as_deref() && program_on
}

/// The code a server started as `build` from `booted` runs (`started_on`), and every other folder of code no server
/// holds removed.
pub fn started(work: &Path, build: String, booted: Tools) -> Code {
    let folder = work.join("code");
    let runtime = runtime_of(&booted);
    let found: Vec<(String, Option<String>)> = fs::read_dir(&folder)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| {
            let of = fs::read_to_string(entry.path().join("runtime")).ok().map(|r| r.trim().to_string());
            (entry.file_name().to_string_lossy().into_owned(), of)
        })
        .collect();
    let chosen = started_on(&build, runtime.as_deref(), &found);
    for (name, _) in &found {
        if Some(name) != chosen.as_ref() {
            remove_unheld(&folder.join(name));
        }
    }
    let Some(name) = chosen else { return Code::booted(build, booted) };
    let path = folder.join(&name);
    in_place(&path, name, &booted).unwrap_or_else(|why| {
        eprintln!("The code taken in place at {} isn't whole, so this server runs its own: {why:#}", path.display());
        remove_unheld(&path);
        Code::booted(build, booted)
    })
}

/// The code in `folder`, unpacked from `build`'s `server-code`, run with the tools' installed packages and the Bun of
/// the runtime it's for, `booted`'s.
fn in_place(folder: &Path, build: String, booted: &Tools) -> Result<Code> {
    let tools = Tools { bun: booted.bun.clone(), runtime: folder.join("v8"), ui: folder.join("ui") };
    for needed in [tools.runtime.join("bundle"), tools.runtime.join("check"), tools.runtime.join("codemode.js"), tools.ui.join("client")] {
        ensure!(needed.exists(), "it has no {}", needed.display());
    }
    Ok(Code { build, tools, library: OnceLock::new(), codemode: OnceLock::new(), _held: Some(Held::new(folder.to_path_buf())?) })
}

/// Downloads `build`, a `server-code` the core's release lists (its link, SHA-256 and signature), checked it's the
/// platform's, into `<work>/code/<build>`, beside the packages the runtime of `booted` installed for its tools, which
/// are the runtime's part of a server build (`tooling/release`'s `assemble`).
pub async fn take(work: &Path, booted: &Tools, build: &Value) -> Result<Code> {
    let name = build["build"].as_str().context("a build says which it is")?.to_string();
    let runtime = runtime_of(booted).context("this server wasn't put together from a release")?;
    let folder = work.join("code").join(&name);
    // Taken already, as by the build started beside this one, which may hold it: used as it is.
    if let Ok(code) = in_place(&folder, name.clone(), booted) {
        return Ok(code);
    }
    let unpacking = work.join("code").join(format!("{name}.unpacking"));
    let _ = fs::remove_dir_all(&unpacking);
    fs::create_dir_all(&unpacking)?;
    let archive = unpacking.join("server-code.tar.gz");
    client::builds::fetch("server-code", build, &archive).await.with_context(|| format!("the code of {name} didn't download"))?;
    let (from, to, booted_tools) = (archive.clone(), unpacking.clone(), booted.clone());
    tokio::task::spawn_blocking(move || -> Result<()> {
        tar::Archive::new(flate2::read::GzDecoder::new(File::open(&from)?)).unpack(&to)?;
        fs::remove_file(&from)?;
        // The tools' installed packages are the runtime's (esbuild's binary is for the machine), the same for each
        // build of it.
        let installed = [
            (booted_tools.runtime.join("bundle/node_modules"), to.join("v8/bundle/node_modules")),
            (booted_tools.runtime.join("check/node_modules"), to.join("v8/check/node_modules")),
            (booted_tools.ui.join("build/node_modules"), to.join("ui/build/node_modules")),
        ];
        for (from, to) in installed {
            if from.is_dir() {
                #[cfg(unix)]
                std::os::unix::fs::symlink(fs::canonicalize(&from)?, &to)?;
                #[cfg(windows)]
                std::os::windows::fs::symlink_dir(fs::canonicalize(&from)?, &to)?;
            }
        }
        fs::write(to.join("runtime"), &runtime)?;
        Ok(())
    })
    .await??;
    remove_unheld(&folder);
    fs::rename(&unpacking, &folder)?;
    in_place(&folder, name, booted)
}

impl Server {
    /// The code a call takes as it begins and holds until it ends: a build taken in place meanwhile is the next
    /// call's, never this one's.
    pub fn code(&self) -> Arc<Code> {
        self.code.read().unwrap().clone()
    }

    /// Runs `code` from the next call on. The code before goes once the calls holding it end.
    pub(super) fn run_code(self: &Arc<Self>, code: Code) {
        let build = code.build.clone();
        let was = std::mem::replace(&mut *self.code.write().unwrap(), Arc::new(code));
        eprintln!("This server runs the code of {build} from its next call, with no restart; {} goes once its calls end", was.build);
        self.tell_built();
    }
}
