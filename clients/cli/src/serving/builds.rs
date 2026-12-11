//! Where the builds come from: downloaded, checked against the platform's signing key and put in place.

use super::*;
#[cfg(any(target_os = "macos", windows))]
use client::builds::download_to;

/// The build the network's feed named that this run downloaded and can't take, because it says it's another build or
/// doesn't start here (`fetched_program`): both are what that build is, so it isn't downloaded again. The next build
/// the feed names is, which a release that names its build (`ONE_BUILD` in `.github/workflows/release.yml`) publishes.
/// Without this, a release that named 8451 and shipped a build that says `8451.dirty` had every device download it
/// every five minutes and refuse it, 7 GB overnight on one PC (James's, 10 Dec).
static CANNOT_TAKE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// Whether `build` is one the feed named and this run found it can't take (`CANNOT_TAKE`).
pub(super) fn cannot_take(build: &str) -> bool {
    CANNOT_TAKE.lock().expect("nothing panics holding it").as_deref() == Some(build)
}

/// Notes that this run can't take `build` (`CANNOT_TAKE`).
fn cannot_take_build(build: &str) {
    CANNOT_TAKE.lock().expect("nothing panics holding it").replace(build.to_owned());
}

/// Downloads the build `one` of the program `program` beside what an update replaces (`installed`), and gives where,
/// once it has said it's that build. It's under a name of this process's own (`.<name>.<pid>.new`, `beside`): the app
/// and the server's `one serve run` each take the same build at once, which on Windows one couldn't write while the
/// other held it (os error 32). A network's own app takes its network's own build (`networks_build`), as its name and
/// icon are in it, and otherwise it's the platform's.
pub(super) async fn fetched_program(one: &Value, program: &Path) -> Result<Fetched> {
    let build = one["build"].as_str().context("a build says which it is")?;
    ensure!(count(build) >= count(client::build()), "The network's build of one, {build}, is older than this one, {}.", client::build());
    ensure!(
        !cannot_take(build),
        "The build {build} of one isn't the build the network published, so it isn't taken: the network's next build will be."
    );
    let program = program.canonicalize()?;
    let staging = Staging::start(&program)?;
    let new = match networks_own(&program) {
        true => networks_build(one, &program).await?,
        false => unpacked(one, &program).await?,
    };
    match checked(&new, &program).await? {
        Stated::Build(said) if said == build => {}
        Stated::Build(said) => {
            cannot_take_build(build);
            bail!("The build {build} of one starts as {said} instead.")
        }
        Stated::Failed(why) => {
            cannot_take_build(build);
            bail!("The build {build} of one doesn't start here: {why}")
        }
    }
    Ok(Fetched { new, _staging: staging })
}

/// A build `fetched_program` put beside the program it replaces, which goes with this, as what's put in place or moved
/// away is no longer there to remove: so whatever a fetch stages is gone however it ends, an error between the
/// download and the swap included. It's the path of the build.
pub(super) struct Fetched {
    new: PathBuf,
    _staging: Staging,
}

impl std::ops::Deref for Fetched {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.new
    }
}

impl AsRef<Path> for Fetched {
    fn as_ref(&self) -> &Path {
        &self.new
    }
}

/// What a fetch stages beside the program it replaces, each under the pid of the process that fetches
/// (`<folder>`, `<before>`, `<after>`): the download and its unpacked program (`one.<pid>.new.gz`, `one.<pid>.new`)
/// beside the program, and the build to swap in beside what's installed (`.<name>.<pid>.new`, `beside`).
fn staged(program: &Path) -> Result<[(PathBuf, String, &'static str); 3]> {
    let folder = program.parent().context("a program is in a folder")?.to_owned();
    let stem = program.file_stem().context("a program has a name")?.to_string_lossy();
    let installed = installed(program)?;
    let name = installed.file_name().context("what's installed has a name")?.to_string_lossy().into_owned();
    let beside = installed.parent().context("what's installed is in a folder")?.to_owned();
    Ok([(folder.clone(), format!("{stem}."), ".new.gz"), (folder, format!("{stem}."), ".new"), (beside, format!(".{name}."), ".new")])
}

/// Removes what a fetch staged when it ends, and, where no other fetch is under way, what those that were killed left
/// behind, as the app, a server's `one serve run` and every agent's `one mcp` are each killed in the middle of one now
/// and then (a restart for an update, a closed laptop). Every fetch holds `fetch.lock` shared in the client's home
/// while it stages, so a fetch that gets it exclusive is alone: nothing it removes is another's, and whatever the OS
/// holds a killed process's lock by is released with it, which a pid read from a name couldn't say (pids are reused).
struct Staging {
    _lock: fs::File,
    paths: Vec<PathBuf>,
}

impl Staging {
    fn start(program: &Path) -> Result<Self> {
        let lock = fs::File::create(client::home()?.join("fetch.lock"))?;
        let staged = staged(program)?;
        match lock.try_lock() {
            Ok(()) => {
                for (folder, before, after) in &staged {
                    for entry in fs::read_dir(folder)?.flatten() {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        let pid = name.strip_prefix(before.as_str()).and_then(|rest| rest.strip_suffix(after));
                        if pid.is_some_and(|pid| !pid.is_empty() && pid.bytes().all(|byte| byte.is_ascii_digit())) {
                            remove(&entry.path());
                        }
                    }
                }
                lock.unlock()?;
            }
            Err(fs::TryLockError::WouldBlock) => {}
            Err(fs::TryLockError::Error(error)) => return Err(error.into()),
        }
        lock.lock_shared()?;
        let paths = staged.iter().map(|(folder, before, after)| folder.join(format!("{before}{}{after}", std::process::id()))).collect();
        Ok(Staging { _lock: lock, paths })
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        self.paths.iter().for_each(|path| remove(path));
    }
}

/// The platform's build `one`, downloaded beside `program` and unpacked (`one.<pid>.new`).
async fn unpacked(one: &Value, program: &Path) -> Result<PathBuf> {
    let packed = program.with_extension(format!("{}.new.gz", std::process::id()));
    fetch(&name(), one, &packed).await?;
    let new = packed.with_extension("");
    let unpacked =
        std::io::copy(&mut flate2::read::GzDecoder::new(fs::File::open(&packed)?), &mut fs::File::create(&new)?);
    fs::remove_file(&packed)?;
    unpacked.with_context(|| format!("The build {} of one didn't unpack.", one["build"]))?;
    #[cfg(unix)]
    fs::set_permissions(&new, std::os::unix::fs::PermissionsExt::from_mode(0o755))?;
    Ok(new)
}

/// Whether `program` is a network's own app's, which takes its network's own build of itself (`networks_build`),
/// with its name and icon: on a Mac, any app bundle (`bundle_of`), which updates as a whole, and on Windows, one
/// its network's installer put in place, with its `network` beside it (`tooling/installers`). On Linux a network's own
/// program is the platform's, as nothing of its network is in it, and its `network` stays beside it as it's replaced.
pub(super) fn networks_own(program: &Path) -> bool {
    #[cfg(target_os = "macos")]
    // `program` may be a link to the app's program (`~/.local/bin/one`, which `one mcp` is started by), as macOS's
    // `current_exe` says the path it was started by, so it's the bundle's it's asked of.
    return program.canonicalize().ok().and_then(|program| bundle_of(&program)).is_some();
    #[cfg(windows)]
    return program.with_file_name("network").exists();
    #[cfg(not(any(target_os = "macos", windows)))]
    return {
        let _ = program;
        false
    };
}

/// What an update replaces of `program`: on a Mac, its app's whole bundle, as its network's disk image has it
/// (`networks_build`), and otherwise the program alone.
pub(super) fn installed(program: &Path) -> Result<PathBuf> {
    let program = program.canonicalize()?;
    #[cfg(target_os = "macos")]
    if let Some(contents) = bundle_of(&program) {
        return Ok(contents.parent().context("a bundle is in a folder")?.to_owned());
    }
    Ok(program)
}

/// Where a build to put in place of `program` is put first, beside what it replaces (`installed`), as it's moved
/// there in one step: `.ptc.<pid>.new`, `.PTC.app.<pid>.new`. A dot first keeps Spotlight and launchers from listing it.
pub(super) fn beside(program: &Path) -> Result<PathBuf> {
    let installed = installed(program)?;
    let name = installed.file_name().context("what's installed has a name")?.to_string_lossy();
    Ok(installed.with_file_name(format!(".{name}.{}.new", std::process::id())))
}

/// Copies a build, a program or a Mac's app (`installed`), from `from` to `to`, in place of what's there.
pub(super) fn copied(from: &Path, to: &Path) -> Result<()> {
    remove(to);
    #[cfg(target_os = "macos")]
    if from.is_dir() {
        // As a Mac copies an app, its links and extended attributes too, which its signature covers.
        let copied = command("ditto").arg(from).arg(to).output()?;
        ensure!(copied.status.success(), "{}", String::from_utf8_lossy(&copied.stderr).trim());
        return Ok(());
    }
    fs::copy(from, to)?;
    Ok(())
}

/// Removes a build, a program or a Mac's app, where it's there.
pub(super) fn remove(path: &Path) {
    let _ = fs::remove_dir_all(path).or_else(|_| fs::remove_file(path));
}

/// The build the build `new` says it is, as `program` is to run it, once it's checked it may: on a Mac, signed by the
/// platform for its bundle (`bundled`); on Windows, signed by whoever signed the program in place (`signed_alike`).
async fn checked(new: &Path, program: &Path) -> Result<Stated> {
    #[cfg(target_os = "macos")]
    return bundled(new, program).await;
    #[cfg(windows)]
    signed_alike(new, program).await?;
    #[cfg(not(target_os = "macos"))]
    return {
        let _ = program;
        build_of(new).await
    };
}

/// The network's update feed, `<address>/download/latest.json` (`feed` in `apps/software-update/server/index.ts`, which
/// says its shape and that it never changes): a plain GET, with no sign-in and no server, as Sparkle's appcast and Tauri's
/// `latest.json` are read. Its entry for `target`, as `fetch` and `download_to` take a build, checked it's signed by the
/// platform (`signed`), or `None` where the network has published none: no feed yet, or none for this kind of computer.
async fn entry(client: &Client, key: &str) -> Result<Option<Value>> {
    let address = client.address().context("A network with no address has no update feed.")?;
    let got = client::web()?.get(format!("{}/download/latest.json", address.trim_end_matches('/'))).send().await?;
    if got.status().as_u16() == 404 {
        return Ok(None);
    }
    let feed: Value = got.error_for_status().context("The network's update feed")?.json().await?;
    let Some(found) = feed["platforms"].get(key) else { return Ok(None) };
    let url = found["url"].as_str().context("a feed's entry has a link")?;
    let build = json!({
        "build": found["version"],
        "name": url.rsplit('/').next(),
        "size": found["size"],
        "sha256": found["sha256"],
        "signature": found["signature"],
        "link": {"url": url},
        "productName": found["productName"],
    });
    signed(&name(), &build)?;
    Ok(Some(build))
}

/// The feed's name for this kind of computer: Tauri's, `darwin-aarch64`, `windows-x86_64`, `linux-x86_64`.
fn feed_target() -> String {
    target().replacen("macos", "darwin", 1)
}

/// The latest build of this program as the network's feed says it, which an app on a computer that isn't a server
/// takes (`fetched_program`): a network's own app's (`networks_own`: a Mac's disk image, Windows' program), or the
/// platform's program, as a gzip, under `-program`. Only the feed has it: the app's builds are the feed's. `None` where the network has published none.
pub(super) async fn feed(client: &Client, program: &Path) -> Result<Option<Value>> {
    let target = feed_target();
    let key = if networks_own(program) { target } else { format!("{target}-program") };
    entry(client, &key).await
}

/// The network's own build of its app for this kind of computer, as its update feed has it: its build, name, size and
/// SHA-256, with a link that downloads it (`download_to`). `None` where the network publishes none for this kind of
/// computer.
#[cfg(any(target_os = "macos", windows))]
async fn networks_published(client: &Client) -> Result<Option<Value>> {
    entry(client, &feed_target()).await
}

/// Never a network's own app, which a Mac's bundle and Windows' `network` say (`networks_own`).
#[cfg(not(any(target_os = "macos", windows)))]
async fn networks_published(_: &Client) -> Result<Option<Value>> {
    Ok(None)
}

/// The build `build` of a network's own app on Windows: its program, named, iconed and signed as the network's
/// installer's is, which `tooling/installers` publishes beside it with its SHA-256 (`windows-program`), so an update
/// keeps the app's name and icon, where the platform's `one.exe` took them (Task Manager and Explorer said the One App).
/// The installer itself isn't the update: it closes the app and its server, the updater among them.
#[cfg(windows)]
async fn networks_build(published: &Value, program: &Path) -> Result<PathBuf> {
    ensure!(published["sha256"].is_string(), "The network's program for Windows says no SHA-256 to check it by.");
    let new = beside(program)?;
    download_to(published, &new).await?;
    Ok(new)
}

/// The program `new`, beside Windows' `program`, is signed with Authenticode by whoever signed `program`, where
/// `program` is signed: the certificate's subject is compared, as Sparkle compares a new app's signer with the old
/// one's, and Windows checks its chain. One in place that isn't signed, as none was before the network's certificate,
/// is checked against the SHA-256 its network published (`networks_build`). It's the build it says it is.
#[cfg(windows)]
async fn signed_alike(new: &Path, program: &Path) -> Result<()> {
    let Some(ours) = signer(program).await? else { return Ok(()) };
    let theirs = signer(new).await?;
    ensure!(
        theirs.as_deref() == Some(ours.as_str()),
        "It isn't signed by {ours}, as the app in place is, so the one there is kept: it's signed by {}.",
        theirs.as_deref().unwrap_or("nobody")
    );
    Ok(())
}

/// Who signed the program `program` with Authenticode, its certificate's subject, where Windows says the signature
/// is valid (PowerShell's `Get-AuthenticodeSignature`, which asks WinVerifyTrust).
#[cfg(windows)]
async fn signer(program: &Path) -> Result<Option<String>> {
    let mut asked = command("powershell");
    asked.args(["-NoProfile", "-NonInteractive", "-Command"]);
    asked.arg("$s = Get-AuthenticodeSignature -LiteralPath $env:ONE_SIGNED; if ($s.Status -eq 'Valid') { $s.SignerCertificate.Subject }");
    asked.env("ONE_SIGNED", program);
    let said = ran(asked, Duration::from_secs(60)).await?;
    ensure!(said.status.success(), "Windows didn't say who signed {}: {}", program.display(), String::from_utf8_lossy(&said.stderr).trim());
    let subject = String::from_utf8_lossy(&said.stdout).trim().to_owned();
    Ok((!subject.is_empty()).then_some(subject))
}

#[cfg(not(any(target_os = "macos", windows)))]
async fn networks_build(_: &Value, _: &Path) -> Result<PathBuf> {
    bail!("A network's own app updates itself only on a Mac and on Windows.")
}

/// The platform's Apple Developer ID team, which signs every program it makes for a Mac, the One App's and each
/// network's app's (`rcodesign sign`), as `KEY` is its key for every build: a program is put in a Mac's
/// bundle only signed by it, for that bundle.
#[cfg(target_os = "macos")]
const TEAM: &str = "X96JC3HCV7";

/// The `Contents` of the app bundle a Mac's `program` is the program of, if it's one.
#[cfg(target_os = "macos")]
pub(super) fn bundle_of(program: &Path) -> Option<PathBuf> {
    Some(program.parent().filter(|folder| folder.ends_with("Contents/MacOS"))?.parent()?.to_owned())
}

/// The build `build` of a network's own app for a Mac: the whole app, from the network's installer for a Mac, its
/// disk image, signed and notarised, which `tooling/installers` publishes in its Software Update (`networks_published`),
/// as Sparkle and Tauri's updater take a whole app. So a network that changed its app's name or
/// icon has it changed by the update: a program alone is signed with its bundle's Info.plist and icon, and is killed in
/// another bundle ("Code Signature Invalid", on Andre's Mac on 23 Nov 2026). It's put beside the app it replaces
/// (`beside`), on the same volume, to be swapped with it in one step (`put`).
#[cfg(target_os = "macos")]
async fn networks_build(published: &Value, program: &Path) -> Result<PathBuf> {
    let name = published["name"].as_str().context("an installer has a name")?.to_owned();
    let image = env::temp_dir().join(format!("one.{}.dmg", std::process::id()));
    let volume = env::temp_dir().join(format!("one.{}.volume", std::process::id()));
    let downloaded = download_to(published, &image).await;
    let new = beside(program)?;
    let taken = async {
        downloaded?;
        let mut attach = command("hdiutil");
        attach.args(["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint"]).arg(&volume).arg(&image);
        let attached = ran(attach, Duration::from_secs(120)).await?;
        ensure!(attached.status.success(), "{name} didn't open: {}", String::from_utf8_lossy(&attached.stderr).trim());
        let app = fs::read_dir(&volume)?.flatten().map(|entry| entry.path()).find(|path| path.extension().is_some_and(|it| it == "app"));
        copied(&app.with_context(|| format!("{name} holds no app"))?, &new)
    }
    .await;
    if volume.exists() {
        let mut detach = command("hdiutil");
        detach.args(["detach", "-force"]).arg(&volume);
        let _ = ran(detach, Duration::from_secs(60)).await;
    }
    let _ = fs::remove_file(&image);
    let _ = fs::remove_dir(&volume);
    taken.with_context(|| format!("This app couldn't take the network's app from {name}"))?;
    Ok(new)
}

/// The build a Mac's build `new` says it is, as `program` is to run it, once macOS would: an app's whole bundle
/// (`networks_build`) signed by the platform as this app, by its identifier, and notarised (`checked_app`). A program
/// that isn't in a bundle is only run.
#[cfg(target_os = "macos")]
pub(super) async fn bundled(new: &Path, program: &Path) -> Result<Stated> {
    if bundle_of(program).is_none() {
        return build_of(new).await;
    }
    checked_app(new, program)?;
    let named = new.join("Contents/MacOS").join(program.file_name().context("a program has a name")?);
    ensure!(named.exists(), "The app names its program otherwise now, so it's installed again from its download page.");
    build_of(&named).await
}

/// Checks the app `new` is the app `program` is in, as macOS opens it: signed by the platform (`TEAM`) with the same
/// identifier, `codesign --verify --strict`, as Sparkle checks a new app's signer against the old's, and accepted by
/// Gatekeeper, notarised (`spctl --assess`).
#[cfg(target_os = "macos")]
pub(super) fn checked_app(new: &Path, program: &Path) -> Result<()> {
    let contents = bundle_of(program).context("a program in a bundle")?;
    let info = plist::Value::from_file(contents.join("Info.plist"))?;
    let identifier = info.as_dictionary().and_then(|info| info.get("CFBundleIdentifier")?.as_string()).context("an app has an identifier")?;
    let requirement = format!("=identifier \"{identifier}\" and anchor apple generic and certificate leaf[subject.OU] = \"{TEAM}\"");
    let verified = command("codesign").args(["--verify", "--strict", "-R", &requirement]).arg(new).output()?;
    ensure!(
        verified.status.success(),
        "It isn't this app signed by the platform, so the one there is kept: {}",
        String::from_utf8_lossy(&verified.stderr).trim()
    );
    let assessed = command("spctl").args(["--assess", "--type", "execute"]).arg(new).output()?;
    ensure!(
        assessed.status.success(),
        "Gatekeeper doesn't accept it, so the one there is kept: {}",
        String::from_utf8_lossy(&assessed.stderr).trim()
    );
    Ok(())
}

/// What running a program with `--version` said (`build_of`): the build it says it is, or, where it didn't start, why.
pub enum Stated {
    /// The build it says it is.
    Build(String),
    /// Why it didn't start: what running it failed with, or the status it ended with and the last of its stderr.
    Failed(String),
}

impl Stated {
    /// The build, where it says one: a program that doesn't start here is no build to whoever asks what's installed.
    pub fn build(self) -> Option<String> {
        match self {
            Stated::Build(build) => Some(build),
            Stated::Failed(_) => None,
        }
    }
}

/// The build the program `program` says it is (`one --version`), or why it didn't start: what running it failed with,
/// or the status it ended with and the last of what it said on stderr. It's run as `tar` is (`ran`), on a thread of
/// its own and with a minute, and the one thread all of `one serve` runs on goes on meanwhile: a build of `one` that
/// hangs as it starts fails the update that asked for it, saying so, where it held the server for hours.
pub async fn build_of(program: &Path) -> Result<Stated> {
    let mut version = command(program);
    version.arg("--version");
    let output = match ran(version, Duration::from_secs(60)).await {
        Ok(output) => output,
        // One that can't be run at all, as a build for another computer, or one whose libraries went, says why.
        Err(error) => {
            let why = match error.downcast_ref::<std::io::Error>() {
                Some(error) => format!("{} couldn't run: {error}", program.display()),
                None => format!("{error}"),
            };
            return Ok(Stated::Failed(why));
        }
    };
    let said = String::from_utf8_lossy(&output.stdout);
    let build = said.split_whitespace().nth(1).map(str::to_owned);
    match (output.status.success(), build) {
        (true, Some(build)) => Ok(Stated::Build(build)),
        (true, None) => Ok(Stated::Failed(format!("it ended ({}) and said nothing of a build", output.status))),
        (false, _) => Ok(Stated::Failed(ended(&output))),
    }
}

/// What a program that didn't start said, for the error on it: the status it ended with (`exit status: 101`) and the
/// last of its stderr, which is where a failure says what stopped it, rather than the whole of what it printed.
fn ended(output: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let lines: Vec<&str> = stderr.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    let last = lines[lines.len().saturating_sub(5)..].join("\n");
    match last.is_empty() {
        true => format!("it ended ({}) and said nothing", output.status),
        false => format!("it ended ({}) and said:\n{last}", output.status),
    }
}

/// Puts the build `new` in place of `program`, in one step: a program, or on a Mac its whole app, swapped with
/// the one there (`renamex_np`'s `RENAME_SWAP`, as Sparkle swaps an app), which then goes, at the same path, so its
/// server's agent, its Dock icon and its link on the PATH find it as before. Windows replaces or removes no program
/// that's running, but lets it be renamed: the one before is put aside under a name of its own (`one.<ms>.old`), as one
/// put aside before may still be running (the app, or the `one serve run` that's putting this in place, started from
/// it), and those put aside before that nothing runs any more go.
pub(super) fn put(new: &Path, program: &Path) -> Result<()> {
    let program = program.canonicalize()?;
    #[cfg(target_os = "macos")]
    if new.is_dir() {
        use std::os::unix::ffi::OsStrExt;
        let app = installed(&program)?;
        ensure!(app.is_dir(), "{} is no app to put {} in place of", program.display(), new.display());
        let (from, to) = (std::ffi::CString::new(new.as_os_str().as_bytes())?, std::ffi::CString::new(app.as_os_str().as_bytes())?);
        if unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_SWAP) } != 0 {
            return Err(std::io::Error::last_os_error()).with_context(|| format!("{} couldn't be put in place", app.display()));
        }
        remove(new);
        return Ok(());
    }
    #[cfg(windows)]
    {
        let stem = program.file_stem().unwrap_or_default().to_string_lossy().into_owned();
        let folder = program.parent().context("a program is in a folder")?;
        for aside in fs::read_dir(folder)?.flatten().map(|entry| entry.path()) {
            let name = aside.file_name().unwrap_or_default().to_string_lossy();
            if name.starts_with(&format!("{stem}.")) && name.ends_with(".old") {
                let _ = fs::remove_file(&aside);
            }
        }
        fs::rename(&program, program.with_extension(format!("{}.old", now())))?;
    }
    Ok(fs::rename(new, program)?)
}

/// A program this one starts, which has no window of its own: on Windows a console program started by one with no
/// console, as a server's is, would open one.
pub(super) fn command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    #[allow(unused_mut)]
    let mut command = std::process::Command::new(program);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000); // CREATE_NO_WINDOW
    command
}

/// Runs `command` to its end, for at most `within`, giving what it printed. It's started on a thread of its own and
/// waited for without holding the one thread all of this program runs on (`lib.rs`), and killed once `within`
/// passes, so a program that hangs, even as it starts, fails what started it and the rest carries on: on 22 Nov
/// 2026 a Surface's tar hung in Windows unpacking a build, once its GPU driver had, and its server's log and updates
/// stopped with it.
pub(super) async fn ran(command: std::process::Command, within: Duration) -> Result<std::process::Output> {
    let program = command.get_program().to_string_lossy().into_owned();
    let mut command = Command::from(command);
    command.kill_on_drop(true).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let run = async {
        Ok::<_, anyhow::Error>(tokio::task::spawn_blocking(move || command.spawn()).await??.wait_with_output().await?)
    };
    timeout(within, run).await.with_context(|| format!("{program} didn't end within {} s", within.as_secs()))?
}

/// The latest builds for this kind of machine, by what they are (`server-code`, `one`), each with a link to it, as this
/// program takes them (`own`).
pub(super) async fn download(client: &Client, program: &Path) -> Result<Map<String, Value>> {
    let response = tool(client, "download", json!({"target": target()})).await?;
    let Value::Object(builds) = serde_json::from_str(&response)? else { bail!("the network didn't list its builds") };
    own(client, program, builds).await
}

/// The platform's latest `builds`, with a network's own app's `one` its network's own build of itself
/// (`networks_published`), which its Software Update has once `tooling/installers` has made it from the platform's
/// build, minutes after the platform publishes that (`tooling/release`). So a network's own app is never told of a build
/// its network has no app of, nor waits for one to be published: a build of the platform is the platform's own app's,
/// and every other's. It holds for a server that's one as much as for the app: its pair, the server build and `one`
/// (`latest_pair`), is the latest server build with the `one` its network has, so a server doesn't wait for a disk
/// image that's yet to be made to take a build of the server.
pub(super) async fn own(client: &Client, program: &Path, mut builds: Map<String, Value>) -> Result<Map<String, Value>> {
    if networks_own(program) {
        // What a server takes of it is the platform's (`serving`), which a device that's also one pairs with.
        let serving = builds.get(PROGRAM).and_then(|one| one.get("serving")).cloned();
        if let Some(mut own) = networks_published(client).await? {
            if let Some(serving) = serving {
                own["serving"] = serving;
            }
            builds.insert(PROGRAM.to_owned(), own);
        }
    }
    Ok(builds)
}

/// The count of commits in a build's metadata (`tooling/version`), which only grows on main: `0.25.13+3670.9046435e40b3`
/// is 3670.
pub fn count(build: &str) -> u64 {
    build.split_once('+').and_then(|(_, metadata)| metadata.split('.').next()?.parse().ok()).unwrap_or(0)
}

/// Calls one of the network's tools and gives what it said, or the error it said.
pub(super) async fn tool(client: &Client, name: &str, arguments: Value) -> Result<String> {
    crate::said(client.request("tools/call", json!({"name": name, "arguments": arguments})).await?)
}
