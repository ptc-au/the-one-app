//! `one serve run`: headless Linux device daemon that stays connected to the edge over `/relay/link` to answer
//! device tools (`remote-shell`, `on-device`, `load`, `ai-usage`, `events`) and self-updates when newer builds ship.

use super::*;
use std::io::{self, Write};

pub async fn run(client: Arc<Client>) -> Result<()> {
    if !cfg!(target_os = "linux") {
        writeln!(io::stdout(), "The headless device daemon runs on Linux; on macOS and Windows the desktop app handles device tools.")?;
        return Ok(());
    }
    #[cfg(unix)]
    rlimit::increase_nofile_limit(u64::MAX).context("couldn't raise open file limit")?;
    #[cfg(target_os = "linux")]
    system::synchronised().await;
    let program = program()?;
    #[cfg(target_os = "linux")]
    system::ready()?;
    let rewrapping = client.clone();
    tokio::spawn(async move {
        if let Err(error) = encryption::rewrap(&rewrapping).await {
            eprintln!("encryption rewrap failed: {error:#}");
        }
    });
    let ran = tokio::select! {
        () = stopped() => Ok(()),
        _ = keep_taking(&client) => Err(again(&program)),
    };
    client.close().await;
    ran
}

/// Resolves on SIGTERM (sent by systemd when stopping the unit).
async fn stopped() {
    #[cfg(unix)]
    if let Ok(mut terminate) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        terminate.recv().await;
        return;
    }
    std::future::pending::<()>().await
}

/// Re-execs this binary in place (`one serve run`) after a self-update replaced the executable.
fn again(program: &Path) -> anyhow::Error {
    #[cfg(unix)]
    return std::os::unix::process::CommandExt::exec(std::process::Command::new(program).args(["serve", "run"])).into();
    #[cfg(not(unix))]
    anyhow::anyhow!("Cannot re-exec {} on this platform.", program.display())
}
