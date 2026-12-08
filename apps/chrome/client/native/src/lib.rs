//! Chrome on a person's own computer, in the desktop app: the computer's Google Chrome, started hidden
//! (`--headless=new`) or, for its person to set up or update a profile, as a window of its own on their screen, each
//! with Microsoft's Playwright MCP server beside it, run over MCP's stdio transport (`client::stdio`) and reaching it
//! over its DevTools Protocol. Chrome's servers ask it each step as a tool of the device's own (`chrome_<tool>`), as they
//! ask a network server's Chrome service (`Chrome.Browser`), and its tools are that service's.
//!
//! A browser's folder is `chrome/browsers/<session>` in the client's home, whose `profile` is its user data dir. It runs
//! as the person, on their computer, so there's no wall: the computer is theirs. Its cookies travel as DevTools gives
//! them (`cookies.json`), as Chrome's own file is encrypted with a key of this computer's.
//!
//! Playwright's MCP server is Node's: Node is downloaded from nodejs.org into `chrome/node`, checked by its published
//! SHA-256, and the MCP server installed beside it with npm, once.

mod sealed;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use client::DeviceTools;
use client::stdio::Server;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

/// Playwright's MCP server, as the network servers' Chrome runs it.
const MCP: &str = "@playwright/mcp@0.0.85";
/// How long Playwright waits to connect to Chrome, as long as a call to it may take.
const REQUEST_MS: u64 = 120_000;
/// How long a browser may go unused before it's stopped: its folder, so its profile, stays.
const IDLE: Duration = Duration::from_secs(2 * 60 * 60);
/// What keeps Chrome from work nobody asked it for, as the servers' Chrome has it.
const QUIET: &[&str] = &[
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-breakpad",
    "--disable-features=Translate,OptimizationHints,MediaRouter",
    "--renderer-process-limit=4",
];
/// What of a profile travels: `Local State` and `Default` without its caches, and its cookies as DevTools gives them.
/// Chrome's own Cookies file stays: it's encrypted with this computer's key.
const PACK_EXCLUDES: &[&str] = &[
    "Default/Cookies",
    "Default/Cookies-journal",
    "Default/Cache",
    "Default/Code Cache",
    "Default/GPUCache",
    "Default/DawnGraphiteCache",
    "Default/DawnWebGPUCache",
    "Default/Service Worker/CacheStorage",
];
const COOKIES: &str = "cookies.json";

/// The tools of the device's own that Chrome answers: on a computer with a screen, all of them; a phone has none, and a
/// network's headless server runs Chrome's service instead.
pub fn tools() -> Vec<Arc<dyn DeviceTools>> {
    if cfg!(any(target_os = "android", target_os = "ios")) { Vec::new() } else { vec![Arc::new(Browsers::default())] }
}

/// This computer's browsers, by session.
#[derive(Default)]
pub struct Browsers {
    running: Mutex<HashMap<String, Arc<Browser>>>,
    /// Node and Playwright's MCP server, once they're here.
    node: Mutex<Option<(PathBuf, PathBuf)>>,
}

struct Browser {
    chrome: Mutex<Child>,
    cdp: u16,
    mcp: Server,
    folder: PathBuf,
    created: u128,
    used: std::sync::Mutex<Instant>,
    headed: bool,
}

impl DeviceTools for Browsers {
    fn app(&self) -> &'static str {
        "chrome"
    }

    /// Chrome's server drives a browser with scripts it makes of a call of its own or Messenger's, which open a browser
    /// through it, or the Vault's, which keeps what one shows, so a call of one of those is what's asked for.
    fn allows(&self, _tool: &str, _arguments: &serde_json::Value, call: &client::signed::Call) -> bool {
        client::signed::of(&["chrome", "messenger", "vault"], call)
    }

    fn call<'a>(&'a self, tool: &'a str, arguments: Value) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            self.stop_idle().await;
            let answer = match tool {
                "about" => Ok(json!({"name": client::name(), "os": std::env::consts::OS, "chrome": chrome().is_some()})),
                // Playwright's own result, whole, which says what it couldn't do itself (`isError`).
                "call" => self.forward(&arguments).await,
                _ => self.answer(tool, &arguments).await,
            };
            let answer = answer.unwrap_or_else(|why| json!({"error": format!("{why:#}")}));
            Ok(json!({"content": [{"type": "text", "text": answer.to_string()}], "structuredContent": answer}))
        })
    }
}

impl Browsers {
    async fn answer(&self, tool: &str, arguments: &Value) -> Result<Value> {
        if tool == "list" {
            return self.list().await;
        }
        let session = session(arguments)?;
        match tool {
            "open" => self.open(session, arguments).await,
            "alive" => Ok(json!(self.alive(session).await)),
            "quit" => self.quit(session).await,
            "send_profile" => {
                let size = sealed::put(&folder(session)?.join("user-data.tar.gz"), text(arguments, "key")?, &arguments["link"]).await?;
                Ok(json!(size))
            }
            "gather" => {
                let browser = self.browser(session).await?;
                let output = browser.folder.join("output");
                std::fs::create_dir_all(&output)?;
                let env = [("SAVING", output), ("DOWNLOADS", browser.folder.join("Downloads"))];
                self.node(&arguments["script"], &strings(&arguments["arguments"]), &env, 60).await
            }
            "send_file" => {
                let browser = self.browser(session).await?;
                let file = browser.folder.join("output").join(plain(text(arguments, "name")?)?);
                Ok(json!(sealed::put(&file, text(arguments, "key")?, &arguments["link"]).await?))
            }
            "remove_file" => {
                let browser = self.browser(session).await?;
                let _ = std::fs::remove_file(browser.folder.join("output").join(plain(text(arguments, "name")?)?));
                Ok(json!("ok"))
            }
            "remove_download" => {
                let browser = self.browser(session).await?;
                let _ = std::fs::remove_file(browser.folder.join("Downloads").join(plain(text(arguments, "name")?)?));
                Ok(json!("ok"))
            }
            "cdp" => {
                let browser = self.browser(session).await?;
                let mut given = vec![format!("http://127.0.0.1:{}", browser.cdp)];
                given.extend(strings(&arguments["arguments"]));
                self.node(&arguments["script"], &given, &[], 60).await
            }
            "close" => {
                if let Some(browser) = self.running.lock().await.remove(session) {
                    browser.stop().await;
                }
                let _ = std::fs::remove_dir_all(folder(session)?);
                Ok(json!("ok"))
            }
            _ => bail!("Chrome has no tool {tool} on a device"),
        }
    }

    /// Calls a tool of the session's Playwright MCP server, and gives its result as it gave it.
    async fn forward(&self, arguments: &Value) -> Result<Value> {
        let browser = self.browser(session(arguments)?).await?;
        browser.mcp.call(text(arguments, "tool")?, arguments["arguments"].clone()).await
    }

    async fn browser(&self, session: &str) -> Result<Arc<Browser>> {
        let browser = self.running.lock().await.get(session).cloned().with_context(|| format!("{session} isn't running"))?;
        *browser.used.lock().expect("no panics") = Instant::now();
        Ok(browser)
    }

    async fn alive(&self, session: &str) -> bool {
        let browser = self.running.lock().await.get(session).cloned();
        match browser {
            Some(browser) => browser.mcp.running().await && matches!(browser.chrome.lock().await.try_wait(), Ok(None)),
            None => false,
        }
    }

    /// The browsers here: each session's folder, and whether it runs, as the servers' service lists them.
    async fn list(&self) -> Result<Value> {
        let folders = client::home()?.join("chrome/browsers");
        let mut listed = Vec::new();
        for entry in std::fs::read_dir(&folders).into_iter().flatten().flatten() {
            let session = entry.file_name().to_string_lossy().into_owned();
            let running = self.running.lock().await.get(&session).cloned();
            let created = entry.metadata().ok().and_then(|m| m.created().or(m.modified()).ok()).map(millis).unwrap_or_default();
            let (created, used, headed) = match &running {
                Some(browser) => {
                    let ago = browser.used.lock().expect("no panics").elapsed().as_millis();
                    (browser.created, millis(SystemTime::now()) - ago, browser.headed)
                }
                None => (created, created, false),
            };
            let running = running.is_some() && self.alive(&session).await;
            listed.push(json!({"session": session, "running": running, "created": created, "last_used": used, "window": headed && running}));
        }
        Ok(json!(listed))
    }

    async fn stop_idle(&self) {
        let mut running = self.running.lock().await;
        let idle: Vec<String> =
            running.iter().filter(|(_, b)| b.used.lock().expect("no panics").elapsed() > IDLE).map(|(s, _)| s.clone()).collect();
        for session in idle {
            if let Some(browser) = running.remove(&session) {
                // It starts again from its folder, so its cookies are written down first, as `quit` does: else a
                // sign-in that's only a session cookie is gone.
                let _ = self.cookies_out(&browser).await;
                browser.stop().await;
            }
        }
    }

    /// Writes the browser's cookies into its profile (`COOKIES`), for whatever starts from it next.
    async fn cookies_out(&self, browser: &Browser) -> Result<()> {
        let base = format!("http://127.0.0.1:{}", browser.cdp);
        let cookies = browser.folder.join("profile").join(COOKIES).to_string_lossy().into_owned();
        let out = self.node(&json!(include_str!("cookies-out.js")), &[base, cookies], &[], 30).await?;
        if out["exit"] != 0 {
            bail!("Couldn't read the browser's cookies: {}", out["stderr"].as_str().unwrap_or_default().trim());
        }
        Ok(())
    }

    /// Starts the browser `session` (or keeps the one running): from the profile `user_data` hands it (a link and the
    /// key its blob is sealed with) if its folder has none yet, hidden unless `headed`, at `url` if one's given.
    async fn open(&self, session: &str, arguments: &Value) -> Result<Value> {
        if self.alive(session).await {
            return Ok(json!({"session": session}));
        }
        let chrome = chrome().context("Google Chrome isn't installed on this computer: google.com/chrome has it")?;
        let (node, cli) = self.setup().await?;
        let folder = folder(session)?;
        let profile = folder.join("profile");
        let fresh = !profile.exists();
        std::fs::create_dir_all(&profile)?;
        std::fs::create_dir_all(folder.join("Downloads"))?;
        std::fs::create_dir_all(folder.join("output"))?;
        if fresh && let Some(link) = arguments["user_data"]["link"].as_object() {
            let tarball = folder.join("user-data.tar.gz");
            sealed::get(&Value::Object(link.clone()), text(&arguments["user_data"], "key")?, &tarball).await?;
            let unpacked = Command::new("tar").arg("-xzf").arg(&tarball).arg("-C").arg(&profile).output().await?;
            if !unpacked.status.success() {
                bail!("Couldn't open the profile {session} was handed: {}", String::from_utf8_lossy(&unpacked.stderr).trim());
            }
            let _ = std::fs::remove_file(&tarball);
        }
        downloads_to(&profile, &folder.join("Downloads"))?;
        let headed = arguments["headed"] == true;
        let _ = std::fs::remove_file(profile.join("DevToolsActivePort"));
        let mut command = Command::new(&chrome);
        command.arg(format!("--user-data-dir={}", profile.display())).arg("--remote-debugging-port=0");
        command.args(["--no-first-run", "--no-default-browser-check", "--window-size=1280,800"]);
        if headed {
            messaging_hosts(&profile)?;
            command.arg("--new-window");
        } else {
            command.args(["--headless=new", "--disable-blink-features=AutomationControlled"]);
            command.arg(format!("--user-agent={}", agent(&chrome).await));
        }
        // Its profile is the One App's, whose cookies travel as DevTools gives them, so it keeps them with no key of
        // the computer's: a Mac's keychain must never prompt on its person's screen for a browser they didn't open, and
        // on Linux, where no keyring answers D-Bus, Chrome waits 25 s for one before it takes its first cookie.
        if cfg!(target_os = "macos") {
            command.args(["--use-mock-keychain", "--disable-crash-reporter"]);
        } else if cfg!(target_os = "linux") {
            command.arg("--password-store=basic");
        }
        command.args(QUIET).arg(arguments["url"].as_str().unwrap_or("about:blank"));
        command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(std::fs::File::create(folder.join("chrome.log"))?).kill_on_drop(true);
        let mut child = command.spawn().with_context(|| format!("couldn't start {}", chrome.display()))?;
        let cdp = match devtools(&profile, &mut child, &folder.join("chrome.log")).await {
            Ok(port) => port,
            Err(why) => {
                let _ = child.kill().await;
                return Err(why);
            }
        };
        let base = format!("http://127.0.0.1:{cdp}");
        if profile.join(COOKIES).exists() {
            let cookies = profile.join(COOKIES).to_string_lossy().into_owned();
            let put = self.node(&json!(include_str!("cookies-in.js")), &[base.clone(), cookies], &[], 30).await?;
            if put["exit"] != 0 {
                let _ = child.kill().await;
                bail!("Couldn't put back the profile's cookies: {}", put["stderr"].as_str().unwrap_or_default().trim());
            }
            let _ = std::fs::remove_file(profile.join(COOKIES));
        }
        let mut mcp = Command::new(&node);
        mcp.arg(&cli).args(["--cdp-endpoint", &base, "--cdp-timeout", &REQUEST_MS.to_string(), "--shared-browser-context"]);
        mcp.arg("--output-dir").arg(folder.join("output"));
        let mcp = match Server::start(mcp, &folder.join("mcp.log")).await {
            Ok(mcp) => mcp,
            Err(why) => {
                let _ = child.kill().await;
                return Err(why.context("Playwright's MCP server didn't start"));
            }
        };
        let browser = Browser {
            chrome: child.into(),
            cdp,
            mcp,
            folder,
            created: millis(SystemTime::now()),
            used: Instant::now().into(),
            headed,
        };
        self.running.lock().await.insert(session.to_owned(), Arc::new(browser));
        Ok(json!({"session": session}))
    }

    /// Quits the browser's Chrome as a person would, so it writes everything down, and packs what of its profile
    /// travels into a gzipped tarball beside it: its path and size.
    async fn quit(&self, session: &str) -> Result<Value> {
        let browser = self.browser(session).await?;
        let base = format!("http://127.0.0.1:{}", browser.cdp);
        let profile = browser.folder.join("profile");
        self.cookies_out(&browser).await?;
        let closed = self.node(&json!(include_str!("close.js")), &[base], &[], 30).await?["exit"] == 0;
        {
            let mut chrome = browser.chrome.lock().await;
            if tokio::time::timeout(Duration::from_secs(10), chrome.wait()).await.is_err() {
                let _ = chrome.kill().await;
            }
        }
        browser.mcp.stop().await;
        self.running.lock().await.remove(session);
        let preferences = profile.join("Default/Preferences");
        if let Ok(was) = std::fs::read_to_string(&preferences) {
            std::fs::write(&preferences, was.replace(r#""exit_type":"Crashed""#, r#""exit_type":"Normal""#))?;
        }
        let tarball = browser.folder.join("user-data.tar.gz");
        let mut tar = Command::new("tar");
        tar.arg("-czf").arg(&tarball).arg("-C").arg(&profile);
        for exclude in PACK_EXCLUDES {
            tar.arg(format!("--exclude=./{exclude}"));
        }
        let parts = ["./Local State", "./Default", "./cookies.json"];
        tar.args(parts.iter().filter(|part| profile.join(part).exists()));
        let packed = tar.output().await?;
        // A Chrome that writes a file as it's read is still packed (tar says 1).
        if !matches!(packed.status.code(), Some(0 | 1)) {
            bail!("Couldn't pack {session}'s user data dir: {}", String::from_utf8_lossy(&packed.stderr).trim());
        }
        let size = std::fs::metadata(&tarball)?.len();
        Ok(json!({"user_data": tarball, "size": size, "closed": closed}))
    }

    /// Runs `script` in Node, its arguments `process.argv.slice(1)` as `node -e` has them, with `env`, for at most
    /// `seconds`: its exit, stdout and stderr, as the servers' service gives them.
    async fn node(&self, script: &Value, arguments: &[String], env: &[(&str, PathBuf)], seconds: u64) -> Result<Value> {
        let (node, _) = self.setup().await?;
        let source = format!("process.argv.splice(1, 1);\n{}", script.as_str().context("no script was given")?);
        let file = client::home()?.join("chrome").join(format!("script-{}.js", hex(&<sha2::Sha256 as sha2::Digest>::digest(source.as_bytes()))));
        if !file.exists() {
            std::fs::write(&file, &source)?;
        }
        let mut command = Command::new(node);
        command.arg(&file).args(arguments).kill_on_drop(true);
        for (name, value) in env {
            command.env(name, value);
        }
        let ran = tokio::time::timeout(Duration::from_secs(seconds), command.output()).await.context("the script ran out of time")??;
        let said = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
        Ok(json!({"exit": ran.status.code(), "stdout": said(&ran.stdout), "stderr": said(&ran.stderr)}))
    }

    /// Node and Playwright's MCP server's program, fetched the first time.
    async fn setup(&self) -> Result<(PathBuf, PathBuf)> {
        let mut node = self.node.lock().await;
        if let Some(there) = node.as_ref() {
            return Ok(there.clone());
        }
        let there = setup().await.context("Couldn't get Node and Playwright's MCP server")?;
        *node = Some(there.clone());
        Ok(there)
    }
}

impl Browser {
    async fn stop(&self) {
        self.mcp.stop().await;
        let _ = self.chrome.lock().await.kill().await;
    }
}

/// Node, the latest 22 nodejs.org publishes, checked by its SHA-256, with Playwright's MCP server installed beside it.
async fn setup() -> Result<(PathBuf, PathBuf)> {
    let folder = client::home()?.join("chrome/node");
    std::fs::create_dir_all(&folder)?;
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    let (os, extension, program, npm) = match std::env::consts::OS {
        "macos" => ("darwin", ".tar.gz", "bin/node", "lib/node_modules/npm/bin/npm-cli.js"),
        "windows" => ("win", ".zip", "node.exe", "node_modules/npm/bin/npm-cli.js"),
        _ => ("linux", ".tar.gz", "bin/node", "lib/node_modules/npm/bin/npm-cli.js"),
    };
    // What's here already is used as it is: nodejs.org is asked only for what isn't.
    let here = std::fs::read_dir(&folder)?.flatten().map(|e| e.path()).find(|p| p.join(program).exists());
    let unpacked = match here {
        Some(unpacked) => unpacked,
        None => {
            let base = "https://nodejs.org/dist/latest-v22.x/";
            let web = client::web()?;
            let sums = web.get(format!("{base}SHASUMS256.txt")).send().await?.error_for_status()?.text().await?;
            let suffix = format!("-{os}-{arch}{extension}");
            let (sha, file) = sums
                .lines()
                .filter_map(|line| line.split_once("  "))
                .find(|(_, file)| file.starts_with("node-v") && file.ends_with(&suffix))
                .context("nodejs.org lists no Node for this computer")?;
            let body = web.get(format!("{base}{file}")).send().await?.error_for_status()?.bytes().await?;
            if hex(&<sha2::Sha256 as sha2::Digest>::digest(&body)) != sha {
                bail!("{file} isn't the file nodejs.org published");
            }
            let tarball = folder.join(file);
            std::fs::write(&tarball, &body)?;
            // A Windows tar (bsdtar) opens its .zip as the others' .tar.gz.
            let unpacked = Command::new("tar").arg("-xf").arg(&tarball).arg("-C").arg(&folder).output().await?;
            let _ = std::fs::remove_file(&tarball);
            if !unpacked.status.success() {
                bail!("couldn't unpack {file}: {}", String::from_utf8_lossy(&unpacked.stderr).trim());
            }
            folder.join(file.trim_end_matches(extension))
        }
    };
    let node = unpacked.join(program);
    let cli = unpacked.join("mcp/node_modules/@playwright/mcp/cli.js");
    if !cli.exists() {
        let bin = if cfg!(windows) { unpacked.clone() } else { unpacked.join("bin") };
        let path = std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())))?;
        let installed = Command::new(&node)
            .arg(unpacked.join(npm))
            .args(["install", "--prefix"])
            .arg(unpacked.join("mcp"))
            .args(["--ignore-scripts", "--no-audit", "--no-fund", MCP])
            .env("PATH", path)
            .output()
            .await?;
        if !installed.status.success() {
            bail!("Couldn't install Playwright's MCP server: {}", String::from_utf8_lossy(&installed.stderr).trim());
        }
    }
    Ok((node, cli))
}

/// The computer's own Google Chrome, where Google's installer puts it.
fn chrome() -> Option<PathBuf> {
    let candidates: Vec<PathBuf> = match std::env::consts::OS {
        "macos" => {
            let app = "Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
            let mine = std::env::var_os("HOME").map(|home| Path::new(&home).join(app));
            [Some(Path::new("/").join(app)), mine].into_iter().flatten().collect()
        }
        "windows" => ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
            .iter()
            .filter_map(std::env::var_os)
            .map(|root| Path::new(&root).join("Google/Chrome/Application/chrome.exe"))
            .collect(),
        _ => vec![PathBuf::from("/opt/google/chrome/chrome")],
    };
    candidates.into_iter().find(|path| path.exists())
}

/// The user agent a person's Chrome of this version says on this kind of computer, which a hidden Chrome is to say
/// too (it says HeadlessChrome): reduced to its major version, and a Mac's says Intel and 10_15_7 whatever it is.
async fn agent(chrome: &Path) -> String {
    let major = version(chrome).await.unwrap_or_else(|| "140".into());
    let system = match std::env::consts::OS {
        "macos" => "Macintosh; Intel Mac OS X 10_15_7",
        "windows" => "Windows NT 10.0; Win64; x64",
        _ => "X11; Linux x86_64",
    };
    format!("Mozilla/5.0 ({system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36")
}

/// Chrome's major version: a Windows Chrome says none to `--version`, and keeps each version's files in a folder
/// named for it beside its program.
async fn version(chrome: &Path) -> Option<String> {
    let said = if cfg!(windows) {
        std::fs::read_dir(chrome.parent()?).ok()?.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).find(|n| n.contains('.'))?
    } else {
        String::from_utf8_lossy(&Command::new(chrome).arg("--version").output().await.ok()?.stdout).into_owned()
    };
    let digits = said.split(|c: char| !c.is_ascii_digit() && c != '.').find(|part| part.matches('.').count() == 3)?;
    digits.split('.').next().map(str::to_owned)
}

/// The port Chrome's DevTools listens on, which it writes to its profile's `DevToolsActivePort` once it does.
async fn devtools(profile: &Path, chrome: &mut Child, log: &Path) -> Result<u16> {
    let file = profile.join("DevToolsActivePort");
    for _ in 0..300 {
        if let Ok(said) = std::fs::read_to_string(&file)
            && let Some(port) = said.lines().next().and_then(|line| line.trim().parse().ok())
        {
            return Ok(port);
        }
        if let Ok(Some(status)) = chrome.try_wait() {
            let said = std::fs::read_to_string(log).unwrap_or_default();
            let last: Vec<&str> = said.lines().filter(|line| !line.trim().is_empty()).collect();
            bail!("Chrome ended at once ({status}): {}", last[last.len().saturating_sub(3)..].join("\n"));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    bail!("Chrome's DevTools didn't start in 30 seconds")
}

/// Lets the person's own apps' extensions reach them in a browser they use (1Password's reaching the 1Password app,
/// for a passkey): Chrome started with its own `--user-data-dir` looks for a user's native messaging hosts in that
/// folder's `NativeMessagingHosts` on a Mac and on Linux, rather than where the apps installed them
/// (developer.chrome.com/docs/extensions/develop/concepts/native-messaging#native-messaging-host-location). Windows
/// finds them in the registry, wherever the folder is. A hidden browser an agent uses has none, so no app of the
/// person's answers it.
fn messaging_hosts(profile: &Path) -> Result<()> {
    let installed = match std::env::consts::OS {
        "macos" => "Library/Application Support/Google/Chrome/NativeMessagingHosts",
        "linux" => ".config/google-chrome/NativeMessagingHosts",
        _ => return Ok(()),
    };
    let Some(home) = std::env::var_os("HOME") else { return Ok(()) };
    let Ok(hosts) = std::fs::read_dir(Path::new(&home).join(installed)) else { return Ok(()) };
    let here = profile.join("NativeMessagingHosts");
    std::fs::create_dir_all(&here)?;
    for host in hosts.flatten() {
        std::fs::copy(host.path(), here.join(host.file_name()))?;
    }
    Ok(())
}

/// Has Chrome save what it downloads in the browser's own folder, where `gather` and `remove_download` find it.
fn downloads_to(profile: &Path, downloads: &Path) -> Result<()> {
    let file = profile.join("Default/Preferences");
    std::fs::create_dir_all(profile.join("Default"))?;
    let mut preferences: Value = std::fs::read(&file).ok().and_then(|was| serde_json::from_slice(&was).ok()).unwrap_or_else(|| json!({}));
    preferences["download"] = json!({"default_directory": downloads, "prompt_for_download": false});
    std::fs::write(&file, preferences.to_string())?;
    Ok(())
}

fn folder(session: &str) -> Result<PathBuf> {
    Ok(client::home()?.join("chrome/browsers").join(plain(session)?))
}

fn session(arguments: &Value) -> Result<&str> {
    let session = arguments["session"].as_str().unwrap_or_default();
    plain(session)
}

/// A name that's a file's in its folder, never a path out of it.
fn plain(name: &str) -> Result<&str> {
    if name.is_empty() || name.contains(['/', '\\']) || name == "." || name == ".." {
        bail!("{name:?} isn't a name");
    }
    Ok(name)
}

fn text<'a>(arguments: &'a Value, name: &str) -> Result<&'a str> {
    arguments[name].as_str().with_context(|| format!("no {name} was given"))
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_owned)).collect()
}

fn millis(time: SystemTime) -> u128 {
    time.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
