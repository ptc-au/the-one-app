//! Taking the latest builds: this program's `update`, and a server's pair prepared, checked and gone to (`prepare`, `go`).

use super::*;

/// Takes the latest builds: the network's Update Now, where this device is one of its servers, and otherwise the
/// program's own.
pub async fn update(client: &Client) -> Result<String> {
    let here = Here::of(&client::home()?);
    // A server is taken to the latest build, as every other, by its network's update: this is its Update Now.
    settled(client, &here, true).await?;
    if server().is_some() {
        let said = crate::said(crate::tasks::result(client, "update", json!({})).await?)?;
        return Ok(match take_program(client).await? {
            Some(build) => format!("{said}\nThis device's one is the build {build} now, which its server runs from its next start."),
            None => said,
        });
    }
    Ok(match take_own(client).await? {
        Some(build) => format!("This device is on the build {build} now."),
        None => format!("This device is on the latest build already: {}", client::build()),
    })
}

/// How long a program that runs on goes between asking for the network's latest build of itself (`keep_taking`): the
/// network tells a program that watches as its update moves, and a notice can be missed, or not watched for.
const EVERY: Duration = Duration::from_secs(300);

/// Takes the network's latest `one` on this device, as every program that runs on does by itself (`keep_taking`, the
/// app): on a device that's also a server beside its server (`take_program`), and otherwise in place of this program
/// (`take_own`). One program at a time takes it, and the others find it there: every agent's `one mcp` on a machine
/// asks, and each would download it at once. A developer's build is what they're trying, which the network's never
/// takes the place of: one on a network being built took the network's latest release and started again on that (21
/// Nov). Gives the build it put in place.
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
    // Whether there's a newer build is the edge's to say, so a look asks no server, and one is asked for the build only
    // once there is.
    if let Some(latest) = client.latest().await? {
        let newest = latest.get(&name()).and_then(Value::as_str).unwrap_or_default();
        let there = build_of(&program()?).await?.unwrap_or_default();
        if count(newest) <= count(client::build()).max(count(&there)) {
            return Ok(None);
        }
    }
    if server().is_some() { take_program(client).await } else { take_own(client).await }
}

/// Takes the network's latest `one` as soon as there's a newer one, for as long as this program runs (`one serve run`,
/// `one mcp`): as it starts, as the network says its update moved (`notifications/one/update`), which a program that
/// watches hears, and every `EVERY`. So no device waits for anyone to run `one update`: on 4 Dec a machine's `one`
/// and `ptc`, run by its servers and by every agent there, were on 0.48.61 and 0.48.4, with 0.49.9 out, until one
/// did. Gives the build it put in place, which runs from this program's next start.
pub async fn keep_taking(client: &Client) -> String {
    let mut told = client.notifications();
    loop {
        // Another program on this machine may have put it in place already (every agent's `one mcp` asks too, and one
        // at a time takes it), which `take_latest` then finds there and takes nothing: so this one starts again on it
        // too. A device-only `one serve run` stayed on 0.52.229 from 4 Dec that way.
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
        let moved = async {
            loop {
                match told.recv().await {
                    Ok((_, message)) if message["method"] == "notifications/one/update" => break,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => break,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => std::future::pending().await,
                    Ok(_) => {}
                }
            }
        };
        let _ = timeout(EVERY, moved).await;
    }
}

/// The build of this program's file, where it's newer than the one running: what's started again is that file.
async fn in_place() -> Option<String> {
    if cfg!(debug_assertions) {
        return None;
    }
    let there = build_of(&program().ok()?).await.ok()??;
    (count(&there) > count(client::build())).then_some(there)
}

/// Puts the network's latest `one` in place of this program, on a device that's no server, where it's newer than the
/// build running and the one there, which another program may have put in place since this one started. Gives the
/// build it put in place.
async fn take_own(client: &Client) -> Result<Option<String>> {
    let program = program()?;
    let builds = download(client, &program).await?;
    let one =
        builds.get(PROGRAM).with_context(|| format!("The network has no build of {PROGRAM} for {} yet.", target()))?;
    let latest = one["build"].as_str().context("The network's latest build says no build")?.to_owned();
    let there = build_of(&program).await?.unwrap_or_default();
    if count(&latest) <= count(client::build()).max(count(&there)) {
        return Ok(None);
    }
    put(&fetched_program(client, one, &program).await?, &program)?;
    Ok(Some(latest))
}

/// Puts the network's latest `one` in place on a device that's also a server, where it runs a server as the `one` the
/// server's record pairs with its build does (its `serving` is that one or older, `OneCore.Builds`): the server goes on
/// as it is and runs it from its next start, and only the app starts again on it, as it hears its program replaced.
/// So the app takes each build of itself at once, while the network's update restarts servers only for a `one` that
/// changed what they run (`prepare`, `go`). Gives the build it put in place, if it did.
pub async fn take_program(client: &Client) -> Result<Option<String>> {
    let here = Here::of(&client::home()?);
    let Some(current) = here.read()?.current else { return Ok(None) };
    let program = program()?;
    let builds = download(client, &program).await?;
    let Some(one) = builds.get(PROGRAM) else { return Ok(None) };
    let (Some(latest), Some(serving)) = (one["build"].as_str(), one["serving"].as_str()) else { return Ok(None) };
    if count(latest) <= count(&current.program).max(count(client::build())) || count(serving) > count(&current.program) {
        return Ok(None);
    }
    let new = fetched_program(client, one, &program).await?;
    fs::create_dir_all(here.folder.join("programs").join(PROGRAM))?;
    copied(&new, &here.program(latest))?;
    // Put in place under the record's lock, and only while the server takes no update of its own, which pairs the
    // program in place with its build as it prepares.
    let mut taken = Ok(false);
    here.change(|record| {
        if record.server_update_status == ServerUpdateStatus::UpToDate && record.current.as_ref() == Some(&current) {
            taken = put(&new, &program).map(|()| {
                record.current = Some(Pair { build: current.build.clone(), program: latest.to_owned() });
                true
            });
        }
    })?;
    if !taken? {
        return Ok(None);
    }
    Ok(Some(latest.to_owned()))
}

/// This program's file, which an update replaces, or `ONE_PROGRAM` where something else runs it: Linux names a
/// program whose file was replaced while it ran `<its path> (deleted)`, and it's the new file that's meant, as an app
/// that's also a server, which doesn't start again on its update, finds on its next.
pub fn program() -> std::io::Result<PathBuf> {
    env::var_os("ONE_PROGRAM").map(PathBuf::from).map_or_else(env::current_exe, Ok).map(|program| {
        let named = program.to_string_lossy();
        named.strip_suffix(" (deleted)").map(PathBuf::from).unwrap_or(program)
    })
}

/// This program started again in its own place with `args` and `envs`, as the newest build of it that's in place (`program`),
/// keeping what it has open, its stdin and stdout, so whatever holds them doesn't see it go. Only where this fails does
/// it come back, as the error.
pub fn replace(args: &[&str], envs: &[(&str, String)]) -> anyhow::Error {
    let program = match program() {
        Ok(program) => program,
        Err(error) => return error.into(),
    };
    let mut command = std::process::Command::new(program);
    command.args(args).envs(envs.iter().map(|(name, value)| (name, value)));
    #[cfg(unix)]
    return std::os::unix::process::CommandExt::exec(&mut command).into();
    // Windows has no `exec`, so the new one runs in this one's place as its child, which ends with it.
    #[cfg(not(unix))]
    match command.status() {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => error.into(),
    }
}

/// This program's name among the network's builds: `one/macos-aarch64`, `one-cli/linux-x86_64`.
pub fn name() -> String {
    format!("{PROGRAM}/{}", target())
}

/// The network's latest build of this program, if it has one, as its edge says, or a server where there's no edge.
pub async fn latest_program(client: &Client) -> Result<Option<String>> {
    if let Some(latest) = client.latest().await? {
        return Ok(latest.get(&name()).and_then(Value::as_str).map(str::to_owned));
    }
    let builds = download(client, &program()?).await?;
    Ok(builds.get(PROGRAM).and_then(|one| one["build"].as_str()).map(str::to_owned))
}

/// Whether this program's file is another build than the one running: an update of this device's server takes the
/// program with its build, and what runs must never stay behind what's there.
pub fn replaced() -> bool {
    let Some(record) = client::home().ok().and_then(|home| Here::of(&home).read().ok()) else { return false };
    let pair = if record.server_update_status == ServerUpdateStatus::Verifying { record.next } else { record.current };
    pair.is_some_and(|pair| pair.program != client::build())
}

/// This device's server, if it's one or becoming or stopping being one: its key, `server_membership` and the stage.
/// Only a machine given the network's keys is one (`keyed`): the record of one that served a person or a group is a
/// device's, which no network's update takes on, so a `one` that waited on it to was never taken (`linux`, 4 Dec).
pub fn server() -> Option<Value> {
    let here = Here::of(&client::home().ok()?);
    let record =
        here.read().ok().filter(|record| record.server_membership != ServerMembership::Inactive && keyed(&here))?;
    let key = here.key().ok()?;
    Some(json!({
        "key": key,
        "server_membership": record.server_membership,
        "server_membership_stage": record.server_membership_stage,
    }))
}

/// Prepares the latest server build and `one` as a pair, while the server answers on: downloads them, checks the build
/// starts, and says it's checked, to be taken at once once it's told to (`go`). So everything slow is done before it's told to go. Nothing
/// newer, or a download or check that failed, and it's up to date again, on what it was on.
pub(super) async fn prepare(
    here: &Here,
    record: &mut Record,
    server: &mut Child,
    said: &mut UnboundedReceiver<Heard>,
    program: &Path,
    reports: &Reports,
    runs: Runs,
) -> Result<()> {
    *record = here.save(server, Record::prepare).await?;
    let prepared = async {
        let builds = own(&reports.client, program, latest_builds(server, said).await?).await?;
        prepared(&reports.client, here, record, server, program, &builds, runs).await
    }
    .await;
    if let Err(error) = prepared {
        let on = record.current.as_ref().map(|current| current.build.clone()).unwrap_or_default();
        let mut to = None;
        *record = here.save(server, |record| to = record.stayed(&format!("{error:#}"))).await?;
        println!("{}", record.went_back.as_deref().unwrap_or_default());
        let to = to.map(|to| to.build).unwrap_or_default();
        reports.update(&on, &to, None, Some(format!("{error:#}")), "stayed");
    }
    Ok(())
}

/// Takes the latest pair among the network's `builds` and checks it (`prepare`), where it isn't on it already.
pub(super) async fn prepared(
    client: &Client,
    here: &Here,
    record: &mut Record,
    server: &mut Child,
    program: &Path,
    builds: &Map<String, Value>,
    runs: Runs,
) -> Result<()> {
    let mut next = None;
    *record = here.save(server, |record| next = record.latest(builds)).await?;
    let Some(next) = next else {
        println!("This device is on the latest builds already.");
        return Ok(());
    };
    take(client, here, record, program, builds, runs).await?;
    let current = record.current.as_ref().context("a build it's on")?;
    let taking = if next.build == current.build { format!("{} {}", client::command(), next.program) } else { next.build.clone() };
    println!("Prepared {taking}");
    *record = here.save(server, Record::checked).await?;
    Ok(())
}

/// Takes the pair it has prepared and checked, kept once the server says it's on it at the network's edge. Only what
/// it's told to do is done here, so it's quick: a server with nothing checked does nothing.
///
/// Its build is started on standby beside the one running, as OTP's takeover starts an application on one node while
/// another runs it, and loads what it runs while that one still answers. Then the one running stops, finishing what it
/// took and handing its leases on, and the new one takes over: it answers by the server's key, so between the two
/// nothing asked is lost, nothing runs twice, and what's asked meanwhile waits only for it to connect. One that doesn't
/// get as far as standby has changed nothing: the server stays on its build, saying why. One that doesn't take over is
/// gone back from, as any start that fails is.
///
/// Where the `one` changes with it, the system starts both in the server's place: a program that ends to run a newer
/// one ends what it started.
///
/// Where neither the `one` nor the code changes, as in a release of the UI library, the edge or the core's apps alone,
/// the server running takes it in place, and nothing starts (`switch`).
pub(super) async fn go(here: &Here, record: &mut Record, server: &mut Server, launch: &Launch, reports: &Reports) -> Result<()> {
    let mut going = None;
    *record = here.change(|record| going = record.go(now()))?;
    let Some(next) = going else { return Ok(()) };
    let current = record.current.clone().context("a build it's on")?;
    if next.program == current.program && server.switches && here.same_code(&server.booted, &next.build)? {
        return switch(here, record, server, launch, reports, &next).await;
    }
    if next.program != current.program {
        println!("Taking {} with one {} by restarting", next.build, next.program);
        stop(&mut server.child, &record.told(ServerDaemonStatus::Stopping)).await?;
        here.put_program(&next.program, &launch.program)?;
        return Err(launch.again().await);
    }
    println!("Taking {} beside {}", next.build, current.build);
    // The one running says the update is under way.
    tell(&mut server.child, &record.told(ServerDaemonStatus::Running)).await;
    let spawned = Instant::now();
    let (mut beside, mut why) = (None, String::new());
    let mut happened = match launch.start(here, &next, record, true) {
        Ok(started) => beside.insert(started).heard(&next, true, &mut why).await,
        Err(error) => (why = format!("{error:#}"), Happened::Failed).1,
    };
    let (mut at, mut stopped) = (Takeover::Standby, None);
    loop {
        let done;
        (at, done) = takeover(at, happened);
        let beside = beside.as_mut();
        happened = match (done, beside) {
            (Do::Stop, _) => {
                let standby = spawned.elapsed();
                stop(&mut server.child, &record.told(ServerDaemonStatus::Stopping)).await?;
                stopped = Some((standby, Instant::now()));
                Happened::Stopped
            }
            (Do::TakeOver, Some(beside)) => {
                tell(&mut beside.child, &Told::TakeOver { take_over: true }).await;
                beside.heard(&next, false, &mut why).await
            }
            (Do::Kill, Some(beside)) => break drop(beside.child.kill().await),
            _ => break,
        };
    }
    match at {
        Takeover::Took => {
            if let Some((standby, stopped)) = stopped {
                println!(
                    "Took over in {} ms: {} ms on standby beside {}, which took {} ms to stop",
                    stopped.elapsed().as_millis(),
                    standby.as_millis(),
                    current.build,
                    (stopped - spawned - standby).as_millis()
                );
            }
            let mut beside = beside.context("the build that took over")?;
            let ended;
            (*record, ended) = taken(here, reports, &mut beside, &next, true).await?;
            reports.started(&next.build, ended, spawned);
            *server = beside;
            Ok(())
        }
        Takeover::Stayed => {
            let why = format!("It didn't start beside {}: {why}", current.build);
            let mut began = None;
            *record = here.change(|record| {
                began = record.update_began;
                record.stayed(&why);
            })?;
            println!("{}", record.went_back.as_deref().unwrap_or_default());
            reports.update(&current.build, &next.build, began.map(since), Some(why), "stayed");
            tell(&mut server.child, &record.told(ServerDaemonStatus::Running)).await;
            Ok(())
        }
        _ => didnt_start(here, reports, &next, true, launch, spawned, why).await,
    }
}

/// Takes `next`, whose code is the build's the server running was started on (`Here::same_code`), in place: the
/// server goes on as it is, nothing stopping and nothing asked of it lost, and serves `next`'s UI library and edge and
/// takes the network's core apps to it (`OneCore.Release.switch/2`). It's on it once it says so at the network's edge,
/// within `START`. One that doesn't is started again on it, as where the `one` changes with it.
async fn switch(here: &Here, record: &mut Record, server: &mut Server, launch: &Launch, reports: &Reports, next: &Pair) -> Result<()> {
    let began = Instant::now();
    let root = here.build(&next.build).to_string_lossy().into_owned();
    // It says the update is under way, as one that takes it beside does, and then that it's on it.
    tell(&mut server.child, &record.told(ServerDaemonStatus::Running)).await;
    tell(&mut server.child, &Told::Switch { switch: Switch { build: next.build.clone(), root } }).await;
    let switched = within("say it's on it at the network's edge", async {
        while let Some(heard) = server.said.recv().await {
            if matches!(heard.said, Some(Said::Reported { ref build }) if *build == next.build) {
                return Ok(());
            }
        }
        bail!("it stopped before it was on it")
    })
    .await;
    if let Err(why) = switched {
        println!("It didn't take {} in place, so it's started on it: {why:#}", next.build);
        stop(&mut server.child, &record.told(ServerDaemonStatus::Stopping)).await?;
        return Err(launch.again().await);
    }
    println!("Took {} in place in {} ms", next.build, began.elapsed().as_millis());
    (*record, _) = taken(here, reports, server, next, true).await?;
    Ok(())
}

/// The latest builds for this kind of machine, by what they are (`server-code`, `one`), each with a link to it, as the
/// server reads them for it: so taking a build asks no other server, which may be restarting in the same release. A
/// network's own app's `one` is its network's own (`own`), which its Software Update says.
pub(super) async fn latest_builds(server: &mut Child, said: &mut UnboundedReceiver<Heard>) -> Result<Map<String, Value>> {
    tell(server, &Told::Latest { latest: target() }).await;
    within("say the latest builds", async {
        while let Some(heard) = said.recv().await {
            match heard.said {
                Some(Said::Latest { builds }) => return Ok(builds),
                Some(Said::NoLatest { why }) => bail!("It couldn't read the latest builds: {why}"),
                _ => {}
            }
        }
        bail!("it stopped before it said the latest builds")
    })
    .await
}

/// Takes the latest server build and `one` among the network's `builds`, which `record` names as `next`: the build put
/// together and checked, and the program replacing this one, the one before kept to go back to.
pub(super) async fn take(client: &Client, here: &Here, record: &Record, program: &Path, builds: &Map<String, Value>, runs: Runs) -> Result<()> {
    let current = record.current.as_ref().context("a build it's on")?;
    let next = record.next.as_ref().context("a pair it takes")?;
    if next.build != current.build {
        here.take(builds, &record.told(ServerDaemonStatus::Running), Some(&current.build), runs).await?;
    }
    if next.program != current.program {
        // Both are kept beside the one in place, which they're put in place of only as the pair they're in is taken:
        // a program, or a network's whole app on a Mac (`installed`). One downloaded and checked before, as a prepare
        // asked again of the same pair has, is taken as it is.
        fs::create_dir_all(here.folder.join("programs").join(PROGRAM))?;
        copied(&installed(program)?, &here.program(&current.program))?;
        if !here.program(&next.program).exists() {
            fs::rename(fetched_program(client, &builds[PROGRAM], program).await?, here.program(&next.program))?;
        }
    }
    Ok(())
}
