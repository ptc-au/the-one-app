//! A program the system keeps running for its person, in their session, with no administrator, as a program someone
//! installs for themselves keeps running (Syncthing's way): a systemd user unit. It's started again when it ends
//! non-zero, 10 s apart, and left failed after 10 starts in 10 minutes, a crash loop. A Linux machine's server is one
//! (`one serve on`), named for what it is and the server it's for, so a machine can serve more than one network. A
//! network's servers run on Linux only.

use std::path::PathBuf;
use std::time::Duration;

use anyhow::Result;

/// What the system keeps running.
pub struct Program {
    /// What it is, which names it: `server`, `computer-use`.
    pub name: String,
    /// The key of the server it's for, whose first 12 characters name it too.
    pub key: String,
    pub description: String,
    /// The program and its arguments.
    pub command: Vec<String>,
    pub env: Vec<(String, String)>,
    /// Its own folder.
    pub folder: PathBuf,
    /// Whether it runs on its person's screen: it starts and stops with their graphical session, given the display
    /// this process has where it has one.
    pub desktop: bool,
    /// How long it has to say it's running, where it says so (systemd's `Type=notify`).
    pub start_within: Option<Duration>,
    /// How long it's given to stop before it's killed.
    pub stop_within: Duration,
    /// How long it may go without telling systemd it's well (`WatchdogSec`) before it's restarted, where it says
    /// so: any of its processes may tell (`NotifyAccess=all`), as its server's runtime does (`watchdog.rs`).
    pub watchdog: Option<Duration>,
}

/// The name systemd knows `name` for the server `key` by, its unit's.
pub fn name(name: &str, key: &str) -> String {
    format!("one-{name}-{key}.service", key = &key[..key.len().min(12)])
}

/// Whether the system keeps what it's given running (`install`, `start`): everywhere but a Linux machine that no
/// systemd booted, as a container's, whose own init (the network's Cloudflare server's Cloudflare Container, `core/edge/server`) runs `one serve run` itself
/// and starts it again, so there's nothing to register and nothing to start.
pub fn supervised() -> bool {
    // systemd's own test of whether it booted this machine (`sd_booted`).
    #[cfg(target_os = "linux")]
    return std::path::Path::new("/run/systemd/system").is_dir();
    #[cfg(not(target_os = "linux"))]
    true
}

/// Whether `program` is there to start: a person may have put another `one serve on` made there by hand.
pub fn installed(name: &str, key: &str) -> Result<bool> {
    imp::installed(&self::name(name, key))
}

/// Writes how the system runs `program`, which takes effect from its next start, where it isn't that already. Says
/// whether it changed.
pub fn install(program: &Program) -> Result<bool> {
    imp::install(program, &name(&program.name, &program.key))
}

/// Has the system start it, unless it's running.
pub fn start(program: &Program) -> Result<()> {
    imp::start(program, &name(&program.name, &program.key), false)
}

/// Has the system start it again, as it's written now.
pub fn restart(program: &Program) -> Result<()> {
    imp::start(program, &name(&program.name, &program.key), true)
}

pub fn stop(name: &str, key: &str) -> Result<()> {
    imp::stop(&self::name(name, key))
}

/// Has the system forget it, stopped.
pub fn remove(name: &str, key: &str) -> Result<()> {
    imp::remove(&self::name(name, key))
}

#[cfg(target_os = "linux")]
mod imp {
    use std::env;
    use std::fs;
    use std::path::Path;

    use anyhow::{Context, ensure};

    use super::*;

    /// Writes `text` to `file` where it isn't that already; says whether it wasn't.
    fn written(file: &Path, text: &[u8]) -> Result<bool> {
        if fs::read(file).is_ok_and(|was| was == text) {
            return Ok(false);
        }
        fs::create_dir_all(file.parent().context("a folder")?)?;
        fs::write(file, text)?;
        Ok(true)
    }

    fn ran(program: &str, args: &[&str], what: &str) -> Result<()> {
        let done = std::process::Command::new(program).args(args).output()?;
        ensure!(done.status.success(), "{what} didn't: {}", String::from_utf8_lossy(&done.stderr).trim());
        Ok(())
    }

    /// The display a program on its person's screen is given, where this process has one.
    const DISPLAY: [&str; 3] = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"];

    /// The file systemd reads the unit from, where it knows the unit: wherever it is, as a person may have put it in
    /// their own folder of units by hand, and a server's before 20 Nov is in its folder.
    fn loaded(name: &str) -> Result<Option<PathBuf>> {
        let done = std::process::Command::new("systemctl").args(["--user", "show", "-p", "FragmentPath", "--value", name]).output()?;
        let path = String::from_utf8_lossy(&done.stdout).trim().to_owned();
        Ok((!path.is_empty()).then(|| PathBuf::from(path)))
    }

    pub fn installed(name: &str) -> Result<bool> {
        Ok(!super::supervised() || loaded(name)?.is_some())
    }

    pub fn install(program: &Program, name: &str) -> Result<bool> {
        if !super::supervised() {
            return Ok(false);
        }
        let loaded = loaded(name)?;
        let unit = match &loaded {
            Some(unit) => unit.clone(),
            None => dirs::config_dir().context("a config folder")?.join("systemd/user").join(name),
        };
        let display = DISPLAY.iter().filter_map(|name| Some((name.to_string(), env::var(name).ok()?)));
        let env = program.env.iter().cloned().chain(display.filter(|_| program.desktop));
        let env: String =
            env.map(|(name, value)| format!("Environment={}\n", quoted(&format!("{name}={value}")))).collect();
        let (wanted, session) = match program.desktop {
            true => ("graphical-session.target", "PartOf=graphical-session.target\nAfter=graphical-session.target\n"),
            false => ("default.target", ""),
        };
        let ready = match program.start_within {
            Some(within) => format!("Type=notify\nTimeoutStartSec={}\n", within.as_secs()),
            None => String::new(),
        };
        let watchdog = match program.watchdog {
            Some(within) => format!("WatchdogSec={}\nNotifyAccess=all\n", within.as_secs()),
            None => String::new(),
        };
        // It's started again for as long as it's wanted: a machine that's back from a power cut starts it before its
        // network is up, and a unit that gave up then stays down. systemd's user manager has no `network-online.target`
        // to order it after, so what it needs of the network it waits for itself.
        let text = format!(
            "[Unit]\nDescription={}\nStartLimitIntervalSec=0\n{session}\n\
             [Service]\n{ready}{watchdog}ExecStart={}\n{env}Restart=always\nRestartSec=10\n\
             KillMode=mixed\nTimeoutStopSec={}\n\n[Install]\nWantedBy={wanted}\n",
            program.description,
            program.command.iter().map(|word| quoted(word).replace('$', "$$")).collect::<Vec<_>>().join(" "),
            program.stop_within.as_secs(),
        );
        let changed = written(&unit, text.as_bytes())?;
        if loaded.is_none() {
            systemctl(&["enable", &unit.display().to_string()])?;
        }
        systemctl(&["daemon-reload"])?;
        Ok(changed || loaded.is_none())
    }

    /// One on its person's screen starts with their graphical session, unless this process has a display to give it.
    pub fn start(program: &Program, name: &str, again: bool) -> Result<()> {
        if !super::supervised() {
            return Ok(());
        }
        let session = || std::process::Command::new("systemctl").args(["--user", "is-active", "graphical-session.target"]).output();
        if program.desktop && !DISPLAY.iter().any(|name| env::var_os(name).is_some()) && !session()?.status.success() {
            return Ok(());
        }
        // It fails where the unit isn't failed or isn't made yet, and starting it next says what's wrong.
        systemctl(&["reset-failed", name]).ok();
        systemctl(&[if again { "restart" } else { "start" }, name])
    }

    pub fn stop(name: &str) -> Result<()> {
        if !super::supervised() {
            return Ok(());
        }
        systemctl(&["stop", name])
    }

    /// One in its person's own folder of units goes, and one in a folder of its own goes with it.
    pub fn remove(name: &str) -> Result<()> {
        if !super::supervised() {
            return Ok(());
        }
        let loaded = loaded(name)?;
        systemctl(&["disable", "--now", name])?;
        if let Some(unit) = loaded.filter(|unit| unit.exists()) {
            fs::remove_file(unit)?;
        }
        systemctl(&["daemon-reload"])
    }

    /// A word of a unit's, quoted, as systemd reads one, with `%` its own (and a command's `$`, `$$`).
    fn quoted(word: &str) -> String {
        format!("\"{}\"", word.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%"))
    }

    fn systemctl(args: &[&str]) -> Result<()> {
        ran("systemctl", &[&["--user"][..], args].concat(), "systemd")
    }
}

/// The Info.plist of the app bundle the program `program` is in, through any link to it, as `~/.local/bin/one` is to
/// the One App's.
#[cfg(target_os = "macos")]
pub fn bundle_info(program: &std::path::Path) -> Option<plist::Dictionary> {
    let program = program.canonicalize().ok()?;
    let contents = program.parent().filter(|folder| folder.ends_with("Contents/MacOS"))?.parent()?;
    plist::Value::from_file(contents.join("Info.plist")).ok()?.into_dictionary()
}

/// A network's servers run on Linux only.
#[cfg(not(target_os = "linux"))]
#[rustfmt::skip]
mod imp {
    use super::*;

    const NONE: &str = "A network's servers run on Linux: this device runs the One App, which its servers reach.";
    pub fn installed(_: &str) -> Result<bool> { Ok(false) }
    pub fn install(_: &Program, _: &str) -> Result<bool> { anyhow::bail!(NONE) }
    pub fn start(_: &Program, _: &str, _: bool) -> Result<()> { anyhow::bail!(NONE) }
    pub fn stop(_: &str) -> Result<()> { anyhow::bail!(NONE) }
    pub fn remove(_: &str) -> Result<()> { anyhow::bail!(NONE) }
}
