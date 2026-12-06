//! Serves the apps a network has deployed on the runtime, beside its other servers: `serve --work <folder>
//! --listen 127.0.0.1:<port> [--owners users/a,...] [--owner <name> [--apps <checkout>/apps]] [--address https://...]
//! [--development] [--threads n] [--name <machine>] [--iroh <port>] [--servers <file>] [--runtime <folder> --ui <folder>]`.
//! Given its first owner (`--owner`, or `ONE_FIRST_OWNER` as `one serve on --owner` gives it), a server sets a new
//! network up (`Server::set_up`), with the apps of the checkout `--apps` names in a network being built. Each app is
//! built from the source the bucket keeps of it, with the bundler, the route lister and the UI library of a server
//! build, which are found beside the binary (`runtime/` is its folder and `ui/` is beside that) unless `--runtime` and
//! `--ui` say where they are. The network's bucket and
//! tokens come from the environment a server's env file gives (`BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`,
//! `TUNNEL_TOKEN`, and in a network being built `ONE_OUTSIDE`), as `tooling/network` writes them. It joins the network
//! as one of its servers, reached over iroh (at `--iroh`'s port, else any), and with `--servers` writes where, as a
//! client's `servers` file says it.
//!
//! On a person's device: `serve --device --home <ONE_HOME>` runs the apps' device functions for the servers its client
//! reaches (`ONE_AS` in a network being built), as the One App does.
use anyhow::{Context, Result};
use runtime::database::bucket::S3Bucket;
use client::serve::Said;
use runtime::serve::daemon::Daemon;
use runtime::serve::presence::Lifecycle;
use runtime::serve::tunnel::Tunnel;
use runtime::serve::{Config, Server, code};
use std::collections::HashMap;
use std::sync::Arc;

fn main() -> Result<()> {
    let mut flags: HashMap<String, String> = HashMap::new();
    let mut args = std::env::args().skip(1);
    while let Some(flag) = args.next() {
        let name = flag.trim_start_matches("--").to_string();
        if matches!(name.as_str(), "development" | "device" | "check") {
            flags.insert(name, "true".into());
        } else {
            flags.insert(name, args.next().with_context(|| format!("{flag} takes a value"))?);
        }
    }
    let flag = |name: &str| flags.get(name).cloned();
    let needed = |name: &str| flag(name).with_context(|| format!("--{name} is needed"));
    let env = |name: &str| std::env::var(name).with_context(|| format!("{name} is needed in the environment"));
    let list = |name: &str| {
        flag(name).map(|v| v.split(',').filter(|s| !s.is_empty()).map(String::from).collect()).unwrap_or_default()
    };
    let outside = match std::env::var("ONE_OUTSIDE") {
        Ok(path) => {
            let read: serde_json::Value =
                std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
            read["rewrite"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_string()))
                .collect()
        }
        Err(_) => Default::default(),
    };
    // The program keeping servers running checks a build it took before it starts it (`Here::take`): its files are
    // here and its tools install, as One Core's release checks its own, and it says which build it is.
    if flags.contains_key("check") {
        let exe = std::env::current_exe()?;
        runtime::apps::Tools::given(&exe, flag("runtime").map(Into::into), flag("ui").map(Into::into)).install()?;
        anyhow::ensure!(exe.with_file_name("isolate").is_file(), "isolate isn't beside serve");
        let build = std::env::var("ONE_BUILD").context("ONE_BUILD says which build this is")?;
        println!("{}", Said::Checked { build });
        return Ok(());
    }
    client::set_build(concat!("runtime-", env!("CARGO_PKG_VERSION")));
    let threads = flag("threads").map(|t| t.parse()).transpose()?.unwrap_or(4);
    if flags.contains_key("device") {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
        rt.block_on(async {
            let home: std::path::PathBuf = needed("home")?.into();
            let device = runtime::serve::device::OnDevice::new(&home, threads, None)?;
            let client = client::Client::open(home, "runtime", vec![], vec![device.tools()]).await?;
            device.opened(client.clone());
            client.watch(true).await;
            eprintln!("READY device");
            anyhow::Ok(())
        })?;
        return rt.block_on(std::future::pending());
    }
    // Started by the program keeping a network's server running (`one serve run`), as it starts One Core's release:
    // what it says in the environment is what isn't given as a flag.
    let daemon = Daemon::from_env().map(Arc::new);
    let given = |name: &str, variable: &str| flag(name).or_else(|| daemon.as_ref().and(std::env::var(variable).ok()));
    let work: std::path::PathBuf = given("work", "ONE_SERVER_HOME").context("--work is needed")?.into();
    let bucket = Arc::new(S3Bucket::new(&env("BUCKET")?, &env("ACCESS_KEY_ID")?, &env("SECRET_ACCESS_KEY")?)?);
    let tools = runtime::apps::Tools::given(&std::env::current_exe()?, flag("runtime").map(Into::into), flag("ui").map(Into::into));
    let build = std::env::var("ONE_BUILD").unwrap_or_else(|_| concat!("runtime-", env!("CARGO_PKG_VERSION")).into());
    // Started by its program, it runs the newest code it took in place since that put this build in place.
    let code = if daemon.is_some() { code::started(&work, build, tools) } else { code::Code::booted(build, tools) };
    let config = Config {
        work: work.clone(),
        origin_token: std::env::var("TUNNEL_TOKEN").ok(),
        // A network being built has its person's commands say who they act as (`ONE_AS`), as One Core's config says.
        development: flags.contains_key("development") || (daemon.is_some() && std::env::var("ONE_AS").is_ok()),
        owners: list("owners"),
        first_owner: given("owner", "ONE_FIRST_OWNER").map(|name| format!("users/{name}")),
        apps: flag("apps").map(Into::into),
        address: given("address", "ONE_ADDRESS"),
        key: client::key(&work.join("key"))?.public().to_string(),
        bucket: bucket.clone(),
        prefix: flag("prefix").unwrap_or_else(|| "runtime/".into()),
        outside,
        name: given("name", "ONE_NAME").unwrap_or_else(|| "runtime".into()),
        threads,
        isolate: std::env::current_exe()?.with_file_name("isolate"),
    };
    // The key it answers by, which an owner puts on the network's list of servers (`one add_server --key`).
    eprintln!("server {}", config.key);
    let origin = std::env::var("ONE_ORIGIN_PORT").ok().filter(|_| daemon.is_some()).map_or("0".into(), |p| p);
    let listen = flag("listen").unwrap_or_else(|| format!("127.0.0.1:{}", if daemon.is_some() { origin } else { "4100".into() }));
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
    if let Some(daemon) = &daemon {
        daemon.read(rt.handle().clone());
    }
    let bind = || rt.block_on(tokio::net::TcpListener::bind(&listen)).with_context(|| format!("listening at {listen}"));
    // The network's Cloudflare server joins the network's tunnel before its apps load, where a server joins once it's
    // ready: its Durable Object starts it only where no other server is ready (`core/edge/server/decide.ts`), so no
    // call it takes from the tunnel is one another could have, and a call that reaches it waits in its listener's queue
    // until it serves. Joining at READY took cloudflared 1.5 to 2 s to register after (6 Dec, personal). A build
    // starting beside another, for an update, joins as it takes over.
    let early = if daemon.as_ref().is_some_and(|daemon| !daemon.standby()) && runtime::serve::presence::on_cloudflare() {
        let http = bind()?;
        let tunnel = Tunnel::new(config.address.as_deref().unwrap_or_default(), http.local_addr()?.port(), &work);
        // `takes` spawns cloudflared, which needs the runtime this thread is in only inside `block_on`.
        let _in = rt.enter();
        tunnel.takes(true);
        Some((http, tunnel))
    } else {
        None
    };
    let started = std::time::Instant::now();
    let server = rt.block_on(Server::start(config, code, rt.handle().clone()))?;
    eprintln!("loaded {} apps in {:?}", server.apps.read().unwrap().len(), started.elapsed());
    if let Some(daemon) = &daemon {
        rt.block_on(daemon.take_over());
    }
    server.reopen();
    let (http, joined) = match early {
        Some((http, tunnel)) => (http, Some(tunnel)),
        None => (bind()?, None),
    };
    let address = rt.block_on(server.listen(flag("iroh").map(|p| p.parse()).transpose()?.unwrap_or(0)))?;
    if let Some(servers) = flag("servers") {
        std::fs::write(servers, serde_json::to_vec(&[address])?)?;
    }
    let Some(daemon) = daemon else { return rt.block_on(server.serve(http, std::future::pending())) };
    let tunnel = match joined {
        Some(tunnel) => tunnel,
        None => Tunnel::new(server.config.address.as_deref().unwrap_or_default(), http.local_addr()?.port(), &work),
    };
    let lifecycle = Lifecycle::new(server.clone(), daemon.clone(), tunnel)?;
    #[cfg(target_os = "linux")]
    runtime::serve::watchdog::start(server.clone());
    daemon.say(&Said::Running { key: server.config.key.clone() });
    let reporting = rt.spawn(lifecycle.run());
    // Its input closed, it stops: it leaves the network's tunnel and says so (`Lifecycle::run`), then takes nothing
    // new and finishes what it took.
    let mut stopping = daemon.stopping.subscribe();
    let actors = server.actors.clone();
    let served = rt.block_on(server.serve(http, async move {
        let _ = stopping.wait_for(|stopping| *stopping).await;
        let _ = reporting.await;
    }));
    // Its next build takes its databases from the copies kept here, reading only what's newer in their logs, where
    // one killed left none and it restored each from its snapshot and every write since.
    actors.stop(true);
    served
}
