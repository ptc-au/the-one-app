//! A computer's own screen, in the desktop app: Cua Driver (github.com/trycua/cua, MIT), the version pinned here,
//! downloaded from its release and checked, run by the app over MCP's stdio transport (`client::stdio`) in its person's
//! session. Computer Use's servers ask it each of Cua Driver's tools as `computer-use_cua`, and stream the screen with
//! `computer-use_stream`.
//!
//! Cua Driver counts a session's later x and y by its last screenshot, so each kind of call has a session of its own,
//! as the servers' service had a connection: `shots` takes the display's pictures, `display` acts on the whole display
//! in its own pixels, and `window` reads and acts on one window, counting from that window's own screenshot.
//!
//! macOS asks for Screen Recording and Accessibility in the name of the program responsible for whoever uses them,
//! which for a program the app starts is the app. So on a Mac each of Computer Use's programs is started through its
//! own helper app, Computer Use for the One App (`server/bin/helper`, published as `server/checksums.json` names it),
//! which holds itself responsible: the Mac's person allows Computer Use, not the One App, which every app it runs
//! would then have the use of.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use client::DeviceTools;
use client::stdio::Server;
use futures_util::future::BoxFuture;
use serde_json::{Map, Value, json};
use tokio::process::Command;
use tokio::sync::Mutex;

/// Cua Driver's release, and its build for this kind of machine with its SHA-256, from the release's SHA256SUMS.
const CUA: &str = "0.53.0";
const BUILDS: &[(&str, &str, &str)] = &[
    ("macos", "darwin-universal-binary.tar.gz", "2dae2548618c2223461bcd17d211c6e8c0409fef27923b7917755739f0e66a12"),
    ("linux-x86_64", "linux-x86_64-binary.tar.gz", "fdee86c42b3f1f43916887f05e38cc6b79883668cde55c29ca862abb09db1908"),
    ("linux-aarch64", "linux-arm64-binary.tar.gz", "4dcb9e1cfb3cebc995b99d85ee218978682520eae7dfa552555016e2ea9afbc4"),
    ("windows-x86_64", "windows-x86_64-binary.zip", "5a0cb66baaeb0dbd5ac9efb135d3a3fecbf6383796d556f25122b37cbc58e713"),
    ("windows-aarch64", "windows-arm64-binary.zip", "93cef9716856da3c416fe4097716e8d009e2064b16dacb7b62118944d9f60ea1"),
];
/// How long a session of Cua Driver's may go unused before it's stopped.
const IDLE: Duration = Duration::from_secs(5 * 60);

/// This computer's screen.
#[derive(Default)]
pub struct Desktop {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
}

struct Session {
    cua: Server,
    /// What each of Cua Driver's tools takes on this kind of computer, which differs between them.
    takes: HashMap<String, Vec<String>>,
    used: std::sync::Mutex<Instant>,
}

impl DeviceTools for Desktop {
    fn app(&self) -> &'static str {
        "computer-use"
    }

    /// Computer Use's server makes each action Cua Driver's tools, a stream or a settings page out of a call of its own, which the device can't check against it, so a call of Computer Use's is what's asked for.
    fn allows(&self, _tool: &str, _arguments: &serde_json::Value, call: &client::signed::Call) -> bool {
        client::signed::of(&["computer-use"], call)
    }

    fn call<'a>(&'a self, tool: &'a str, arguments: Value) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            let answer = match tool {
                "about" => Ok(json!({"name": client::name(), "os": std::env::consts::OS, "desktop": true})),
                // Cua Driver's own result, whole, which says what it couldn't do itself (`isError`).
                "cua" => self.cua(&arguments).await,
                "stream" => stream(&arguments).await.map(|answer| json!({"answer": answer})),
                "secure_input" => Ok(json!(secure_input())),
                "settings" => settings(arguments["link"].as_str().unwrap_or_default()).await.map(|()| json!({})),
                _ => bail!("Computer Use has no tool {tool} on a computer"),
            };
            let answer = answer.unwrap_or_else(|why| json!({"error": format!("{why:#}")}));
            Ok(json!({"content": [{"type": "text", "text": answer.to_string()}], "structuredContent": answer}))
        })
    }
}

impl Desktop {
    /// Calls Cua Driver's `tool` with what of `arguments` it takes, in the `session` named, started if it isn't.
    async fn cua(&self, arguments: &Value) -> Result<Value> {
        let name = arguments["session"].as_str().context("say which session: shots, display or window")?;
        if !["shots", "display", "window"].contains(&name) {
            bail!("there's no session {name}: shots, display or window");
        }
        let tool = arguments["tool"].as_str().context("say which tool")?;
        let session = self.session(name, arguments["restart"] == true).await?;
        *session.used.lock().expect("no panics") = Instant::now();
        let given: Map<String, Value> = arguments["arguments"].as_object().cloned().unwrap_or_default();
        let takes = session.takes.get(tool).with_context(|| format!("Cua Driver has no tool {tool}"))?;
        let given: Map<String, Value> = given.into_iter().filter(|(name, _)| takes.contains(name)).collect();
        session.cua.call(tool, Value::Object(given)).await
    }

    async fn session(&self, name: &str, restart: bool) -> Result<Arc<Session>> {
        let mut sessions = self.sessions.lock().await;
        if let Some(session) = sessions.get(name)
            && !restart
            && session.cua.running().await
        {
            return Ok(session.clone());
        }
        if let Some(session) = sessions.remove(name) {
            session.cua.stop().await;
        }
        let folder = client::home()?.join("computer-use");
        let driver = driver(&folder).await?;
        let mut command = started(&driver).await?;
        command.arg("mcp");
        // On a Mac it runs itself, so macOS holds Computer Use's helper responsible, not Cua Driver's own app.
        if cfg!(target_os = "macos") {
            command.args(["--direct", "--embedded", "--host-bundle-id", "app.theone.computer-use"]);
        }
        // Its own state, apart from any other Cua Driver on the computer, and neither telemetry nor update checks.
        command.env("CUA_DRIVER_RS_HOME", folder.join("cua-driver-home"));
        command.env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "0").env("CUA_DRIVER_RS_UPDATE_CHECK", "0");
        let cua = Server::start(command, &folder.join(format!("cua-{name}.log"))).await.context("Cua Driver didn't start")?;
        let tools = cua.request("tools/list", json!({})).await?;
        let takes = tools["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|tool| {
                let takes = tool["inputSchema"]["properties"].as_object().map(|p| p.keys().cloned().collect()).unwrap_or_default();
                Some((tool["name"].as_str()?.to_owned(), takes))
            })
            .collect();
        let session = Arc::new(Session { cua, takes, used: Instant::now().into() });
        sessions.insert(name.to_owned(), session.clone());
        // It stops once unused for `IDLE`, whether or not anything's asked after: it was stopped only as the next call
        // came, so one an agent left ran for hours (4 Dec). The next call starts it again (`running`).
        let unused = Arc::downgrade(&session);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(IDLE).await;
                let Some(session) = unused.upgrade() else { return };
                if session.used.lock().expect("no panics").elapsed() >= IDLE {
                    return session.cua.stop().await;
                }
            }
        });
        Ok(session)
    }
}

/// Cua Driver's program for this kind of machine, from its release, checked against its SHA-256, in a folder named for
/// its version; the folder before goes.
async fn driver(folder: &std::path::Path) -> Result<PathBuf> {
    let kind = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", _) => "macos".to_owned(),
        (os, "aarch64") => format!("{os}-aarch64"),
        (os, _) => format!("{os}-x86_64"),
    };
    let (_, file, sha) = BUILDS.iter().find(|(k, _, _)| *k == kind).with_context(|| format!("Cua Driver {CUA} has no build for {kind}"))?;
    let within = folder.join(format!("cua-driver-{CUA}"));
    let name = if cfg!(windows) { "cua-driver.exe" } else { "cua-driver" };
    let program = within.join(name);
    if !program.exists() {
        std::fs::create_dir_all(folder)?;
        let url = format!("https://github.com/trycua/cua/releases/download/cua-driver-rs-v{CUA}/cua-driver-rs-{CUA}-{file}");
        let archive = client::web()?.get(&url).send().await?.error_for_status()?.bytes().await?;
        let got: String = <sha2::Sha256 as sha2::Digest>::digest(&archive).iter().map(|b| format!("{b:02x}")).collect();
        if got != *sha {
            bail!("Cua Driver from {url} isn't the build it should be: its SHA-256 isn't {sha}");
        }
        // Unpacked beside it and moved in whole, so a folder that's there has all of it. A Windows tar (bsdtar)
        // opens a .zip as the others' .tar.gz.
        let writing = folder.join(format!("cua-driver-{CUA}.writing"));
        let _ = std::fs::remove_dir_all(&writing);
        std::fs::create_dir_all(&writing)?;
        let packed = writing.join(file);
        std::fs::write(&packed, &archive)?;
        let unpacked = Command::new("tar").arg("-xf").arg(&packed).arg("-C").arg(&writing).arg(name).output().await?;
        if !unpacked.status.success() {
            bail!("couldn't unpack Cua Driver: {}", String::from_utf8_lossy(&unpacked.stderr).trim());
        }
        std::fs::remove_file(&packed)?;
        std::fs::rename(&writing, &within)?;
    }
    for other in std::fs::read_dir(folder)?.flatten() {
        let other_name = other.file_name().to_string_lossy().into_owned();
        if other_name.starts_with("cua-driver-") && other.path() != within && other.path().is_dir() && !other_name.ends_with("home") {
            let _ = std::fs::remove_dir_all(other.path());
        }
    }
    Ok(program)
}

/// A command that starts `program`: on a Mac, through Computer Use's helper app, as it's published, fetched and checked
/// by its SHA-256 into a folder named for it; the one before goes.
async fn started(program: &std::path::Path) -> Result<Command> {
    if !cfg!(target_os = "macos") {
        return Ok(Command::new(program));
    }
    let published: Value = serde_json::from_str(include_str!("../../../server/checksums.json"))?;
    let build = &published["server/bin/helper/macos-aarch64"];
    let (Some(url), Some(sha)) = (build["url"].as_str(), build["sha256"].as_str()) else { bail!("Computer Use's helper isn't published") };
    let folder = client::home()?.join("computer-use");
    let within = folder.join(format!("helper-{sha}"));
    if !within.exists() {
        std::fs::create_dir_all(&folder)?;
        let body = client::web()?.get(url).send().await?.error_for_status()?.bytes().await?;
        let got: String = <sha2::Sha256 as sha2::Digest>::digest(&body).iter().map(|b| format!("{b:02x}")).collect();
        if got != sha {
            bail!("{url} isn't Computer Use's helper: its SHA-256 isn't {sha}");
        }
        let writing = within.with_extension("writing");
        let _ = std::fs::remove_dir_all(&writing);
        std::fs::create_dir_all(&writing)?;
        std::fs::write(writing.join("helper.tar.gz"), &body)?;
        let unpacked = Command::new("tar").arg("-xzf").arg("helper.tar.gz").current_dir(&writing).output().await?;
        if !unpacked.status.success() {
            bail!("couldn't unpack Computer Use's helper: {}", String::from_utf8_lossy(&unpacked.stderr).trim());
        }
        std::fs::remove_file(writing.join("helper.tar.gz"))?;
        std::fs::rename(&writing, &within)?;
    }
    for other in std::fs::read_dir(&folder)?.flatten() {
        if other.file_name().to_string_lossy().starts_with("helper-") && other.path() != within {
            let _ = std::fs::remove_dir_all(other.path());
        }
    }
    let mut command = Command::new(within.join("Computer Use for the One App.app/Contents/MacOS/helper"));
    command.arg(program);
    Ok(command)
}

/// Streams the screen as WebRTC video to the app whose SDP offer `request` has, with the ICE servers to use and
/// WebRTC's sender for each kind of machine: this computer's, which answers it and carries on by itself until the app
/// goes. Gives the SDP answer.
async fn stream(request: &Value) -> Result<String> {
    let folder = client::home()?.join("computer-use");
    std::fs::create_dir_all(&folder)?;
    let target = client::target();
    let sender = &request["sender"][&target];
    let (url, sha) = (sender["url"].as_str(), sender["sha256"].as_str());
    let (Some(url), Some(sha)) = (url, sha) else { bail!("WebRTC has no sender for {target}") };
    let program = folder.join(format!("stream-{sha}{}", std::env::consts::EXE_SUFFIX));
    if !program.exists() {
        let body = client::web()?.get(url).send().await?.error_for_status()?.bytes().await?;
        let got: String = <sha2::Sha256 as sha2::Digest>::digest(&body).iter().map(|b| format!("{b:02x}")).collect();
        if got != sha {
            bail!("{url} isn't the file expected");
        }
        let part = program.with_extension("part");
        std::fs::write(&part, &body)?;
        #[cfg(unix)]
        std::fs::set_permissions(&part, std::os::unix::fs::PermissionsExt::from_mode(0o755))?;
        std::fs::rename(&part, &program)?;
    }
    let source = match std::env::consts::OS {
        "macos" => "screencapturekit",
        "windows" => "graphicscapture",
        _ => "x11",
    };
    let mut config = json!({"log": folder.join("stream.log"), "source": {"kind": source}});
    config["offer"] = request["offer"].clone();
    config["iceServers"] = request["iceServers"].clone();
    let file = folder.join(format!("stream-{}.json", std::process::id()));
    std::fs::write(&file, config.to_string())?;
    let ran = tokio::time::timeout(Duration::from_secs(30), started(&program).await?.arg(&file).output()).await;
    let _ = std::fs::remove_file(&file);
    let ran = ran.context("the sender didn't answer in 30 s")??;
    let answer = String::from_utf8_lossy(&ran.stdout).into_owned();
    if !answer.starts_with("v=0") {
        bail!("Couldn't stream its screen: {}{}", answer.trim(), String::from_utf8_lossy(&ran.stderr).trim());
    }
    Ok(answer)
}

/// Whether a password field has the keyboard on a Mac (macOS's secure input), where its person types themselves.
fn secure_input() -> bool {
    #[cfg(target_os = "macos")]
    {
        #[link(name = "Carbon", kind = "framework")]
        unsafe extern "C" {
            fn IsSecureEventInputEnabled() -> u8;
        }
        // SAFETY: it takes nothing and only reads the system's state.
        unsafe { IsSecureEventInputEnabled() != 0 }
    }
    #[cfg(not(target_os = "macos"))]
    false
}

/// Opens System Settings where a permission is turned on, on a Mac, for its person.
async fn settings(link: &str) -> Result<()> {
    if !cfg!(target_os = "macos") || !link.starts_with("x-apple.systempreferences:") {
        bail!("only a Mac's System Settings opens here");
    }
    let opened = Command::new("open").arg(link).status().await?;
    if !opened.success() {
        bail!("System Settings didn't open");
    }
    Ok(())
}
