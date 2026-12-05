//! Serves apps on the runtime beside a network's servers: `serve --repo <checkout> --commit <rev> --apps a,b,...
//! --work <folder> --listen 127.0.0.1:<port> [--elixir http://127.0.0.1:<origin>] [--owners users/a,...]
//! [--address https://...] [--vault vault.json] [--development] [--threads n]`. The network's bucket and tokens come from
//! the environment a server's env file gives (`BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `TUNNEL_TOKEN`, and in a
//! network being built `ONE_OUTSIDE`), as `tooling/network` writes them.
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
        if name == "development" {
            flags.insert(name, "true".into());
        } else {
            flags.insert(name, args.next().with_context(|| format!("{flag} takes a value"))?);
        }
    }
    let flag = |name: &str| flags.get(name).cloned();
    let needed = |name: &str| flag(name).with_context(|| format!("--{name} is needed"));
    let env = |name: &str| std::env::var(name).with_context(|| format!("{name} is needed in the environment"));
    let list = |name: &str| flag(name).map(|v| v.split(',').filter(|s| !s.is_empty()).map(String::from).collect()).unwrap_or_default();
    let outside = match std::env::var("ONE_OUTSIDE") {
        Ok(path) => {
            let read: serde_json::Value = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
            read["rewrite"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_string())).collect()
        }
        Err(_) => Default::default(),
    };
    let vault = match flag("vault") {
        Some(path) => serde_json::from_slice(&std::fs::read(&path).with_context(|| format!("reading {path}"))?)?,
        None => serde_json::Value::Null,
    };
    let bucket = Arc::new(S3Bucket::new(&env("BUCKET")?, &env("ACCESS_KEY_ID")?, &env("SECRET_ACCESS_KEY")?)?);
    let threads = flag("threads").map(|t| t.parse()).transpose()?.unwrap_or(4);
    let config = Config {
        repo: needed("repo")?.into(),
        commit: flag("commit").unwrap_or_else(|| "HEAD".into()),
        apps: list("apps"),
        work: needed("work")?.into(),
        origin_token: std::env::var("TUNNEL_TOKEN").ok(),
        development: flags.contains_key("development"),
        owners: list("owners"),
        address: flag("address"),
        key: flag("key").unwrap_or_else(|| "runtime".into()),
        bucket,
        prefix: flag("prefix").unwrap_or_else(|| "runtime/".into()),
        outside,
        vault,
        elixir: flag("elixir"),
        threads,
    };
    let listen = flag("listen").unwrap_or_else(|| "127.0.0.1:4100".into());
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
    let started = std::time::Instant::now();
    let server = rt.block_on(Server::start(config, rt.handle().clone()))?;
    eprintln!("loaded {} apps in {:?}", server.apps.read().unwrap().len(), started.elapsed());
    server.serve(&listen, 8)
}
