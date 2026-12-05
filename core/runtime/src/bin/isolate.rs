//! An untrusted app's own isolate, in its own OS process, started by its host (`runtime::untrusted`) behind the wall.
//! It shares no heap with trusted apps, and every binding but time, randomness and timers goes to the host over its
//! pipe, which does only what the app's permissions name. The protocol is in `src/untrusted.rs`.
use runtime::engine::{Engine, Forward, Got, Options};
use runtime::untrusted::unhex;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::Write;
use std::rc::Rc;
use tokio::sync::{mpsc, oneshot};

fn say(msg: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{msg}");
    let _ = out.flush();
}

/// Bindings asked of the host, waiting on its answer.
#[derive(Default)]
struct Host {
    next: std::cell::Cell<u64>,
    waiting: RefCell<HashMap<u64, oneshot::Sender<Got>>>,
}

struct Pipe(Rc<Host>);

impl Forward for Pipe {
    fn call(&self, app: String, name: String, args: Value) -> std::pin::Pin<Box<dyn Future<Output = Got>>> {
        let id = self.0.next.get() + 1;
        self.0.next.set(id);
        let (tx, rx) = oneshot::channel();
        self.0.waiting.borrow_mut().insert(id, tx);
        say(json!({ "binding": { "id": id, "app": app, "name": name, "args": args } }));
        Box::pin(async move { rx.await.unwrap_or_else(|_| Got::Failed("the host stopped".into())) })
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines() {
            let Ok(line) = line else { break };
            if let Ok(v) = serde_json::from_str(&line) {
                let _ = tx.send(v);
            }
        }
    });
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async move {
            let mut e = Engine::new(Options::default())?;
            let host = Rc::new(Host::default());
            e.host.borrow_mut().forward = Some(Rc::new(Pipe(host.clone())));
            let mut calls: HashMap<u64, u64> = HashMap::new();
            loop {
                let cmd = tokio::select! {
                    biased;
                    c = rx.recv() => match c { Some(c) => c, None => return Ok(()) },
                    r = std::future::poll_fn(|cx| match e.turn(cx, 256) {
                        Err(err) => std::task::Poll::Ready(Err(err)),
                        Ok(_) if !e.host.borrow().sched.queue.is_empty() => std::task::Poll::Ready(Ok(())),
                        Ok(_) => std::task::Poll::Pending,
                    }) => {
                        if let Err(err) = r {
                            if err.is::<runtime::engine::OutOfMemory>() {
                                e = e.restart()?;
                            } else {
                                eprintln!("isolate: {err}");
                            }
                        }
                        continue;
                    }
                };
                if let Some(l) = cmd.get("load") {
                    let files = l["files"].as_object().map(|f| f.iter().map(|(p, h)| (p.clone(), unhex(h.as_str().unwrap_or_default()))).collect()).unwrap_or_default();
                    let r = e
                        .load(l["app"].as_str().unwrap_or_default(), &files, l["entry"].as_str().unwrap_or("main.ts"))
                        .and_then(|code| e.describe(code));
                    match r {
                        Ok(described) => say(json!({ "loaded": null, "described": described })),
                        Err(err) => say(json!({ "loaded": err.to_string() })),
                    }
                } else if let Some(c) = cmd.get("call") {
                    let id = c["id"].as_u64().unwrap_or_default();
                    let app = e.host.borrow().apps.keys().next().cloned().unwrap_or_default();
                    let (task, answer) = e.call(&app, c["function"].as_str().unwrap_or_default(), &c["args"], c["subject"].as_str());
                    calls.insert(id, task);
                    tokio::task::spawn_local(async move {
                        let a = match answer.await {
                            Ok(Ok(b)) => json!({ "id": id, "ok": true, "value": serde_json::from_slice::<Value>(&b).unwrap_or_default() }),
                            Ok(Err(e)) => json!({ "id": id, "ok": false, "value": e }),
                            Err(_) => json!({ "id": id, "ok": false, "value": "stopped" }),
                        };
                        say(json!({ "answer": a }));
                    });
                } else if let Some(id) = cmd.get("kill").and_then(Value::as_u64) {
                    if let Some(task) = calls.remove(&id) {
                        e.kill(task)?;
                    }
                } else if let Some(g) = cmd.get("got") {
                    let got: Got = serde_json::from_value(g["got"].clone()).unwrap_or_else(|e| Got::Failed(e.to_string()));
                    if let Some(tx) = g["id"].as_u64().and_then(|id| host.waiting.borrow_mut().remove(&id)) {
                        let _ = tx.send(got);
                    }
                }
            }
        })
        .await
}
