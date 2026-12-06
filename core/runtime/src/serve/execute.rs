//! `execute`: a script of an agent's run by OpenCode's interpreter in an isolate of its own (`crate::codemode`). Each call
//! it makes comes back here and is run as whoever asked, exactly as their MCP call would be, its inputs checked against
//! the tool's, each as a task of its own that stopping aborts. It runs until its script is done, with no limit on its time
//! or its calls, as OpenCode's Core has it. It's cancelled, or its caller goes away, by its future being dropped (a task is
//! aborted, `tasks/cancel`), which stops its runner and aborts its calls. What it gives back says which of its calls finished and which
//! were cancelled (`codemode::run`, which holds its moves).
use super::{Principal, Server, search};
use crate::codemode::run::{Action, Event, Run};
use crate::codemode::runner::{Runner, Said};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::mpsc;
use futures::stream::{FuturesUnordered, StreamExt};
use futures::future::{AbortHandle, Abortable, BoxFuture, FutureExt};

impl Server {
    /// Runs `code` with the tools whoever asks has, as them: what it returned or what went wrong, with what it logged.
    pub(super) async fn execute(self: &Arc<Self>, code: &str, who: &Principal) -> Result<String, String> {
        let tools: Vec<Value> = self.scripted(who, &self.seen(who.subject.as_deref()).await);
        // An app's tool is tools.<app>.<tool>, in a namespace that says what the app is for.
        let namespaces: Map<String, Value> = {
            let apps = self.apps.read().unwrap();
            tools
                .iter()
                .filter_map(|t| t["_meta"]["app"].as_str())
                .filter_map(|app| {
                    let described = apps
                        .get(app)
                        .and_then(|a| self.app_skill(a))
                        .or_else(|| super::skills::core_skill(app))
                        .map(|(_, d)| d)
                        .unwrap_or_default();
                    Some((app.to_string(), Value::String(described)))
                })
                .collect()
        };
        let listed: Vec<Value> = tools
            .iter()
            .map(|t| sorted(json!({ "name": t["name"], "app": t["_meta"]["app"], "description": t["description"], "input": t["inputSchema"], "output": t["outputSchema"] })))
            .collect();
        let script = json!({ "code": code, "tools": listed, "namespaces": namespaces }).to_string();
        let running = self.code();
        let bundle = tokio::task::spawn_blocking(move || running.codemode().map(String::from)).await.map_err(|e| e.to_string())?.map_err(|e| format!("{e:#}"))?;

        let (tell, mut said) = mpsc::unbounded_channel();
        let runner = Runner::start(bundle, script, tell);
        let mut run = Run::new();
        // Each call a script made, run beside its others as a call of its own that stopping aborts.
        let mut calls = FuturesUnordered::new();
        let mut aborts: HashMap<u64, AbortHandle> = HashMap::new();
        loop {
            let event = tokio::select! {
                Some(said) = said.recv() => match said {
                    Said::Call(line) => Event::Call(line),
                    Said::Done(ok, text) => Event::Done(ok, text),
                    Said::Exit(why) => Event::Exit(why),
                },
                Some((id, ended)) = calls.next(), if !calls.is_empty() => {
                    aborts.remove(&id);
                    match ended {
                        Ok(Ok(answer)) => Event::Answered(id, answer),
                        Ok(Err(_)) => Event::Crashed(id, "its code panicked".into()),
                        Err(_) => Event::Aborted(id),
                    }
                },
                else => return Err("The script's run ended unexpectedly.".into()),
            };
            for action in run.step(event) {
                match action {
                    Action::Start(id, name, input) => {
                        let (handle, registration) = AbortHandle::new_pair();
                        aborts.insert(id, handle);
                        let call = std::panic::AssertUnwindSafe(self.script_call(name, input, who)).catch_unwind();
                        calls.push(Abortable::new(call, registration).map(move |ended| (id, ended)).boxed());
                    }
                    Action::Reply(answer) => runner.reply(answer.to_string()),
                    Action::StopRunner => runner.stop(),
                    Action::AbortCalls => aborts.values().for_each(AbortHandle::abort),
                    Action::Return(true, text) => return Ok(text),
                    Action::Return(false, text) => return Err(text),
                }
            }
        }
    }

    /// One call of a script, as MCP answers it: what it answered as JSON (`structuredContent`), or why it failed, which is
    /// what the script's call throws.
    /// Boxed, since it and `tools_call` call each other.
    fn script_call<'a>(self: &'a Arc<Self>, name: String, input: Value, who: &'a Principal) -> BoxFuture<'a, Value> {
        async move {
            let result = self.tools_call(&json!({ "name": name, "arguments": input }), who).await;
            if result["isError"] == true {
                json!({ "error": search::texts(&result["content"]) })
            } else {
                json!({ "ok": sorted(search::value(&result)) })
            }
        }
        .boxed()
    }
}

/// An object's keys in order, as a script has them, wherever they are in `value`. Its order isn't what a tool meant, and a
/// script that prints a signature or an answer reads the same whichever app wrote it.
fn sorted(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<(String, Value)> = map.into_iter().map(|(k, v)| (k, sorted(v))).collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            Value::Object(entries.into_iter().collect())
        }
        Value::Array(items) => Value::Array(items.into_iter().map(sorted).collect()),
        other => other,
    }
}
