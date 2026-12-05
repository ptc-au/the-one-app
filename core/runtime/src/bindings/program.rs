//! `env.PROGRAM`: programs an app runs on the machine its code runs on, a server or a person's device. `output` runs one
//! as Deno's `Deno.Command(...).output()`: in its own process group, with the arguments, folder and environment given
//! and what's given on its standard input, and what it printed on each output once it's ended; it's stopped with its
//! call. `start` keeps one running past its call (`Programs`).
use std::collections::BTreeMap;
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Its exit code (-1 where a signal ended it), and what it printed on its standard output and error.
pub async fn output(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    env: &BTreeMap<String, String>,
    stdin: Option<bytes::Bytes>,
) -> Result<(i32, Vec<u8>, Vec<u8>), String> {
    let mut cmd = tokio::process::Command::new(command);
    cmd.args(args).envs(env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    let mut child = cmd.spawn().map_err(|e| format!("{command} didn't start: {e}"))?;
    let mut input = child.stdin.take().expect("piped");
    let writing = async move {
        if let Some(bytes) = stdin {
            let _ = input.write_all(&bytes).await;
        }
        drop(input);
    };
    let (_, out) = tokio::join!(writing, child.wait_with_output());
    let out = out.map_err(|e| e.to_string())?;
    Ok((out.status.code().unwrap_or(-1), out.stdout, out.stderr))
}

/// What a program `start`ed and still running printed and hasn't been read yet, at most this many pieces of it: past
/// that, the program waits to print more until it's read.
const UNREAD: usize = 256;
/// The most of what a running program printed on its standard error that's kept, its end, to say why it ended.
const MOST_ERROR: usize = 64 * 1024;

/// `env.PROGRAM.start`: the programs apps keep running past the call that starts them, by the app and the name it gives
/// (a bridge an app talks to on the person's own device, over its standard input and output or on the local port it's
/// given as `PORT`). Each runs until the app stops it, it ends, or the runtime does.
#[derive(Default)]
pub struct Programs(std::sync::Mutex<std::collections::HashMap<(String, String), Arc<Running>>>);

struct Running {
    pid: u32,
    port: u16,
    stdin: tokio::sync::Mutex<tokio::process::ChildStdin>,
    stdout: tokio::sync::Mutex<tokio::sync::mpsc::Receiver<bytes::Bytes>>,
    stderr: Arc<std::sync::Mutex<Vec<u8>>>,
    /// Its exit code once it's ended (-1 where a signal ended it).
    ended: tokio::sync::watch::Receiver<Option<i32>>,
    /// Stops it, when sent or dropped.
    _stop: tokio::sync::oneshot::Sender<()>,
}

impl Programs {
    /// The program `name` of `app`: started from `command` if it isn't running, or the one that is.
    pub fn start(
        &self,
        app: &str,
        name: &str,
        command: &str,
        args: &[String],
        cwd: Option<&str>,
        env: &BTreeMap<String, String>,
    ) -> Result<(u32, u16), String> {
        let mut running = self.0.lock().unwrap();
        let key = (app.to_string(), name.to_string());
        if let Some(was) = running.get(&key).filter(|r| r.ended.borrow().is_none()) {
            return Ok((was.pid, was.port));
        }
        let port =
            std::net::TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map_err(|e| e.to_string())?.port();
        let mut cmd = tokio::process::Command::new(command);
        cmd.args(args)
            .envs(env)
            .env("PORT", port.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        if let Some(cwd) = cwd {
            cmd.current_dir(cwd);
        }
        let mut child = cmd.spawn().map_err(|e| format!("{command} didn't start: {e}"))?;
        let pid = child.id().unwrap_or_default();
        let (stdin, mut out, mut err) = (
            child.stdin.take().expect("piped"),
            child.stdout.take().expect("piped"),
            child.stderr.take().expect("piped"),
        );
        let (printed, stdout) = tokio::sync::mpsc::channel(UNREAD);
        tokio::spawn(async move {
            let mut buf = vec![0; 64 * 1024];
            while let Ok(n @ 1..) = out.read(&mut buf).await {
                if printed.send(bytes::Bytes::copy_from_slice(&buf[..n])).await.is_err() {
                    break;
                }
            }
        });
        let stderr = Arc::new(std::sync::Mutex::new(Vec::new()));
        let kept = stderr.clone();
        let errors = tokio::spawn(async move {
            let mut buf = vec![0; 16 * 1024];
            while let Ok(n @ 1..) = err.read(&mut buf).await {
                let mut kept = kept.lock().unwrap();
                kept.extend_from_slice(&buf[..n]);
                let over = kept.len().saturating_sub(MOST_ERROR);
                kept.drain(..over);
            }
        });
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let (end, ended) = tokio::sync::watch::channel(None);
        tokio::spawn(async move {
            let code = tokio::select! {
                status = child.wait() => status.ok().and_then(|s| s.code()).unwrap_or(-1),
                _ = stopped => {
                    #[cfg(unix)]
                    // SAFETY: a signal to the process group this program made, by its number.
                    unsafe { libc::killpg(pid as i32, libc::SIGTERM) };
                    #[cfg(not(unix))]
                    let _ = child.start_kill();
                    child.wait().await.ok().and_then(|s| s.code()).unwrap_or(-1)
                }
            };
            let _ = errors.await;
            let _ = end.send(Some(code));
        });
        let program = Running { pid, port, stdin: stdin.into(), stdout: stdout.into(), stderr, ended, _stop: stop };
        running.insert(key, Arc::new(program));
        Ok((pid, port))
    }

    /// Stops the program `name` of `app`, if it runs.
    pub fn stop(&self, app: &str, name: &str) {
        self.0.lock().unwrap().remove(&(app.to_string(), name.to_string()));
    }

    /// Stops every program of `app`.
    pub fn stop_all(&self, app: &str) {
        self.0.lock().unwrap().retain(|(of, _), _| of != app);
    }

    fn running(&self, app: &str, name: &str) -> Result<Arc<Running>, String> {
        self.0
            .lock()
            .unwrap()
            .get(&(app.to_string(), name.to_string()))
            .cloned()
            .ok_or_else(|| format!("No program {name} was started"))
    }

    /// Gives `input` to the program `name`'s standard input.
    pub async fn write(&self, app: &str, name: &str, input: &[u8]) -> Result<(), String> {
        let program = self.running(app, name)?;
        let mut stdin = program.stdin.lock().await;
        stdin.write_all(input).await.and(stdin.flush().await).map_err(|e| format!("{name} isn't reading: {e}"))
    }

    /// What the program `name` printed on its standard output since it was last read, waiting for it to print
    /// something if it hasn't; and once it's ended and all it printed is read, its exit code and the end of what it
    /// printed on its standard error.
    pub async fn read(&self, app: &str, name: &str) -> Result<(Vec<u8>, Option<i32>, String), String> {
        let program = self.running(app, name)?;
        let mut stdout = program.stdout.lock().await;
        let mut printed = Vec::new();
        if let Some(first) = stdout.recv().await {
            printed.extend_from_slice(&first);
            while let Ok(more) = stdout.try_recv() {
                printed.extend_from_slice(&more);
            }
            return Ok((printed, None, String::new()));
        }
        let code = program.ended.clone().wait_for(Option::is_some).await.map(|c| *c).unwrap_or(Some(-1));
        let stderr = String::from_utf8_lossy(&program.stderr.lock().unwrap()).into_owned();
        Ok((printed, code, stderr))
    }

    /// Answers the `program.*` binding `call` makes: `program.output`, as `output` above, and the programs it keeps.
    pub async fn answer(&self, call: &crate::bindings::PlatformCall) -> crate::bindings::PlatformAnswer {
        let args = &call.args;
        let text = |k: &str| args[k].as_str().unwrap_or_default();
        let listed: Vec<String> =
            args["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(String::from)).collect();
        let env: BTreeMap<String, String> = args["env"]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
            .collect();
        let refused = |why: String| serde_json::json!({ "name": "RefusedError", "message": why }).to_string();
        Ok(match call.what.as_str() {
            "program.output" => {
                let (code, stdout, stderr) =
                    output(text("command"), &listed, args["cwd"].as_str(), &env, call.body.clone())
                        .await
                        .map_err(refused)?;
                let stderr = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, stderr);
                (serde_json::json!({ "code": code, "stderr": stderr }), Some(stdout.into()))
            }
            "program.start" => {
                let (pid, port) = self
                    .start(&call.app, text("name"), text("command"), &listed, args["cwd"].as_str(), &env)
                    .map_err(refused)?;
                (serde_json::json!({ "pid": pid, "port": port }), None)
            }
            "program.stop" => {
                self.stop(&call.app, text("name"));
                (serde_json::Value::Null, None)
            }
            "program.write" => {
                self.write(&call.app, text("name"), call.body.as_deref().unwrap_or_default()).await.map_err(refused)?;
                (serde_json::Value::Null, None)
            }
            "program.read" => {
                let (stdout, code, stderr) = self.read(&call.app, text("name")).await.map_err(refused)?;
                (serde_json::json!({ "code": code, "stderr": stderr }), Some(stdout.into()))
            }
            what => return Err(refused(format!("PROGRAM has no {what}"))),
        })
    }
}
