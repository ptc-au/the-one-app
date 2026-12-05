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
use runtime::serve::{Config, Server};
use std::collections::HashMap;
use std::sync::Arc;

fn main() -> Result<()> {
    let mut flags: HashMap<String, String> = HashMap::new();
    let mut args = std::env::args().skip(1);
    while let Some(flag) = args.next() {
        let name = flag.trim_start_matches("--").to_string();
        if name == "development" || name == "device" {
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
    let bucket = Arc::new(S3Bucket::new(&env("BUCKET")?, &env("ACCESS_KEY_ID")?, &env("SECRET_ACCESS_KEY")?)?);
    let config = Config {
        tools: {
            let beside = runtime::apps::Tools::beside(&std::env::current_exe()?);
            runtime::apps::Tools {
                runtime: flag("runtime").map_or(beside.runtime, Into::into),
                ui: flag("ui").map_or(beside.ui, Into::into),
            }
        },
        work: needed("work")?.into(),
        origin_token: std::env::var("TUNNEL_TOKEN").ok(),
        development: flags.contains_key("development"),
        owners: list("owners"),
        address: flag("address"),
        key: client::key(&std::path::PathBuf::from(needed("work")?).join("key"))?.public().to_string(),
        bucket,
        prefix: flag("prefix").unwrap_or_else(|| "runtime/".into()),
        outside,
        name: flag("name").unwrap_or_else(|| "runtime".into()),
        threads,
        isolate: std::env::current_exe()?.with_file_name("isolate"),
    };
    // The key it answers by, which an owner puts on the network's list of servers (`one add_server --key`).
    eprintln!("server {}", config.key);
    let listen = flag("listen").unwrap_or_else(|| "127.0.0.1:4100".into());
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
    let started = std::time::Instant::now();
    let server = rt.block_on(Server::start(config, rt.handle().clone()))?;
    eprintln!("loaded {} apps in {:?}", server.apps.read().unwrap().len(), started.elapsed());
    let address = rt.block_on(server.listen(flag("iroh").map(|p| p.parse()).transpose()?.unwrap_or(0)))?;
    if let Some(servers) = flag("servers") {
        std::fs::write(servers, serde_json::to_vec(&[address])?)?;
    }
    server.serve(&listen, 8)
}
