//! A device's own bindings, which only a runtime on a person's device gives its apps' code: `env.SHELL` (a command
//! line as the person runs one), `env.FILES` (their files), `env.MCP` (the helpers its apps bring), `env.DEVICE` (this
//! device, and the secrets the Vault seals to it); `env.CHROME`, `env.DESKTOP` and `env.INSPECTOR` are `native`'s. Each is a platform call
//! (`shell.run`, `files.read`, ...) that the device's platform answers here, before anything goes to its server.
//!
//! A command writes what it prints to files, not to a pipe, so one it starts in the background (`nohup … &`,
//! `start /b …`) doesn't hold the call open and runs on after it. Only where the command itself outlives its timeout
//! is its process group stopped, and on Windows, which has none, its tree.
mod agent_files;
mod blobs;
pub mod host;
pub use host::OnDevice;

use crate::bindings::{PlatformAnswer, PlatformCall};
use client::native::Native;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The most of each of what a command prints that's given back: its end, where errors usually are.
const MOST: u64 = 64 * 1024;

/// The device a runtime runs on: its key, which the Vault seals secrets to; its name; the folder its apps' own
/// folders are in; and what the program it's built into gives (`Native`).
pub struct Device {
    pub key: iroh::SecretKey,
    pub name: String,
    pub folder: PathBuf,
    pub native: Arc<dyn Native>,
    /// The programs its apps run on it (`env.PROGRAM`).
    pub programs: crate::bindings::program::Programs,
    /// The helpers its apps bring, run as MCP servers over stdio (`env.MCP`).
    pub helpers: client::stdio::Programs,
    /// The client of the program it's built into, which what its apps ask of their server goes through (`env.BLOBS`).
    pub client: std::sync::OnceLock<Arc<client::Client>>,
    /// Where its apps' `env.DB` runs, on a host that keeps the databases itself (the demo's), as a server does. A
    /// person's device has none, and a function that reaches a database is placed on a server.
    pub databases: Option<Arc<crate::database::Databases>>,
    /// The network's own calls (`env.APPS`, `ctx.owns`), on a host that answers them itself, as the demo's does.
    pub platform: Option<Platform>,
}

/// What a host that stands in for a network answers of its calls: `None` for one it doesn't answer.
pub type Platform = Arc<dyn Fn(&PlatformCall) -> Option<Result<Value, String>> + Send + Sync>;

/// A refusal in a person's words, which the app's code gets as a `RefusedError`.
fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

impl Device {
    /// What the runtime tells its apps' code of this device (`engine::Options::device`).
    pub fn said(&self) -> Value {
        json!({
            "name": self.name,
            "os": std::env::consts::OS,
            "sealingKey": client::sealed::x_wing(&self.key),
            "folder": self.folder,
        })
    }

    /// A device binding's answer, or `None` for what isn't one.
    pub fn given(self: &Arc<Self>, call: PlatformCall) -> Result<BoxFuture<'static, PlatformAnswer>, PlatformCall> {
        let me = self.clone();
        let plain = |v: Value| Ok((v, None));
        if let Some(answer) = self.platform.as_ref().and_then(|platform| platform(&call)) {
            return Ok(Box::pin(async move { answer.map(|v| (v, None)) }));
        }
        Ok(match call.what.as_str() {
            "shell.run" => Box::pin(async move { plain(run(&call.args).await?) }),
            "files.read" => Box::pin(async move {
                tokio::task::spawn_blocking(move || read(&call.args)).await.map_err(|e| e.to_string())?
            }),
            "files.write" => Box::pin(async move {
                let body = call.body.clone().unwrap_or_default();
                tokio::task::spawn_blocking(move || write(&call.args, &body))
                    .await
                    .map_err(|e| e.to_string())?
                    .map(|v| (v, None))
            }),
            "files.copy" => Box::pin(async move {
                tokio::task::spawn_blocking(move || copy(&call.args))
                    .await
                    .map_err(|e| e.to_string())?
                    .map(|v| (v, None))
            }),
            "files.append" => Box::pin(async move {
                tokio::task::spawn_blocking(move || append(&call.args))
                    .await
                    .map_err(|e| e.to_string())?
                    .map(|v| (v, None))
            }),
            what if what.starts_with("files.agent.") => Box::pin(async move {
                me.require_system_app(&call.app).await?;
                tokio::task::spawn_blocking(move || agent_files::run(&call.what, &call.args))
                    .await
                    .map_err(|e| e.to_string())?
                    .map(|v| (v, None))
            }),
            "telemetry.record" => Box::pin(async move {
                me.record_telemetry(&call.args);
                Ok((Value::Null, None))
            }),
            what if what.starts_with("program.") => Box::pin(async move { me.programs.answer(&call).await }),
            what if what.starts_with("blobs.") || what.starts_with("artifacts.") => Box::pin(me.blobs(call)),
            "device.open" => Box::pin(async move { plain(json!(me.open(&call.args)?)) }),
            "mcp.call" => Box::pin(async move { plain(me.helper(&call).await?) }),
            what if ["inspector.", "chrome.", "desktop."].iter().any(|b| what.starts_with(b)) => {
                me.native.call(call)
            }
            _ => return Err(call),
        })
    }

    /// Checks that `app` is approved as a system app on this network before allowing scoped agent-folder access.
    async fn require_system_app(&self, app: &str) -> Result<(), String> {
        let Some(client) = self.client.get() else {
            return Err(refused(format!("{app} cannot access agent files: device client is not open.")));
        };
        if !client.is_system_app(app).await {
            return Err(refused(format!("{app} cannot access agent files: requires system app approval in Settings.")));
        }
        Ok(())
    }

    /// Forwards `env.TELEMETRY.record` calls from a device function to `client.report`.
    fn record_telemetry(&self, args: &Value) {
        let Some(client) = self.client.get() else { return };
        let shared = args["attributes"].as_object();
        for record in args["records"].as_array().into_iter().flatten() {
            let mut item = record.clone();
            if let Some(shared) = shared
                && let Some(obj) = item.as_object_mut()
            {
                let attrs = obj.entry("attributes").or_insert_with(|| json!({})).as_object_mut();
                if let Some(attrs) = attrs {
                    for (k, v) in shared {
                        attrs.entry(k.clone()).or_insert_with(|| v.clone());
                    }
                }
            }
            client.report(item);
        }
    }

    /// `env.MCP.call`: the tool of the helper the app brings, run as its own, and its answer's `result`, or a refusal
    /// with what it said went wrong.
    async fn helper(&self, call: &PlatformCall) -> Result<Value, String> {
        let asked = json!({ "server": call.args["server"], "tool": call.args["tool"], "arguments": call.args["args"] });
        let answer = self.helpers.forward(&call.app, &asked).await.map_err(|e| refused(format!("{e:#}")))?;
        if answer["isError"] == true {
            return Err(refused(answer["content"][0]["text"].as_str().unwrap_or("The helper couldn't do that.")));
        }
        Ok(answer["structuredContent"]["result"].clone())
    }

    /// A secret the Vault sealed to this device for `handle` alone, which only this device's key opens.
    fn open(&self, args: &Value) -> Result<String, String> {
        use base64::Engine;
        let (Some(sealed), Some(handle)) = (args["sealed"].as_str(), args["handle"].as_str()) else {
            return Err(refused("A secret is given sealed, with its handle."));
        };
        let sealed = base64::engine::general_purpose::STANDARD
            .decode(sealed)
            .map_err(|_| refused("A sealed secret is base64."))?;
        let opened = client::sealed::open(&self.key, &format!("one/vault/1/handle\n{handle}"), &sealed)
            .map_err(|e| refused(format!("{e:#}")))?;
        String::from_utf8(opened).map_err(|_| refused("A secret is text."))
    }
}

fn text<'a>(args: &'a Value, name: &str) -> Result<&'a str, String> {
    args[name].as_str().ok_or_else(|| refused(format!("No {name} was given.")))
}

fn home() -> Result<PathBuf, String> {
    dirs::home_dir().ok_or_else(|| refused("This user has no home folder."))
}

/// A path as a person gives it: `~` is their home folder, and a relative path is from it.
fn expand(path: &str) -> Result<PathBuf, String> {
    let home = home()?;
    Ok(match path.strip_prefix('~') {
        Some("") => home,
        Some(rest) if rest.starts_with(['/', '\\']) => home.join(&rest[1..]),
        _ => home.join(path),
    })
}

fn now() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
}

/// What an `io::Error` on `path` is to a person.
fn said(verb: &str, path: &str, error: std::io::Error) -> String {
    use std::io::ErrorKind::*;
    refused(match error.kind() {
        NotFound => format!("There's no file or folder {path} on this device."),
        StorageFull => format!("There's no room on this device to write {path}."),
        PermissionDenied => format!("Permission denied to {verb} {path} on this device."),
        IsADirectory => format!("{path} is a folder, not a file."),
        NotADirectory => format!("Part of {path} is a file, not a folder."),
        ReadOnlyFilesystem => format!("The filesystem for {path} is read-only."),
        _ => format!("Couldn't {verb} {path}: {error}."),
    })
}

/// `env.SHELL.run`: `command` by `sh -c` (`cmd.exe /c` on Windows) in `dir` (the home folder if none), for at most
/// `timeout` seconds (60), with `env`, and without what tells this program which client it is (`ONE_HOME`,
/// `ONE_SUBJECT`…), which another network's app started here would take for its own. Its exit code, -1 where it was
/// stopped, and the end of what it printed.
async fn run(args: &Value) -> Result<Value, String> {
    let command = text(args, "command")?;
    let dir = match args["dir"].as_str() {
        Some(dir) => expand(dir)?,
        None => home()?,
    };
    if !dir.is_dir() {
        return Err(refused(format!("There's no folder {} on this device", dir.display())));
    }
    let timeout = args["timeout"].as_u64().unwrap_or(60);
    let folder = std::env::temp_dir();
    let id = format!("{}-{}", std::process::id(), now());
    let (out, err) = (folder.join(format!("one-rs-out-{id}")), folder.join(format!("one-rs-err-{id}")));
    let file = |path: &Path| std::fs::File::create(path).map_err(|e| e.to_string());
    let mut child = program(command);
    child.current_dir(&dir).stdin(Stdio::null()).stdout(file(&out)?).stderr(file(&err)?);
    for (name, _) in std::env::vars().filter(|(name, _)| name.starts_with("ONE_")) {
        child.env_remove(name);
    }
    for (name, value) in args["env"].as_object().into_iter().flatten() {
        child.env(name, value.as_str().unwrap_or_default());
    }
    let mut child = child.spawn().map_err(|e| refused(format!("Couldn't start the shell: {e}")))?;
    // Where the call is dropped before the command ends (its caller cancelled it), the command is stopped with what it
    // started, and what it printed is removed.
    let mut stopping = Stopping { pid: child.id(), files: vec![out.clone(), err.clone()] };
    let exit = match tokio::time::timeout(Duration::from_secs(timeout), child.wait()).await {
        Ok(status) => status.map_err(|e| e.to_string())?.code().map_or(-1, i64::from),
        Err(_) => {
            stop(&child).await;
            let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
            -1
        }
    };
    stopping.pid = None;
    let (stdout, mut stderr) = (tail(&out), tail(&err));
    let _ = (std::fs::remove_file(&out), std::fs::remove_file(&err));
    if exit == -1 {
        if !(stderr.is_empty() || stderr.ends_with('\n')) {
            stderr.push('\n');
        }
        stderr.push_str(&format!("(stopped after {timeout}s)"));
    }
    Ok(json!({ "exit": exit, "stdout": stdout, "stderr": stderr }))
}

/// The shell that runs `command`, in a process group of its own, so its timeout stops all it started in the
/// foreground and nothing else.
#[cfg(unix)]
fn program(command: &str) -> tokio::process::Command {
    let mut program = tokio::process::Command::new("sh");
    program.args(["-c", command]).process_group(0);
    program
}

/// The shell that runs `command`. Windows is handed the command line as it is, which `cmd` reads as it would a
/// person's (`/s` takes only the outer quotes off), in parentheses so its input and outputs are all of it's.
#[cfg(windows)]
fn program(command: &str) -> tokio::process::Command {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut program = tokio::process::Command::new("cmd.exe");
    program.raw_arg(format!("/d /s /c \"({command})\"")).creation_flags(CREATE_NO_WINDOW);
    program
}

/// A command a call dropped before it ended: stopped, as its timeout stops it, and its output files removed.
struct Stopping {
    /// The command's process, none once it ended.
    pid: Option<u32>,
    files: Vec<PathBuf>,
}

impl Drop for Stopping {
    fn drop(&mut self) {
        if let Some(pid) = self.pid {
            kill(pid);
        }
        for file in &self.files {
            let _ = std::fs::remove_file(file);
        }
    }
}

#[cfg(unix)]
fn kill(pid: u32) {
    // SAFETY: a signal to a process group this program made, by its number.
    unsafe { libc::killpg(pid as i32, libc::SIGKILL) };
}

#[cfg(windows)]
fn kill(pid: u32) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).creation_flags(0x0800_0000).status();
}

#[cfg(unix)]
async fn stop(child: &tokio::process::Child) {
    if let Some(pid) = child.id() {
        // SAFETY: a signal to a process group this program made, by its number.
        unsafe { libc::killpg(pid as i32, libc::SIGKILL) };
    }
}

#[cfg(windows)]
async fn stop(child: &tokio::process::Child) {
    if let Some(pid) = child.id() {
        let _ = tokio::process::Command::new("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).output().await;
    }
}

/// The last `MOST` bytes of the file at `path`, saying how many before them were cut.
fn tail(path: &Path) -> String {
    let read = || -> std::io::Result<String> {
        let mut file = std::fs::File::open(path)?;
        let size = file.metadata()?.len();
        let cut = size.saturating_sub(MOST);
        file.seek(SeekFrom::Start(cut))?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        Ok(if cut > 0 { format!("({cut} earlier bytes cut) …{text}") } else { text })
    };
    read().unwrap_or_default()
}

#[cfg(unix)]
fn mode(metadata: &std::fs::Metadata) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    Some(metadata.permissions().mode() & 0o7777)
}

#[cfg(not(unix))]
fn mode(_metadata: &std::fs::Metadata) -> Option<u32> {
    None
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: Option<u64>, raw: &str) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    match mode {
        Some(mode) => std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode as u32))
            .map_err(|why| said("set permissions on", raw, why)),
        None => Ok(()),
    }
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: Option<u64>, _raw: &str) -> Result<(), String> {
    Ok(())
}

/// A folder's files, links counted as files, and their bytes.
fn count(dir: &Path) -> std::io::Result<(u64, u64)> {
    let mut counted = (0, 0);
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_dir() {
            let (files, bytes) = count(&entry.path())?;
            counted = (counted.0 + files, counted.1 + bytes);
        } else if kind.is_file() {
            counted = (counted.0 + 1, counted.1 + entry.metadata()?.len());
        } else if kind.is_symlink() {
            counted.0 += 1;
        }
    }
    Ok(counted)
}

/// What's in `dir` (not `dir` itself) as a gzipped tar, keeping modes and links.
fn pack(dir: &Path) -> std::io::Result<Vec<u8>> {
    let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    let mut tar = tar::Builder::new(gz);
    tar.follow_symlinks(false);
    tar.append_dir_all(".", dir)?;
    tar.into_inner()?.finish()
}

fn unpack(tar: &[u8], into: &Path) -> std::io::Result<()> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(tar));
    archive.set_preserve_permissions(true);
    archive.unpack(into)
}

/// A file in `folder` to put what's coming in, before it's renamed into place, so nothing reads half of it.
fn beside(folder: &Path, what: &str) -> PathBuf {
    folder.join(format!(".one-rs-{what}-{}-{}", std::process::id(), now()))
}

/// Takes the file away once it's done with, whether or not what it was for worked.
struct Temporary(PathBuf);

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// What's at `path`, as `DeviceFile` says it.
fn described(path: &Path, metadata: &std::fs::Metadata, files: u64, bytes: u64) -> Value {
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let kind = if metadata.is_dir() { "folder" } else { "file" };
    json!({ "path": path, "kind": kind, "name": name, "mode": mode(metadata), "files": files, "bytes": bytes })
}

/// `env.FILES.read`: the file at `path`, or what's in the folder there as a gzipped tar.
fn read(args: &Value) -> PlatformAnswer {
    let raw = text(args, "path")?;
    let path = expand(raw)?;
    let metadata = std::fs::metadata(&path).map_err(|why| said("read", raw, why))?;
    if metadata.is_file() {
        let bytes = std::fs::read(&path).map_err(|why| said("read", raw, why))?;
        return Ok((described(&path, &metadata, 1, metadata.len()), Some(bytes.into())));
    }
    if !metadata.is_dir() {
        return Err(refused(format!("{raw} is neither a file nor a folder.")));
    }
    let (files, bytes) = count(&path).map_err(|why| said("pack", raw, why))?;
    let packed = pack(&path).map_err(|why| said("pack", raw, why))?;
    Ok((described(&path, &metadata, files, bytes), Some(packed.into())))
}

/// `env.FILES.write`: `body` at `path`, as `read` gave it: a file inside `path` if that's a folder or ends in `/`,
/// keeping its `name`; a folder inside an existing one too, unless `trailingSlash` says the source's path ended in `/`.
fn write(args: &Value, body: &[u8]) -> Result<Value, String> {
    let raw = text(args, "path")?;
    let path = expand(raw)?;
    let name = args["name"].as_str().unwrap_or_default();
    let to = if args["kind"] == "folder" {
        if path.is_file() {
            return Err(refused(format!("{raw} is a file, not a folder.")));
        }
        let to = if path.is_dir() && args["trailingSlash"] != true { path.join(name) } else { path };
        let existed = to.is_dir();
        std::fs::create_dir_all(&to).map_err(|why| said("create folder for", raw, why))?;
        unpack(body, &to).map_err(|why| said("write", raw, why))?;
        if !existed {
            set_mode(&to, args["mode"].as_u64(), raw)?;
        }
        to
    } else {
        let to = if raw.ends_with(['/', '\\']) || path.is_dir() { path.join(name) } else { path };
        let folder = to.parent().ok_or_else(|| refused("A file has a folder."))?;
        std::fs::create_dir_all(folder).map_err(|why| said("create folder for", raw, why))?;
        let coming = Temporary(beside(folder, "recv"));
        std::fs::write(&coming.0, body).map_err(|why| said("write", raw, why))?;
        set_mode(&coming.0, args["mode"].as_u64(), raw)?;
        std::fs::rename(&coming.0, &to).map_err(|why| said("write", raw, why))?;
        to
    };
    Ok(json!({ "path": to }))
}

/// `env.FILES.copy`: a file or folder on this device, keeping modes, by `write`'s rules for where it goes.
fn copy(args: &Value) -> Result<Value, String> {
    let (raw_from, raw_to) = (text(args, "from")?, text(args, "to")?);
    let (from, to) = (expand(raw_from)?, expand(raw_to)?);
    let metadata = std::fs::metadata(&from).map_err(|why| said("read", raw_from, why))?;
    let name = from.file_name().map(PathBuf::from).unwrap_or_default();
    let (to, files, bytes) = if metadata.is_file() {
        let to = if raw_to.ends_with(['/', '\\']) || to.is_dir() { to.join(&name) } else { to };
        let folder = to.parent().ok_or_else(|| refused("A file has a folder."))?;
        std::fs::create_dir_all(folder).map_err(|why| said("create folder for", raw_to, why))?;
        let coming = Temporary(beside(folder, "cp"));
        std::fs::copy(&from, &coming.0).map_err(|why| said("write", raw_to, why))?;
        std::fs::rename(&coming.0, &to).map_err(|why| said("write", raw_to, why))?;
        (to, 1, metadata.len())
    } else if metadata.is_dir() {
        if to.is_file() {
            return Err(refused(format!("{raw_to} is a file, not a folder.")));
        }
        let to = if to.is_dir() && !raw_from.ends_with(['/', '\\']) { to.join(&name) } else { to };
        let existed = to.is_dir();
        let (files, bytes) = count(&from).map_err(|why| said("copy", raw_from, why))?;
        let packed = pack(&from).map_err(|why| said("copy", raw_from, why))?;
        std::fs::create_dir_all(&to).map_err(|why| said("create folder for", raw_to, why))?;
        unpack(&packed, &to).map_err(|why| said("write", raw_to, why))?;
        if !existed {
            set_mode(&to, mode(&metadata).map(u64::from), raw_to)?;
        }
        (to, files, bytes)
    } else {
        return Err(refused(format!("{raw_from} is neither a file nor a folder.")));
    };
    let mut out = described(&to, &metadata, files, bytes);
    out["from"] = json!(from);
    out["to"] = json!(to);
    Ok(out)
}

/// `env.FILES.append`: `text` at the end of the file at `path`, made with its folders if it isn't there.
fn append(args: &Value) -> Result<Value, String> {
    use std::io::Write;
    let raw = text(args, "path")?;
    let path = expand(raw)?;
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder).map_err(|why| said("create folder for", raw, why))?;
    }
    let mut file =
        std::fs::OpenOptions::new().create(true).append(true).open(&path).map_err(|why| said("write", raw, why))?;
    file.write_all(args["text"].as_str().unwrap_or_default().as_bytes()).map_err(|why| said("write", raw, why))?;
    Ok(Value::Null)
}
