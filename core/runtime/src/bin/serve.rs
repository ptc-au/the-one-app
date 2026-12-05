//! Serves the apps a network has deployed on the runtime, beside its other servers: `serve --work <folder>
//! --listen 127.0.0.1:<port> [--owners users/a,...] [--address https://...] [--development]
//! [--threads n] [--name <machine>] [--iroh <port>] [--servers <file>] [--runtime <folder> --ui <folder>]`. Each app is
//! built from the source the bucket keeps of it, with the bundler, the route lister and the UI library of a server
//! build, which are found beside the binary (`runtime/` is its folder and `ui/` is beside that) unless `--runtime` and
//! `--ui` say where they are. The network's bucket and
//! tokens come from the environment a server's env file gives (`BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`,
//! `TUNNEL_TOKEN`, and in a network being built `ONE_OUTSIDE`), as `tooling/network` writes them. It joins the network
//! as one of its servers, reached over iroh (at `--iroh`'s port, else any), and with `--servers` writes where, as a
//! client's `servers` file says it.
//!
//! On a person's device: `serve --device --home <ONE_HOME> --repo <checkout> --commit <rev> --apps a,b --work
//! <folder>` runs the apps' device functions for the servers its client reaches (`ONE_AS` in a network being built).
use anyhow::{Context, Result};
use runtime::database::bucket::S3Bucket;
use client::serve::Said;
use runtime::serve::daemon::Daemon;
use runtime::serve::presence::Lifecycle;
use runtime::serve::tunnel::Tunnel;
use runtime::serve::{Config, Server, switch};
use std::collections::HashMap;
use std::sync::Arc;

/// The threads it answers HTTP on.
const WORKERS: usize = 8;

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
        let beside = runtime::apps::Tools::beside(&exe);
        runtime::apps::Tools {
            bun: beside.bun,
            runtime: flag("runtime").map_or(beside.runtime, Into::into),
            ui: flag("ui").map_or(beside.ui, Into::into),
        }
        .install()?;
        for program in ["isolate", "convert"] {
            anyhow::ensure!(exe.with_file_name(program).is_file(), "{program} isn't beside serve");
        }
        let build = std::env::var("ONE_BUILD").context("ONE_BUILD says which build this is")?;
        println!("{}", Said::Checked { build });
        return Ok(());
    }
    client::set_build(concat!("runtime-", env!("CARGO_PKG_VERSION")));
    let threads = flag("threads").map(|t| t.parse()).transpose()?.unwrap_or(4);
    if flags.contains_key("device") {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
        let apps: Vec<String> = list("apps");
        let started = std::time::Instant::now();
        let _device = rt.block_on(runtime::serve::device::OnDevice::start(
            needed("repo")?.into(),
            &flag("commit").unwrap_or_else(|| "HEAD".into()),
            &apps,
            needed("work")?.into(),
            needed("home")?.into(),
            threads,
            None,
        ))?;
        eprintln!("READY device, {} apps in {:?}", apps.len(), started.elapsed());
        return rt.block_on(std::future::pending());
    }
    // Started by the program keeping a network's server running (`one serve run`), as it starts One Core's release:
    // what it says in the environment is what isn't given as a flag.
    let daemon = Daemon::from_env().map(Arc::new);
    let given = |name: &str, variable: &str| flag(name).or_else(|| daemon.as_ref().and(std::env::var(variable).ok()));
    let work: std::path::PathBuf = given("work", "ONE_SERVER_HOME").context("--work is needed")?.into();
    let bucket = Arc::new(S3Bucket::new(&env("BUCKET")?, &env("ACCESS_KEY_ID")?, &env("SECRET_ACCESS_KEY")?)?);
    let config = Config {
        tools: {
            let beside = runtime::apps::Tools::beside(&std::env::current_exe()?);
            runtime::apps::Tools {
                bun: beside.bun,
                runtime: flag("runtime").map_or(beside.runtime, Into::into),
                ui: flag("ui").map_or(beside.ui, Into::into),
            }
        },
        work: work.clone(),
        origin_token: std::env::var("TUNNEL_TOKEN").ok(),
        // A network being built has its person's commands say who they act as (`ONE_AS`), as One Core's config says.
        development: flags.contains_key("development") || (daemon.is_some() && std::env::var("ONE_AS").is_ok()),
        owners: list("owners"),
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
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
    if let Some(daemon) = &daemon {
        daemon.read(rt.handle().clone());
        let convert = std::env::current_exe()?.with_file_name("convert");
        // It builds the apps it converts as this server does, with the tools this server has.
        let mut args = vec![];
        for tool in ["runtime", "ui"] {
            args.extend(flag(tool).map(|path| (if tool == "ui" { "--ui" } else { "--runtime" }, path)));
        }
        // The edge and this server's key read the people's encrypted databases (`convert network`).
        if let Some(address) = &config.address {
            args.extend([("--address", address.clone()), ("--key", work.join("key").display().to_string())]);
        }
        rt.block_on(switch::converted(&bucket, daemon, &config.key, &convert, &work.join("convert"), &args))?;
    }
    let started = std::time::Instant::now();
    let server = rt.block_on(Server::start(config, rt.handle().clone()))?;
    eprintln!("loaded {} apps in {:?}", server.apps.read().unwrap().len(), started.elapsed());
    if let Some(daemon) = &daemon {
        rt.block_on(daemon.take_over());
    }
    let http = Arc::new(tiny_http::Server::http(&listen).map_err(|e| anyhow::anyhow!("listening at {listen}: {e}"))?);
    let address = rt.block_on(server.listen(flag("iroh").map(|p| p.parse()).transpose()?.unwrap_or(0)))?;
    if let Some(servers) = flag("servers") {
        std::fs::write(servers, serde_json::to_vec(&[address])?)?;
    }
    let Some(daemon) = daemon else { return server.serve(http, WORKERS) };
    let origin = http.server_addr().to_ip().map_or(0, |a| a.port());
    let tunnel = Tunnel::new(server.config.address.as_deref().unwrap_or_default(), origin, &work);
    let lifecycle = Lifecycle::new(server.clone(), daemon.clone(), tunnel)?;
    daemon.say(&Said::Running { key: server.config.key.clone(), switches: false });
    let reporting = rt.spawn(lifecycle.run());
    let serving = { let (server, http) = (server.clone(), http.clone()); std::thread::spawn(move || server.serve(http, WORKERS)) };
    // Its input closed, it stops: it leaves the network's tunnel and says so (`Lifecycle::run`), then takes nothing
    // new and finishes what it took.
    let mut stopping = daemon.stopping.subscribe();
    rt.block_on(async {
        let _ = stopping.wait_for(|stopping| *stopping).await;
        let _ = reporting.await;
    });
    // Each worker's `recv` is unblocked in turn.
    for _ in 0..WORKERS {
        http.unblock();
    }
    let _ = serving.join();
    Ok(())
}
