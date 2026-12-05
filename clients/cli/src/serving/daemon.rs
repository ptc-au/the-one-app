//! `one serve run`: the program the system keeps running, which starts the server and watches it.

use super::*;
use super::runs::Runs;

/// Runs this device's server, as the system runs it: starts the build the record says, within `START`, keeps or goes
/// back from a pair being verified, and takes the latest builds when the server's asked. It ends when the server
/// stops, or when the system stops it, after the server has, and non-zero for the system to start it again. What it
/// reported is told before it ends, a failure most of all.
pub async fn run(client: Arc<Client>) -> Result<()> {
    // What runs this on a Mac or a PC is what an old build left, which made it a server there: its scheduled task, or
    // launch agent, starts it again each time it fails. So it ends with nothing to run, having taken away what that
    // build left (`settled`), and isn't started again until its person next logs in.
    if !cfg!(target_os = "linux") {
        settled(&client, &Here::of(&client::home()?), false).await?;
        println!("A network's servers run on Linux: this device runs the One App, which its servers reach.");
        return Ok(());
    }
    // A server keeps a file open for each database it holds, each connection and each log, and systemd gives a program
    // it runs 1024, which a server taking an update runs out of ("Too many open files", 19 Nov). So this takes as many
    // as the system lets it, as Go's runtime does as it starts, and the server it runs inherits them.
    #[cfg(unix)]
    rlimit::increase_nofile_limit(u64::MAX).context("couldn't raise how many files the server may open")?;
    system::synchronised().await;
    let here = Here::of(&client::home()?);
    // It answers its servers what's asked of this machine as a device (`client::DeviceTools`) while it runs.
    let watching = client.clone();
    tokio::spawn(async move { watching.watch(true).await });
    let reports = Reports { client: client.clone(), server: here.key()? };
    let ran = serve(&client, &here, &reports).await;
    client.close().await;
    ran
}

pub(super) async fn serve(client: &Arc<Client>, here: &Here, reports: &Reports) -> Result<()> {
    // The program's own file, named before an update replaces what's there.
    let program = program()?;
    let key = here.key()?;
    // Only the network's own servers serve, those given its keys. Any other machine is a device, which this program
    // keeps answering its tools as one (`run`), as a machine that served a person or a group did, and does, after.
    // It starts again on a newer `one` once that's put in place, so what it answers is the latest.
    if !keyed(here) {
        system::ready()?;
        tokio::select! {
            () = stopped() => return Ok(()),
            _ = keep_taking(client) => return Err(again(&program)),
        }
    }
    let address = client.address().context("A server is for a network with an address, and this one has none.")?;
    let who = env::var("ONE_SUBJECT").context("ONE_SUBJECT says who the server is for")?;
    if settled(client, here, false).await?.server_membership == ServerMembership::Inactive {
        println!("This device isn't a server: `{} serve on` makes it one.", client::command());
        return Ok(());
    }
    // The system runs it as this build says to, from its next start. Where it can't be rewritten, as one changed by
    // hand or an administrator's may not be, it runs as it was set up rather than not at all, and its log says why.
    // Only where the system started it: one started otherwise, as `tooling/network` starts its servers on a
    // developer's machine, isn't the system's to run, and a unit written for it would be left there.
    if started_by_system()
        && let Err(error) =
            client::system::install(&kept(here, &key, &program, unit_env(who.clone(), env::var("PATH").ok()).await?))
    {
        eprintln!("Couldn't rewrite how the system runs it, so it runs as it was set up: {error:#}");
    }

    let mut record = here.change(|record| record.begun(who.clone()))?;
    // A machine whose disk is its image's again at each start, as the network's fallback server's container
    // (`core/edge/fallback`), keeps only its record and keys, so the build the record names may not be here: it runs
    // the newest that is, or takes the core's latest release where there's none, as a server joining with no server to
    // ask does (the network server's image holds its runtime, so only the build's code is downloaded:
    // `core/edge/server-image/`), and the network's update takes it on.
    if record.pair().is_some_and(|pair| !here.build(&pair.build).exists()) {
        let build = match here.newest_build() {
            Some(build) => build,
            None => here.take(&released().await?, &record.told(ServerDaemonStatus::Starting), None, Runs::of(&client.network_server().await?)).await?,
        };
        record = here.change(|record| {
            *record = Record {
                server_membership: record.server_membership,
                subject: record.subject.clone(),
                current: Some(Pair { build, program: client::build().to_owned() }),
                ..Record::default()
            }
        })?;
    }
    let verifying = record.server_update_status == ServerUpdateStatus::Verifying;
    let mut pair = record.pair().context("The record names no build to run")?;
    // A build is run by the `one` it's paired with, whichever the system started: one put in place for a pair being
    // verified, or the one before for a pair gone back from, has that one put in place, and started instead. Where
    // that one isn't kept, as where a person put another `one` in place by hand, or can't run in its app (`put_program`),
    // the one there runs it.
    if pair.program != client::build() {
        match here.put_program(&pair.program, &program) {
            Ok(()) => return Err(again(&program)),
            Err(error) => println!("{error:#}, so {} runs {}.", client::build(), pair.build),
        }
        pair.program = client::build().to_owned();
        record = here.change(|record| {
            let paired = if verifying { &mut record.next } else { &mut record.current };
            *paired = Some(pair.clone());
        })?;
    }
    // The network's relay, where it runs here, is this program's, so it goes on through each build's start.
    #[cfg(target_os = "linux")]
    let (relays, mut relay_told) = relay::Relays::new(here, &address)?;
    #[cfg(not(target_os = "linux"))]
    let (_relays, mut relay_told) = tokio::sync::mpsc::unbounded_channel::<Told>();
    let runs = switch::Asking::new(client, here, &address, &who)?.chosen().await;
    let launch = Launch {
        runs,
        address,
        who,
        program: program.clone(),
        device: client.key().to_owned(),
        #[cfg(target_os = "linux")]
        relays,
    };
    let spawned = Instant::now();
    let mut server = match launch.start(here, &pair, &record, false) {
        Ok(server) => server,
        Err(error) => return didnt_start(here, reports, &pair, verifying, &launch, spawned, format!("{error:#}")).await,
    };
    if let Err(why) = server.started(&pair, false).await {
        let _ = server.child.kill().await;
        return didnt_start(here, reports, &pair, verifying, &launch, spawned, why).await;
    }
    let ended;
    (record, ended) = taken(here, reports, &mut server, &pair, verifying).await?;
    reports.started(&pair.build, ended, spawned);
    system::ready()?;

    let stopping = stopped();
    tokio::pin!(stopping);
    // The server goes on as it is when a newer `one` is put in place beside it (`keep_taking`), and runs it from its
    // next start, or from now while it isn't the network's active server, which it says it is only once it knows
    // (`Said::Active`): a client's newer build reaches it as it does an app, without waiting for an update of its own
    // (5 Dec: a standby server's `ptc` ran the build it started as for a day).
    let taking = keep_taking(client);
    tokio::pin!(taking);
    let (mut newer, mut active) = (false, true);
    loop {
        tokio::select! {
            _ = &mut taking, if !newer => newer = true,
            heard = server.said.recv() => match heard {
                Some(Heard { said: Some(Said::Prepare), .. }) => prepare(here, &mut record, &mut server.child, &mut server.said, &program, reports, launch.runs).await?,
                Some(Heard { said: Some(Said::Go), .. }) => {
                    go(here, &mut record, &mut server, &launch, reports).await?;
                    // The build that took over is told who's connected to the relay, which the one before was.
                    #[cfg(target_os = "linux")]
                    tell(&mut server.child, &launch.relays.devices().await).await;
                }
                Some(Heard { said: Some(Said::Active(now)), .. }) => active = now,
                Some(_) => {}
                None => {
                    let why = format!("The server stopped: {}", server.child.wait().await?);
                    let mut ends = 0;
                    here.change(|record| ends = record.ended_unasked(&why, now()))?;
                    reports.ended_unasked(json!({"name": "one.server.stop", "error": why}), ends, &why);
                    bail!(why)
                }
            },
            Some(told) = relay_told.recv() => tell(&mut server.child, &told).await,
            // `one serve off` says it's leaving before it has the system stop this, and the server drains.
            _ = &mut stopping => {
                let why = "The system stopped it";
                here.change(|record| record.ended = Some(why.to_owned()))?;
                reports.report(json!({"name": "one.server.stop", "attributes": {"one.server.stop.reason": why}}));
                // What it reported is told while the server stops, not after, which a stop waited a second more for.
                let told = here.read()?.told(ServerDaemonStatus::Stopping);
                return tokio::join!(stop(&mut server.child, &told), client.close()).0
            }
        }
        if newer && !active {
            let why = "It started again on a newer one, as it isn't the network's active server";
            println!("{why}.");
            here.change(|record| record.ended = Some(why.to_owned()))?;
            reports.report(json!({"name": "one.server.stop", "attributes": {"one.server.stop.reason": why}}));
            let told = here.read()?.told(ServerDaemonStatus::Stopping);
            stop(&mut server.child, &told).await?;
            return Err(launch.again().await);
        }
    }
}

/// Whether the system started this program, as it starts a unit: its parent is the service manager that says it's its
/// manager (`MANAGERPID`, systemd.exec(5)), which whatever that program starts is told too.
fn started_by_system() -> bool {
    #[cfg(unix)]
    return env::var("MANAGERPID").is_ok_and(|manager| manager == std::os::unix::process::parent_id().to_string());
    #[cfg(not(unix))]
    false
}

/// What every start of a build of this server is started with: the network's address, who it's for, the `one` running
/// it, and this device's key.
pub(super) struct Launch {
    /// Which server it runs, as its network said as this program started (`switch`): a build taken meanwhile runs the same.
    runs: Runs,
    address: String,
    who: String,
    pub program: PathBuf,
    device: String,
    #[cfg(target_os = "linux")]
    relays: relay::Relays,
}

/// A build of this server, started: the process and what it says, the build it was started on, and whether it takes a
/// build whose code is its own in place (`Said::Running`'s `switches`).
pub(super) struct Server {
    pub child: Child,
    pub said: UnboundedReceiver<Heard>,
    pub booted: String,
    pub switches: bool,
}

impl Launch {
    /// Runs the `one` in place now in this program's place (`again`), once the relay it runs has stopped, as `exec`
    /// keeps what this started.
    pub(super) async fn again(&self) -> anyhow::Error {
        #[cfg(target_os = "linux")]
        self.relays.stop().await;
        again(&self.program)
    }

    /// Starts the build of `pair`, told what it is as `record` says, and on `standby` beside the build it takes over
    /// from (`OneCore.Release.take_over/0`).
    pub(super) fn start(&self, here: &Here, pair: &Pair, record: &Record, standby: bool) -> Result<Server> {
        let build = here.build(&pair.build);
        // The runtime's server ships in the same build as One Core's release.
        let program = if self.runs == Runs::Elixir { release(&build) } else { build.join("v8/serve") };
        let mut server = Command::from(command(program));
        if self.runs == Runs::Elixir {
            server.args(["eval", "OneCore.Release.serve()"]);
        }
        server
            .env("ONE_BUILD", &pair.build)
            .env("ONE_SERVER_HOME", here.folder.join("home"))
            .env("ONE_ADDRESS", &self.address)
            .env("ONE_SUBJECT", &self.who)
            // The `one` that runs it, which an update replaces (`program`).
            .env("ONE_PROGRAM", &self.program)
            .env("ONE_DEVICE", &self.device)
            .env("ONE_NAME", client::name())
            .env("ONE_SERVER_STATUS", record.told(ServerDaemonStatus::Starting).to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if standby {
            server.env("ONE_SERVER_STANDBY", "1");
        }
        // The build has this program run the network's relay.
        #[cfg(target_os = "linux")]
        server.env("ONE_RELAYS", "1");
        // What its network's admin sets for it, as their secrets manager writes it (Infisical's Agent, `op inject`):
        // `env` in its folder, owner-only, read each time a build starts, so one changed since reaches the next.
        if let Ok(given) = dotenvy::from_path_iter(here.folder.join("env")) {
            server.envs(given.collect::<Result<Vec<_>, _>>().context("its env file isn't one line for each NAME=value")?);
        }
        // What its last start read of the bucket is asked again as it boots, and told it on its input
        // (`prefetch`), where it kept what that was: One Core's alone, as the runtime reads its own.
        #[cfg(unix)]
        let asks = if self.runs == Runs::Elixir { prefetch::asks(&here.folder.join("home")) } else { vec![] };
        #[cfg(unix)]
        if !asks.is_empty() {
            server.env("ONE_PREFETCH", "1");
        }
        let mut child = server.spawn().context("it couldn't be run")?;
        #[cfg(unix)]
        if !asks.is_empty() {
            prefetch::start(&mut child, &here.folder.join("home"), &self.address, &self.who, asks)?;
        }
        let said = listen(
            &mut child,
            #[cfg(target_os = "linux")]
            self.relays.clone(),
        )?;
        Ok(Server { child, said, booted: pair.build.clone(), switches: false })
    }
}

impl Server {
    /// Returns once the build of `pair` has said it's running at the network's edge, or, on `standby`, that it's on
    /// standby, within `START`, which runs from when it last said it's waiting for the network, which it can't start
    /// without. Otherwise why not, with its last lines.
    pub(super) async fn started(&mut self, pair: &Pair, standby: bool) -> std::result::Result<(), String> {
        let mut last = VecDeque::with_capacity(LAST);
        let started = async {
            let (mut running, mut reported) = (false, false);
            let mut deadline = Instant::now() + START;
            loop {
                let Ok(heard) = tokio::time::timeout_at(deadline.into(), self.said.recv()).await else {
                    bail!("it didn't start and say it's running at the network's edge within {} s", START.as_secs())
                };
                let Some(heard) = heard else { bail!("it stopped before it was running") };
                if last.len() == LAST {
                    last.pop_front();
                }
                last.push_back(heard.line.clone());
                match heard.said {
                    Some(Said::Standby) if standby => return Ok(()),
                    Some(Said::Running { switches, .. }) => (running, self.switches) = (true, switches),
                    Some(Said::Reported { build }) if build == pair.build => reported = true,
                    Some(Said::Waiting { .. }) => {
                        deadline = Instant::now() + START;
                        system::waiting(START);
                    }
                    _ => {}
                }
                if running && reported {
                    return Ok(());
                }
            }
        };
        started.await.map_err(|why| format!("{why:#}. Its last lines: {}", Vec::from(last).join(" | ")))
    }

    /// What's heard of it as it takes over (`started`): on standby, or running, or it failed, saying why in `why`.
    pub(super) async fn heard(&mut self, pair: &Pair, standby: bool, why: &mut String) -> Happened {
        match self.started(pair, standby).await {
            Ok(()) if standby => Happened::Standby,
            Ok(()) => Happened::Running,
            Err(failed) => (*why = failed, Happened::Failed).1,
        }
    }
}

/// The server is on the build of `pair`, said at the network's edge, as one started on it or one that took it in place:
/// its pair is kept, the build `verifying` says it's verifying or not, and it's told so, and an update reported. Gives
/// the record as it is then, and why the run before ended, which a start reports (`Reports::started`).
pub(super) async fn taken(here: &Here, reports: &Reports, server: &mut Server, pair: &Pair, verifying: bool) -> Result<(Record, Option<String>)> {
    let mut started = Started::default();
    let record = here.change(|record| started = record.started(pair, verifying))?;
    let from = started.from.clone().unwrap_or_default();
    if verifying {
        println!("The server is on the build {} now, from {from}.", pair.build);
    }
    here.prune(&record, &server.booted)?;
    tell(&mut server.child, &record.told(ServerDaemonStatus::Running)).await;
    if verifying {
        reports.update(&from, &pair.build, started.began.map(since), None, "took");
    }
    reports.tell_meanwhile();
    Ok((record, started.ended))
}

/// The server on `pair` didn't start, for `why`: it's reported, and a pair being verified is gone back from, and the
/// one before started in its place. One that isn't fails, for the system to start it again.
pub(super) async fn didnt_start(
    here: &Here,
    reports: &Reports,
    pair: &Pair,
    verifying: bool,
    launch: &Launch,
    spawned: Instant,
    why: String,
) -> Result<()> {
    let failed = format!("The server on {} didn't start: {why}", pair.build);
    let (mut ends, mut began) = (0, None);
    let was = here.change(|record| (ends, began) = record.didnt_start(&failed, &why, verifying, now()))?;
    if verifying {
        println!("{}", was.went_back.as_deref().unwrap_or_default());
    }
    let start = json!({"name": "one.server.start", "took": spawned.elapsed().as_secs_f64() * 1000.0, "error": failed,
        "attributes": {"one.server.build": pair.build}});
    reports.ended_unasked(start, ends, &failed);
    if verifying {
        let from = was.current.as_ref().map(|current| current.build.as_str()).unwrap_or_default();
        reports.update(from, &pair.build, began.map(since), Some(why), "went_back");
    }
    ensure!(verifying, failed);
    reports.client.close().await;
    Err(launch.again().await)
}

/// Reads what the server says, on its output and its errors, as it comes, whatever this is doing meanwhile: a
/// server whose output isn't read is held up once the pipe it writes to is full, 16 KB on a Mac, so each line it
/// logs holds up whatever logged it. Gives every line, to act on the messages (that it's running, that it's asked to
/// update) and to say why a build didn't start.
pub(super) fn listen(
    server: &mut Child,
    #[cfg(target_os = "linux")] relays: relay::Relays,
) -> Result<UnboundedReceiver<Heard>> {
    let (heard, said) = tokio::sync::mpsc::unbounded_channel();
    let mut errors = BufReader::new(server.stderr.take().context("the server's errors")?).lines();
    let heard_error = heard.clone();
    tokio::spawn(async move {
        while let Ok(Some(line)) = errors.next_line().await {
            eprintln!("{line}");
            let _ = heard_error.send(Heard { line, said: None });
        }
    });
    let mut lines = BufReader::new(server.stdout.take().context("the server's output")?).lines();
    tokio::spawn(async move {
        while let Ok(Some(line)) = lines.next_line().await {
            println!("{line}");
            let said = Said::read(&line);
            // What it says of the relay is done as it's said, whichever build says it and whatever waits on it.
            #[cfg(target_os = "linux")]
            if let Some(Said::Relay(run)) = &said {
                relays.said(run.clone()).await;
            }
            let _ = heard.send(Heard { said, line });
        }
    });
    Ok(said)
}

/// What the server does `doing`, given `START` to do it in.
pub(super) async fn within<T>(doing: &str, done: impl Future<Output = Result<T>>) -> Result<T> {
    timeout(START, done).await.unwrap_or_else(|_| bail!("it didn't {doing} within {} s", START.as_secs()))
}

/// Once the system asks this program to stop: SIGTERM, as systemd stops a program.
pub(super) async fn stopped() {
    #[cfg(unix)]
    if let Ok(mut terminate) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        terminate.recv().await;
        return;
    }
    std::future::pending::<()>().await
}

/// Tells the server `told`, a line of JSON: what it is, which it says to the network, or to say the latest builds
/// (`OneCore.Release`). A server that has stopped is told nothing, and needs telling nothing.
pub(super) async fn tell(server: &mut Child, told: &Told) {
    #[cfg(unix)]
    prefetch::told(server).await;
    if let Some(input) = server.stdin.as_mut() {
        let _ = input.write_all(format!("{told}\n").as_bytes()).await;
        let _ = input.flush().await;
    }
}

/// Stops a server that's running, once it's told `told`, by closing its input: it takes nothing new and answers what
/// it took already (`OneCore.Application`), and is killed if it hasn't stopped within `STOP`.
pub(super) async fn stop(server: &mut Child, told: &Told) -> Result<()> {
    tell(server, told).await;
    drop(server.stdin.take());
    if timeout(STOP, server.wait()).await.is_err() {
        server.kill().await?;
    }
    Ok(())
}

/// This program started again in its place, as the system started it, to run the pair the record says.
pub(super) fn again(program: &Path) -> anyhow::Error {
    #[cfg(unix)]
    return std::os::unix::process::CommandExt::exec(std::process::Command::new(program).args(["serve", "run"])).into();
    #[cfg(not(unix))]
    anyhow::anyhow!("A network's servers run on Linux, so nothing runs {} here.", program.display())
}
