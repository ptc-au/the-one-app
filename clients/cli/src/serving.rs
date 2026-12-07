//! Headless Linux device daemon (`one serve run`) and client self-updates (`one update`, `keep_taking`).

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
#[cfg(windows)]
use std::time::{SystemTime, UNIX_EPOCH};
use std::{env, fs};

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Map, Value, json};
use tokio::process::Command;
use tokio::time::timeout;

use client::builds::{fetch, signed};
use client::{Client, target};

/// Which program name this binary updates as (`one` for the desktop app, `one-cli` for the CLI).
pub const PROGRAM: &str = if cfg!(feature = "window") { "one" } else { "one-cli" };

/// Current time in milliseconds since Unix epoch.
#[cfg(windows)]
fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

mod builds;
mod daemon;
mod update;

pub use builds::*;
pub use daemon::*;
pub use update::*;

/// Linux systemd notification and clock synchronization helpers for `one serve run`.
#[cfg(target_os = "linux")]
mod system {
    use super::*;

    /// Waits for the system clock to be synchronized under systemd before starting the device daemon.
    pub async fn synchronised() {
        let waiting = || unsafe { libc::adjtimex(&mut std::mem::zeroed()) } == libc::TIME_ERROR;
        if !client::system::supervised() || !waiting() {
            return;
        }
        eprintln!("Waiting for the system clock to be synchronised (`timedatectl`) before starting.");
        notify("STATUS=Waiting for the system clock to be synchronised").ok();
        while waiting() {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        notify("STATUS=").ok();
    }

    /// Signals `READY=1` to systemd (`Type=notify`).
    pub fn ready() -> Result<()> {
        notify("READY=1")
    }

    fn notify(message: &str) -> Result<()> {
        use std::os::linux::net::SocketAddrExt;
        use std::os::unix::net::{SocketAddr, UnixDatagram};
        let Some(socket) = env::var_os("NOTIFY_SOCKET") else { return Ok(()) };
        let bytes = socket.as_encoded_bytes();
        let address = match bytes.strip_prefix(b"@") {
            Some(abstract_name) => SocketAddr::from_abstract_name(abstract_name)?,
            None => SocketAddr::from_pathname(socket)?,
        };
        UnixDatagram::unbound()?.send_to_addr(message.as_bytes(), &address)?;
        Ok(())
    }
}
