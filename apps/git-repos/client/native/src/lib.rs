//! Git's remote helper for `one::` addresses (gitremote-helpers): git runs this program as `git-remote-one
//! <remote> <repo>` for `git clone one::users/alice/made/git-repos/notes`, and every fetch and push after. Where
//! a network's own program is `ptc` (`client::command`), they're `git-remote-ptc` and `ptc::`.
//!
//! It asks `git-repos_token` for the repo's Cloudflare Artifacts remote URL and a short-lived repo-scoped token
//! minted for whoever the network allows (Permissions):
//! - Editors on regular repos talk directly to Artifacts' Git endpoint via `git remote-http` with Bearer auth,
//!   notifying `git-repos_pushed` after a push so README descriptions and auto-deploys run.
//! - Viewers (read-only) and GitHub-synced repos stream clones/fetches directly from Artifacts' Git endpoint, and
//!   route `git-receive-pack` through `git-repos_git` so viewer pull requests (`refs/pull/<name>`) and GitHub
//!   pre-receive validation still work.

use std::convert::Infallible;
use std::net::Ipv4Addr;
use std::path::Path;
use std::process::{ExitCode, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::{env, fs};

use anyhow::{Context, Result, bail};
use data_encoding::BASE64;
use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::{Request, Response, StatusCode};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use client::Client;

/// The program git runs for this command's addresses, which is this one by another name.
pub fn helper_name() -> String {
    format!("git-remote-{}", client::command())
}

/// Larger than this, what git sends to `git-repos_git` goes through the bucket.
const INLINE: usize = 4 << 20;

/// Repo access returned by `git-repos_token`.
struct Access {
    repo: String,
    remote: String,
    token: String,
    direct: bool,
}

async fn call_tool(client: &Client, tool: &str, args: Value) -> Result<Value> {
    let request = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                         "params": {"name": tool, "arguments": args}});
    let response = client.ask(request.to_string().as_bytes()).await?;
    let response: Value = serde_json::from_slice(&response)?;
    if let Some(why) = response["error"]["message"].as_str() {
        bail!("{why}");
    }
    let result = &response["result"];
    if result["isError"] == true {
        let why = result["content"][0]["text"].as_str().unwrap_or("refused");
        bail!("{why}");
    }
    Ok(result.clone())
}

async fn mint_token(client: &Client, repo: &str) -> Result<Access> {
    let result = call_tool(client, "git-repos_token", json!({"repo": repo})).await?;
    let text = result["content"][0]["text"].as_str().context("git-repos_token returned no text")?;
    let parsed: Value = serde_json::from_str(text)?;
    Ok(Access {
        repo: parsed["repo"].as_str().context("missing repo")?.to_owned(),
        remote: parsed["remote"].as_str().context("missing remote")?.to_owned(),
        token: parsed["token"].as_str().context("missing token")?.to_owned(),
        direct: parsed["direct"].as_bool().unwrap_or(false),
    })
}

/// Runs as git's remote helper on `client`, with what git gave it: the remote's name and the repo.
pub async fn helper(client: Arc<Client>, args: &[String]) -> Result<ExitCode> {
    let [remote, repo] = args else {
        bail!("{} is run by git, for addresses like {}::users/alice/made/git-repos/notes", helper_name(), client::command())
    };
    let repo = repo.trim_start_matches(&format!("{}::", client::command())).trim_matches('/').to_owned();
    let access = match mint_token(&client, &repo).await {
        Ok(access) => access,
        Err(why) => {
            eprintln!("{why:#}");
            client.close().await;
            return Ok(ExitCode::from(128));
        }
    };

    let code = if access.direct {
        run_direct(&client, remote, &access).await?
    } else {
        run_proxied(&client, remote, &access).await?
    };
    client.close().await;
    Ok(ExitCode::from(code))
}

/// Runs `git remote-http` directly against the repo's Cloudflare Artifacts Git endpoint using its Bearer token.
async fn run_direct(client: &Client, remote: &str, access: &Access) -> Result<u8> {
    let count: usize = env::var("GIT_CONFIG_COUNT").ok().and_then(|c| c.parse().ok()).unwrap_or(0);
    let mut child = tokio::process::Command::new("git")
        .args(["remote-http", remote, &access.remote])
        .stdin(Stdio::piped())
        .env("GIT_CONFIG_COUNT", (count + 1).to_string())
        .env(format!("GIT_CONFIG_KEY_{count}"), "http.extraHeader")
        .env(format!("GIT_CONFIG_VALUE_{count}"), format!("Authorization: Bearer {}", access.token))
        .env("GIT_NO_LAZY_FETCH", "1")
        .spawn()
        .context("couldn't run git's HTTP transport")?;

    let pushed = Arc::new(AtomicBool::new(false));
    let pushed_flag = pushed.clone();
    let mut child_stdin = child.stdin.take().context("child stdin missing")?;
    let pump = tokio::spawn(async move {
        let mut stdin = tokio::io::stdin();
        let mut buf = [0u8; 16384];
        let mut head = Vec::new();
        while let Ok(n) = stdin.read(&mut buf).await {
            if n == 0 {
                break;
            }
            if !pushed_flag.load(Ordering::Relaxed) && head.len() < 4096 {
                let take = (4096 - head.len()).min(n);
                head.extend_from_slice(&buf[..take]);
                let text = String::from_utf8_lossy(&head);
                if text.lines().any(|l| {
                    l == "list for-push"
                        || l.starts_with("push ")
                        || l == "connect git-receive-pack"
                        || l == "stateless-connect git-receive-pack"
                }) {
                    pushed_flag.store(true, Ordering::Relaxed);
                }
            }
            if child_stdin.write_all(&buf[..n]).await.is_err() {
                break;
            }
            let _ = child_stdin.flush().await;
        }
        let _ = child_stdin.shutdown().await;
    });

    let status = child.wait().await.context("git remote-http failed")?;
    pump.abort();
    if status.success() && pushed.load(Ordering::Relaxed) {
        if let Ok(res) = call_tool(client, "git-repos_pushed", json!({"repo": access.repo})).await {
            if let Some(text) = res["content"][0]["text"].as_str() {
                if let Ok(parsed) = serde_json::from_str::<Value>(text) {
                    if let Some(lines) = parsed["said"].as_array() {
                        for line in lines.iter().filter_map(Value::as_str) {
                            eprintln!("remote: {line}");
                        }
                    }
                }
            }
        }
    }
    Ok(status.code().unwrap_or(128).clamp(0, 255) as u8)
}

/// Runs `git remote-http` through a localhost shim that streams fetches directly from Artifacts and sends pushes to `git-repos_git`.
async fn run_proxied(client: &Arc<Client>, remote: &str, access: &Access) -> Result<u8> {
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let port = listener.local_addr()?.port();
    let secret = iroh::SecretKey::generate().public().to_string();
    let carried = Arc::new(Carried {
        client: client.clone(),
        repo: access.repo.clone(),
        remote: access.remote.clone(),
        token: access.token.clone(),
        secret: secret.clone(),
    });
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let carried = carried.clone();
            let serve = hyper::service::service_fn(move |request| {
                let carried = carried.clone();
                async move { Ok::<_, Infallible>(carried.serve(request).await) }
            });
            tokio::spawn(
                hyper::server::conn::http1::Builder::new()
                    .serve_connection(hyper_util::rt::TokioIo::new(stream), serve),
            );
        }
    });
    let count: usize = env::var("GIT_CONFIG_COUNT").ok().and_then(|count| count.parse().ok()).unwrap_or(0);
    let status = tokio::process::Command::new("git")
        .args(["remote-http", remote, &format!("http://127.0.0.1:{port}/{}", access.repo)])
        .env("GIT_CONFIG_COUNT", (count + 2).to_string())
        .env(format!("GIT_CONFIG_KEY_{count}"), "http.extraHeader")
        .env(format!("GIT_CONFIG_VALUE_{count}"), format!("One-Secret: {secret}"))
        .env(format!("GIT_CONFIG_KEY_{}", count + 1), "http.proxy")
        .env(format!("GIT_CONFIG_VALUE_{}", count + 1), "")
        .env("GIT_NO_LAZY_FETCH", "1")
        .status()
        .await
        .context("couldn't run git's HTTP transport")?;
    Ok(status.code().unwrap_or(128).clamp(0, 255) as u8)
}

/// Puts `git-remote-one` beside `one` where `one` is found on the PATH, so git finds it (`git-remote-ptc` beside
/// `ptc`): the same program, which knows it's the helper by the name it's run as.
pub fn beside() {
    let Ok(me) = env::current_exe().and_then(fs::canonicalize) else { return };
    let Some(path) = env::var_os("PATH") else { return };
    let program = |name: &str| format!("{name}{}", env::consts::EXE_SUFFIX);
    for folder in env::split_paths(&path) {
        let one = folder.join(program(client::command()));
        if fs::canonicalize(&one).is_ok_and(|found| found == me) {
            link(&one, &folder.join(program(&helper_name())));
            return;
        }
    }
}

#[cfg(unix)]
fn link(_one: &Path, helper: &Path) {
    if fs::symlink_metadata(helper).is_err() {
        let _ = std::os::unix::fs::symlink(Path::new(client::command()), helper);
    }
}

#[cfg(windows)]
fn link(one: &Path, helper: &Path) {
    let same = match (fs::metadata(one), fs::metadata(helper)) {
        (Ok(one), Ok(helper)) => one.len() == helper.len() && one.modified().ok() == helper.modified().ok(),
        _ => false,
    };
    if !same && (fs::remove_file(helper).is_ok() || !helper.exists()) {
        let _ = fs::hard_link(one, helper);
    }
}

struct Carried {
    client: Arc<Client>,
    repo: String,
    remote: String,
    token: String,
    secret: String,
}

impl Carried {
    async fn serve(&self, request: Request<Incoming>) -> Response<Full<Bytes>> {
        match self.carry(request).await {
            Ok((kind, body)) => Response::builder()
                .header("content-type", kind)
                .header("cache-control", "no-cache")
                .body(Full::new(body.into())),
            Err((status, why)) => {
                eprintln!("{why:#}");
                Response::builder().status(status).body(Full::new(Bytes::new()))
            }
        }
        .expect("a response is made of what was given")
    }

    async fn carry(&self, request: Request<Incoming>) -> Result<(String, Vec<u8>), (StatusCode, anyhow::Error)> {
        let header = |name: &str| request.headers().get(name).and_then(|value| value.to_str().ok()).map(str::to_owned);
        if header("one-secret").as_deref() != Some(&self.secret) {
            return Err((StatusCode::FORBIDDEN, anyhow::anyhow!("This is for the git this ran.")));
        }
        let wanted = request.uri().path_and_query().map(|path| path.as_str()).unwrap_or_default();
        let Some(path) = wanted.strip_prefix(&format!("/{}/", self.repo)).map(str::to_owned) else {
            return Err((StatusCode::NOT_FOUND, anyhow::anyhow!("{wanted} isn't this repo's")));
        };
        let gone = |error: anyhow::Error| (StatusCode::BAD_GATEWAY, error);
        let protocol = header("git-protocol");
        let encoding = header("content-encoding");
        let is_post = request.method() == hyper::Method::POST;
        let body = request.into_body().collect().await.map_err(|error| gone(error.into()))?.to_bytes();

        // Clones and fetches go straight to Cloudflare Artifacts' Git endpoint with the read token.
        let is_read = path == "info/refs?service=git-upload-pack" || path == "git-upload-pack";
        if is_read {
            let web = client::web().map_err(gone)?;
            let url = format!("{}/{path}", self.remote);
            let mut req = if is_post { web.post(&url).body(body) } else { web.get(&url) };
            req = req.header("authorization", format!("Bearer {}", self.token));
            if let Some(p) = protocol {
                req = req.header("git-protocol", p);
            }
            if let Some(e) = encoding {
                req = req.header("content-encoding", e);
            }
            if is_post {
                req = req.header("content-type", "application/x-git-upload-pack-request");
            }
            let resp = req.send().await.map_err(|e| gone(e.into()))?;
            if !resp.status().is_success() {
                let status = resp.status();
                let msg = resp.text().await.unwrap_or_default();
                return Err((StatusCode::BAD_GATEWAY, anyhow::anyhow!("Artifacts answered {status}: {msg}")));
            }
            let kind = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream")
                .to_owned();
            let bytes = resp.bytes().await.map_err(|e| gone(e.into()))?;
            return Ok((kind, bytes.to_vec()));
        }

        // Pushes transit `git-repos_git` for viewer PR rules and GitHub Sync pre-receive checks.
        let mut inputs = json!({"repo": self.repo, "path": path});
        if let Some(p) = protocol {
            inputs["protocol"] = json!(p);
        }
        if let Some(e) = encoding {
            inputs["encoding"] = json!(e);
        }
        if body.len() > INLINE {
            inputs["upload"] = json!(self.client.upload("git-repos", body.to_vec()).await.map_err(gone)?);
        } else if !body.is_empty() {
            inputs["body"] = json!(BASE64.encode(&body));
        }
        let result = call_tool(&self.client, "git-repos_git", inputs).await.map_err(|e| (StatusCode::FORBIDDEN, e))?;
        let part = &result["content"][0];
        match part["type"].as_str() {
            Some("resource") => {
                let kind = part["resource"]["mimeType"].as_str().unwrap_or("application/octet-stream").to_owned();
                let body = BASE64.decode(part["resource"]["blob"].as_str().unwrap_or_default().as_bytes());
                Ok((kind, body.map_err(|error| gone(error.into()))?))
            }
            Some("resource_link") => {
                let kind = part["mimeType"].as_str().unwrap_or("application/octet-stream").to_owned();
                let link = part["uri"].as_str().unwrap_or_default();
                let fetched = async {
                    client::web()?
                        .get(link)
                        .send()
                        .await?
                        .error_for_status()?
                        .bytes()
                        .await
                        .map_err(anyhow::Error::from)
                };
                Ok((kind, fetched.await.map_err(gone)?.to_vec()))
            }
            _ => Err(gone(anyhow::anyhow!("the server's answer isn't git's"))),
        }
    }
}
