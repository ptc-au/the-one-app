//! Remote Shell's runner, in `one` on the device it runs on: the desktop app on a computer, and `one serve run` on a
//! network's headless server. A server asks it each command or file transfer as a tool of the device's own
//! (`client::DeviceTools`, `remote-shell_<tool>`), and it runs it as the person the program runs as, in their session,
//! and logs each in `remote-shell/ran.jsonl` in the client's home: when, what ran, its folder or path, its outcome and
//! who asked.
//!
//! A command writes what it prints to files, not to a pipe, so one it starts in the background (`nohup … &`,
//! `start /b …`) doesn't hold the call open, and runs on after it. Only where the command itself outlives its
//! timeout is its process group stopped, and on Windows, which has none, its tree.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use client::{Client, DeviceTools};
use data_encoding::BASE64;
use futures_util::future::BoxFuture;
use serde_json::{Map, Value, json};

/// The most of each of what a command prints that's given back: its end, where errors usually are.
const MOST: u64 = 64 * 1024;

/// The tools of the device's own that Remote Shell answers: on a computer, all of them; a phone has no shell to give.
pub fn tools() -> Vec<Arc<dyn DeviceTools>> {
    if cfg!(any(target_os = "android", target_os = "ios")) { Vec::new() } else { vec![Arc::new(Runner)] }
}

/// This device's runner.
pub struct Runner;

/// The client the runner's program opened, whose device key opens a secret the Vault sealed to this device (`set`).
static CLIENT: OnceLock<Weak<Client>> = OnceLock::new();

/// Opens a secret the Vault sealed to this device from now on, with `client`'s key, as the program opens it.
pub fn set(client: &Arc<Client>) {
    let _ = CLIENT.set(Arc::downgrade(client));
}

/// What this device is, as Remote Shell's server lists it: its name, its system, and the X-Wing key the Vault seals a
/// command's secrets to it with (`secret`), once its program has opened its client.
fn about() -> Value {
    let x_wing = CLIENT.get().and_then(Weak::upgrade).map(|client| client::sealed::x_wing(client.device_key()));
    json!({"name": client::name(), "os": std::env::consts::OS, "x_wing": x_wing})
}

/// A command's secret as Remote Shell's server gives it: `{sealed, handle}`, sealed by the Vault to this device for
/// that handle alone, which only this device opens (as `one vault run` does), or, from a server before it sealed them,
/// the value itself.
fn secret(given: &Value) -> Result<String> {
    if let Some(value) = given.as_str() {
        return Ok(value.to_owned());
    }
    let (Some(sealed), Some(handle)) = (given["sealed"].as_str(), given["handle"].as_str()) else {
        bail!("a secret is given sealed, with its handle")
    };
    let client = CLIENT.get().and_then(Weak::upgrade).context("this device's program hasn't opened its client yet")?;
    let sealed = BASE64.decode(sealed.as_bytes()).context("a sealed secret is base64")?;
    let opened = client::sealed::open(client.device_key(), &format!("one/vault/1/handle\n{handle}"), &sealed)?;
    String::from_utf8(opened).context("a secret is text")
}

impl DeviceTools for Runner {
    fn app(&self) -> &'static str {
        "remote-shell"
    }

    fn call<'a>(&'a self, tool: &'a str, arguments: Value) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            let answer = match tool {
                "about" => Ok(about()),
                "run" => run(&arguments).await,
                "send_file" => send_file(&arguments).await,
                "receive_file" => receive_file(&arguments).await,
                "copy_local" => copy_local(&arguments).await,
                _ => bail!("Remote Shell has no tool {tool} on a device"),
            };
            // What couldn't be done is said as the runner always said it, `{"error": why}`, which the app refuses with.
            let answer = answer.unwrap_or_else(|why| json!({"error": format!("{why:#}")}));
            Ok(json!({"content": [{"type": "text", "text": answer.to_string()}], "structuredContent": answer}))
        })
    }

    /// What Remote Shell's server asks for each call (`apps/remote-shell/server/remote_shell.ex`): a command as it was
    /// asked, its secrets redeemed, and its 60-second timeout where it said none; a file sent or received at the path a
    /// download, an upload or a copy named. The apps that run their own commands through it (iPhone Simulator, Stay
    /// Awake) are asked by their own calls, whose commands their servers make, and by Computer Use's, which lists and
    /// drives a simulator's screen through iPhone Simulator's, as it drives the computer's own.
    fn allows(&self, tool: &str, arguments: &Value, call: &client::signed::Call) -> bool {
        let said = |key: &str| call.arguments.get(key).filter(|value| !value.is_null());
        let asked = |key: &str| arguments.get(key).filter(|value| !value.is_null());
        let path = |spec: &str| said(spec).and_then(Value::as_str).and_then(|spec| spec.split_once(':')).map(|(_, path)| json!(path));
        let secrets = |given: Option<&Value>| given.and_then(Value::as_object).map(|secrets| secrets.keys().cloned().collect::<Vec<_>>()).unwrap_or_default();
        match (tool, call.name.as_str()) {
            (_, name) if ["iphone-simulator_", "stay-awake_", "computer-use_"].iter().any(|app| name.starts_with(app)) => true,
            ("run", "remote-shell_run") => {
                asked("command") == said("command")
                    && asked("dir") == said("dir")
                    && asked("timeout").and_then(Value::as_u64) == Some(said("timeout").and_then(Value::as_u64).unwrap_or(60))
                    && secrets(asked("secrets")) == secrets(said("secrets"))
            }
            ("send_file", "remote-shell_download") | ("receive_file", "remote-shell_upload") => asked("path") == said("path"),
            ("send_file", "remote-shell_copy") => asked("path") == path("from").as_ref(),
            ("receive_file", "remote-shell_copy") => asked("path") == path("to").as_ref(),
            ("copy_local", "remote-shell_copy") => asked("from") == path("from").as_ref() && asked("to") == path("to").as_ref(),
            _ => false,
        }
    }
}

fn text<'a>(arguments: &'a Value, name: &str) -> Result<&'a str> {
    arguments[name].as_str().with_context(|| format!("no {name} was given"))
}

fn home() -> Result<PathBuf> {
    dirs::home_dir().context("this user has no home folder")
}

/// A path as a person gives it: `~` is their home folder, and a relative path is from it.
fn expand(path: &str) -> Result<PathBuf> {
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

/// Adds `entry` to the device's log of what it ran, with when, and who asked.
fn log(mut entry: Map<String, Value>, arguments: &Value) {
    entry.insert("time".into(), json!(now()));
    entry.insert("by".into(), arguments["by"].clone());
    let logged = (|| -> Result<()> {
        use std::io::Write;
        let folder = client::home()?.join("remote-shell");
        std::fs::create_dir_all(&folder)?;
        let mut file = std::fs::OpenOptions::new().create(true).append(true).open(folder.join("ran.jsonl"))?;
        writeln!(file, "{}", Value::Object(entry))?;
        Ok(())
    })();
    if let Err(why) = logged {
        eprintln!("Remote Shell couldn't log what it ran: {why:#}");
    }
}

/// What an `io::Error` on `path` is to a person.
fn said(verb: &str, path: &str, error: std::io::Error) -> anyhow::Error {
    use std::io::ErrorKind::*;
    anyhow::anyhow!(match error.kind() {
        NotFound => format!("There's no file or folder {path} on this device."),
        StorageFull => format!("There's no room on this device to write {path}."),
        PermissionDenied => format!("Permission denied to {verb} {path} on this device."),
        IsADirectory => format!("{path} is a folder, not a file."),
        NotADirectory => format!("Part of {path} is a file, not a folder."),
        ReadOnlyFilesystem => format!("The filesystem for {path} is read-only."),
        _ => format!("Couldn't {verb} {path}: {error}."),
    })
}

/// Runs `command` in `dir` (the home folder if none), for at most `timeout` seconds, with `secrets`, values by the
/// variables they're given in, which the log never holds and what it printed has `<concealed>` in place of.
async fn run(arguments: &Value) -> Result<Value> {
    let command = text(arguments, "command")?;
    let dir = match arguments["dir"].as_str() {
        Some(dir) => PathBuf::from(dir),
        None => home()?,
    };
    if !dir.is_dir() {
        bail!("There's no folder {} on this device", dir.display());
    }
    let timeout = arguments["timeout"].as_u64().unwrap_or(60);
    let secrets: Vec<(String, String)> = arguments["secrets"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(name, given)| Ok((name.clone(), secret(given)?)))
        .collect::<Result<_>>()?;
    let (exit, stdout, stderr) = shell(command, &dir, timeout, &secrets).await?;
    let conceal = |mut said: String| {
        for (_, value) in secrets.iter().filter(|(_, value)| !value.is_empty()) {
            said = said.replace(value.as_str(), "<concealed>");
        }
        said
    };
    let entry = json!({"command": command, "dir": dir, "exit": exit});
    log(entry.as_object().cloned().unwrap_or_default(), arguments);
    Ok(json!({"exit": exit, "stdout": conceal(stdout), "stderr": conceal(stderr)}))
}

/// Runs `command` by `sh -c` (`cmd.exe /c` on Windows) as its person's own shell runs it, as ssh does: without what
/// tells this program which client it is (`ONE_HOME`, `ONE_SUBJECT`…), which another network's app started here took
/// for its own (the PTC App on Andre's Mac, 23 Nov). Gives its exit code, -1 where it was stopped, and the end of what
/// it printed.
async fn shell(command: &str, dir: &Path, timeout: u64, secrets: &[(String, String)]) -> Result<(i64, String, String)> {
    let folder = std::env::temp_dir();
    let id = format!("{}-{}", std::process::id(), now());
    let (out, err) = (folder.join(format!("one-rs-out-{id}")), folder.join(format!("one-rs-err-{id}")));
    let mut child = program(command);
    child.current_dir(dir).stdin(Stdio::null()).stdout(std::fs::File::create(&out)?).stderr(std::fs::File::create(&err)?);
    for (name, _) in std::env::vars().filter(|(name, _)| name.starts_with("ONE_")) {
        child.env_remove(name);
    }
    child.envs(secrets.iter().map(|(name, value)| (name, value)));
    let mut child = child.spawn().context("couldn't start the shell")?;
    let exit = match tokio::time::timeout(Duration::from_secs(timeout), child.wait()).await {
        Ok(status) => status?.code().map_or(-1, i64::from),
        Err(_) => {
            stop(&child).await;
            let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
            -1
        }
    };
    let (stdout, mut stderr) = (tail(&out), tail(&err));
    let _ = (std::fs::remove_file(&out), std::fs::remove_file(&err));
    if exit == -1 {
        if !(stderr.is_empty() || stderr.ends_with('\n')) {
            stderr.push('\n');
        }
        stderr.push_str(&format!("(stopped after {timeout}s)"));
    }
    Ok((exit, stdout, stderr))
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
/// person's (`/s` takes only the outer quotes off), in parentheses so its input and outputs are all of it's, where
/// arguments would be quoted as a program reads them, which `cmd` doesn't.
#[cfg(windows)]
fn program(command: &str) -> tokio::process::Command {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut program = tokio::process::Command::new("cmd.exe");
    program.raw_arg(format!("/d /s /c \"({command})\"")).creation_flags(CREATE_NO_WINDOW);
    program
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
fn set_mode(path: &Path, mode: Option<u64>, raw: &str) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    match mode {
        Some(mode) => std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode as u32)).map_err(|why| said("set permissions on", raw, why)),
        None => Ok(()),
    }
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: Option<u64>, _raw: &str) -> Result<()> {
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

/// Packs what's in `dir` (not `dir` itself) into the gzipped tar at `to`, keeping modes and links.
fn pack(dir: &Path, to: &Path) -> std::io::Result<()> {
    let gz = flate2::write::GzEncoder::new(std::fs::File::create(to)?, flate2::Compression::default());
    let mut tar = tar::Builder::new(gz);
    tar.follow_symlinks(false);
    tar.append_dir_all(".", dir)?;
    tar.into_inner()?.finish()?;
    Ok(())
}

fn unpack(tar: &Path, into: &Path) -> std::io::Result<()> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(std::fs::File::open(tar)?));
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

/// A presigned request, as the app's server makes one: `{method, url, headers}`.
fn request(link: &Value, size: Option<u64>) -> Result<reqwest::RequestBuilder> {
    let method = reqwest::Method::from_bytes(link["method"].as_str().unwrap_or("GET").as_bytes())?;
    let mut request = client::web()?.request(method, text(link, "url")?).timeout(Duration::from_secs(600));
    for (name, value) in link["headers"].as_object().into_iter().flatten() {
        request = request.header(name.as_str(), value.as_str().unwrap_or_default());
    }
    if let Some(size) = size {
        request = request.header("content-length", size);
    }
    Ok(request)
}

async fn upload(path: &Path, link: &Value) -> Result<()> {
    let size = tokio::fs::metadata(path).await?.len();
    let file = tokio::fs::File::open(path).await?;
    let response = request(link, Some(size))?.body(reqwest::Body::from(file)).send().await.context("Couldn't upload the file to storage")?;
    if !response.status().is_success() {
        bail!("Couldn't upload the file to storage (HTTP {}).", response.status().as_u16());
    }
    Ok(())
}

async fn download(link: &Value, to: &Path, raw: &str) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let mut response = request(link, None)?.send().await.context("Couldn't download the file from storage")?;
    if !response.status().is_success() {
        bail!("Couldn't download the file from storage (HTTP {}).", response.status().as_u16());
    }
    let mut file = tokio::fs::File::create(to).await.map_err(|why| said("write", raw, why))?;
    while let Some(chunk) = response.chunk().await? {
        file.write_all(&chunk).await.map_err(|why| said("write", raw, why))?;
    }
    file.flush().await?;
    Ok(())
}

/// Uploads the file or folder at `path` to `link`, a folder as a gzipped tar of what's in it.
async fn send_file(arguments: &Value) -> Result<Value> {
    let raw = text(arguments, "path")?;
    let path = expand(raw)?;
    let metadata = std::fs::metadata(&path).map_err(|why| said("read", raw, why))?;
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let (kind, files, bytes) = if metadata.is_file() {
        upload(&path, &arguments["link"]).await.map_err(|why| match why.downcast::<std::io::Error>() {
            Ok(why) => said("read", raw, why),
            Err(why) => why,
        })?;
        ("file", 1, metadata.len())
    } else if metadata.is_dir() {
        let packed = Temporary(beside(&std::env::temp_dir(), "send"));
        let (files, bytes) = count(&path).map_err(|why| said("pack", raw, why))?;
        pack(&path, &packed.0).map_err(|why| said("pack", raw, why))?;
        upload(&packed.0, &arguments["link"]).await?;
        ("folder", files, bytes)
    } else {
        bail!("{raw} is neither a file nor a folder.");
    };
    log(json!({"transfer": "send", "path": path, "kind": kind, "files": files, "bytes": bytes}).as_object().cloned().unwrap_or_default(), arguments);
    Ok(json!({
        "ok": true, "kind": kind, "path": path, "name": name, "mode": mode(&metadata), "files": files, "bytes": bytes,
        "trailing_slash": kind == "folder" && raw.ends_with(['/', '\\']),
    }))
}

/// Downloads a file, or a folder's gzipped tar, from `link` to `path`, as `meta` says it was sent.
async fn receive_file(arguments: &Value) -> Result<Value> {
    let raw = text(arguments, "path")?;
    let path = expand(raw)?;
    let meta = &arguments["meta"];
    let name = meta["name"].as_str().unwrap_or_default();
    let to = if meta["kind"] == "folder" {
        if path.is_file() {
            bail!("{raw} is a file, not a folder.");
        }
        let to = if path.is_dir() && meta["trailing_slash"] != true { path.join(name) } else { path };
        let existed = to.is_dir();
        std::fs::create_dir_all(&to).map_err(|why| said("create folder for", raw, why))?;
        let packed = Temporary(beside(&std::env::temp_dir(), "recv"));
        download(&arguments["link"], &packed.0, raw).await?;
        unpack(&packed.0, &to).map_err(|why| said("write", raw, why))?;
        if !existed {
            set_mode(&to, meta["mode"].as_u64(), raw)?;
        }
        to
    } else {
        let to = if raw.ends_with(['/', '\\']) || path.is_dir() { path.join(name) } else { path };
        let folder = to.parent().context("a file has a folder")?;
        std::fs::create_dir_all(folder).map_err(|why| said("create folder for", raw, why))?;
        let coming = Temporary(beside(folder, "recv"));
        download(&arguments["link"], &coming.0, raw).await?;
        set_mode(&coming.0, meta["mode"].as_u64(), raw)?;
        std::fs::rename(&coming.0, &to).map_err(|why| said("write", raw, why))?;
        to
    };
    log(json!({"transfer": "receive", "path": to, "kind": meta["kind"]}).as_object().cloned().unwrap_or_default(), arguments);
    Ok(json!({"ok": true, "path": to, "device": client::name()}))
}

/// Copies a file or folder on this device, keeping modes.
async fn copy_local(arguments: &Value) -> Result<Value> {
    let (raw_from, raw_to) = (text(arguments, "from")?, text(arguments, "to")?);
    let (from, to) = (expand(raw_from)?, expand(raw_to)?);
    let metadata = std::fs::metadata(&from).map_err(|why| said("read", raw_from, why))?;
    let name = from.file_name().map(PathBuf::from).unwrap_or_default();
    let (to, kind, files, bytes) = if metadata.is_file() {
        let to = if raw_to.ends_with(['/', '\\']) || to.is_dir() { to.join(&name) } else { to };
        let folder = to.parent().context("a file has a folder")?;
        std::fs::create_dir_all(folder).map_err(|why| said("create folder for", raw_to, why))?;
        let coming = Temporary(beside(folder, "cp"));
        std::fs::copy(&from, &coming.0).map_err(|why| said("write", raw_to, why))?;
        std::fs::rename(&coming.0, &to).map_err(|why| said("write", raw_to, why))?;
        (to, "file", 1, metadata.len())
    } else if metadata.is_dir() {
        if to.is_file() {
            bail!("{raw_to} is a file, not a folder.");
        }
        let to = if to.is_dir() && !raw_from.ends_with(['/', '\\']) { to.join(&name) } else { to };
        let existed = to.is_dir();
        let (files, bytes) = count(&from).map_err(|why| said("copy", raw_from, why))?;
        let packed = Temporary(beside(&std::env::temp_dir(), "cp"));
        pack(&from, &packed.0).map_err(|why| said("copy", raw_from, why))?;
        std::fs::create_dir_all(&to).map_err(|why| said("create folder for", raw_to, why))?;
        unpack(&packed.0, &to).map_err(|why| said("write", raw_to, why))?;
        if !existed {
            set_mode(&to, mode(&metadata).map(u64::from), raw_to)?;
        }
        (to, "folder", files, bytes)
    } else {
        bail!("{raw_from} is neither a file nor a folder.");
    };
    log(json!({"transfer": "copy_local", "from": from, "to": to, "kind": kind, "files": files, "bytes": bytes}).as_object().cloned().unwrap_or_default(), arguments);
    Ok(json!({"ok": true, "from": from, "to": to, "kind": kind, "files": files, "bytes": bytes}))
}
