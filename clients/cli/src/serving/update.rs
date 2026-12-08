//! Client self-updates: `one update` and background `keep_taking` for long-running CLI/daemon processes.

use super::*;

/// Updates this client binary to the network's latest build (`one update`).
pub async fn update(client: &Client) -> Result<String> {
    Ok(match take_own(client).await? {
        Some(build) => format!("This device is on the build {build} now."),
        None => format!("This device is on the latest build already: {}", client::build()),
    })
}

/// Polling interval for `keep_taking` when checking for newer builds.
const EVERY: Duration = Duration::from_secs(300);

/// Checks for and installs the network's latest build of this binary, guarded by `update.lock`.
pub async fn take_latest(client: &Client) -> Result<Option<String>> {
    if cfg!(debug_assertions) {
        return Ok(None);
    }
    let lock = fs::File::create(client::home()?.join("update.lock"))?;
    match lock.try_lock() {
        Ok(()) => {}
        Err(fs::TryLockError::WouldBlock) => return Ok(None),
        Err(fs::TryLockError::Error(error)) => return Err(error.into()),
    }
    if !fed(client)
        && let Some(latest) = client.latest().await?
    {
        let newest = latest.get(&name()).and_then(Value::as_str).unwrap_or_default();
        let there = build_of(&program()?).await?.unwrap_or_default();
        if count(newest) <= count(client::build()).max(count(&there)) {
            return Ok(None);
        }
    }
    take_own(client).await
}

/// Polls for newer builds every `EVERY` and returns the new build string once installed on disk.
pub async fn keep_taking(client: &Client) -> String {
    loop {
        let taken = match in_place().await {
            Some(build) => Ok(Some(build)),
            None => take_latest(client).await,
        };
        match taken {
            Ok(Some(build)) => {
                client.report(json!({"name": "one.client.update.taken", "attributes": {"one.build.next": build}}));
                return build;
            }
            Ok(None) => {}
            Err(error) => client.report(json!({"name": "one.client.update.failed", "error": format!("{error:#}")})),
        }
        tokio::time::sleep(EVERY).await;
    }
}

/// Returns the version of the binary currently on disk if it is newer than the running process.
async fn in_place() -> Option<String> {
    if cfg!(debug_assertions) {
        return None;
    }
    let there = build_of(&program().ok()?).await.ok()??;
    (count(&there) > count(client::build())).then_some(there)
}

/// Downloads, verifies, and swaps the latest build of this binary into place.
async fn take_own(client: &Client) -> Result<Option<String>> {
    let program = program()?;
    let one = if fed(client) {
        let Some(one) = feed(client, &program).await? else { return Ok(None) };
        one
    } else {
        let mut builds = download(client, &program).await?;
        builds.remove(PROGRAM).with_context(|| format!("The network has no build of {PROGRAM} for {} yet.", target()))?
    };
    let latest = one["build"].as_str().context("The network's latest build says no build")?.to_owned();
    let there = build_of(&program).await?.unwrap_or_default();
    if count(&latest) <= count(client::build()).max(count(&there)) {
        return Ok(None);
    }
    put(&fetched_program(client, &one, &program).await?, &program)?;
    Ok(Some(latest))
}

/// Path to the executable that updates replace (honors `ONE_PROGRAM`, macOS shim `OneAppProgram`, and strips Linux's ` (deleted)` suffix).
pub fn program() -> std::io::Result<PathBuf> {
    let explicit = env::var_os("ONE_PROGRAM").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    let explicit = explicit.or_else(|| client::shim_info().map(|(_, program)| program));
    explicit.map_or_else(env::current_exe, Ok).map(|program| {
        let named = program.to_string_lossy();
        named.strip_suffix(" (deleted)").map(PathBuf::from).unwrap_or(program)
    })
}

/// Re-execs this executable in place with `args` and `envs`.
pub fn replace(args: &[&str], envs: &[(&str, String)]) -> anyhow::Error {
    let program = match program() {
        Ok(program) => program,
        Err(error) => return error.into(),
    };
    let mut command = std::process::Command::new(program);
    command.args(args).envs(envs.iter().map(|(name, value)| (name, value)));
    #[cfg(unix)]
    return std::os::unix::process::CommandExt::exec(&mut command).into();
    #[cfg(not(unix))]
    match command.status() {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => error.into(),
    }
}

/// Build catalog key for this executable (`one/macos-aarch64`, `one-cli/linux-x86_64`).
pub fn name() -> String {
    format!("{PROGRAM}/{}", target())
}

/// Whether this executable updates from the network's `/download/latest.json` feed (desktop app builds).
fn fed(client: &Client) -> bool {
    cfg!(feature = "window") && client.address().is_some()
}

/// Returns the latest available version of this executable from the feed or edge.
pub async fn latest_program(client: &Client) -> Result<Option<String>> {
    if fed(client) {
        return Ok(feed(client, &program()?).await?.and_then(|one| one["build"].as_str().map(str::to_owned)));
    }
    if let Some(latest) = client.latest().await? {
        return Ok(latest.get(&name()).and_then(Value::as_str).map(str::to_owned));
    }
    let builds = download(client, &program()?).await?;
    Ok(builds.get(PROGRAM).and_then(|one| one["build"].as_str()).map(str::to_owned))
}
