//! An untrusted app's own isolate, in its own OS process, behind the wall (bubblewrap): the runtime's sandbox child,
//! as the BEAM's is today. It shares no heap with trusted apps; the host talks to it in JSON lines on stdin and stdout:
//! `{"load": {"app", "entry", "files": {path: hex}}}`, `{"spawn": app}` (answered `{"pid"}`), `{"deliver": {"to",
//! "msg"}}`, and `{"settle": true}` (answered `{"outside": [...]}`, what its steps sent to the host).
use runtime::engine::{Engine, Options};
use serde_json::{Value, json};
use std::io::{BufRead, Write};

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).filter_map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    let mut e = Engine::new(Options::default())?;
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let cmd: Value = serde_json::from_str(&line?)?;
        let answer = if let Some(l) = cmd.get("load") {
            let files = l["files"].as_object().map(|f| f.iter().map(|(p, h)| (p.clone(), unhex(h.as_str().unwrap_or_default()))).collect()).unwrap_or_default();
            e.load(l["app"].as_str().unwrap_or_default(), &files, l["entry"].as_str().unwrap_or("main.ts")).map(|_| json!({"loaded": true}))
        } else if let Some(app) = cmd.get("spawn") {
            e.spawn(app.as_str().unwrap_or_default()).map(|pid| json!({"pid": pid}))
        } else if let Some(d) = cmd.get("deliver") {
            let msg = e.message(&d["msg"])?;
            e.deliver(d["to"].as_u64().unwrap_or_default(), msg);
            continue;
        } else if cmd.get("settle").is_some() {
            e.settle().await?;
            let sent: Vec<Vec<u8>> = std::mem::take(&mut e.outside);
            sent.iter().map(|m| e.decode(m)).collect::<anyhow::Result<Vec<_>>>().map(|o| json!({"outside": o}))
        } else {
            Ok(json!({"error": "no such command"}))
        };
        let answer = answer.unwrap_or_else(|err| json!({"error": err.to_string()}));
        writeln!(out, "{answer}")?;
        out.flush()?;
    }
    Ok(())
}
