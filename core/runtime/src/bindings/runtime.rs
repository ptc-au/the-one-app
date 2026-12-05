//! `env.RUNTIME`: the runtime's own view of its calls, as observer_cli, Logger and `recon_trace` were of the BEAM's.
//! The engine tells it each call as it's queued, starts and ends, and what the call says to `console`; it keeps only
//! what a follow or a trace someone started asks for, and each thread's calls in flight.
use crate::scheduler::Task;
use deno_core::{OpState, op2};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Notify;

/// A call in flight: the thread whose isolate runs it, and what it is.
struct Seen {
    thread: String,
    app: String,
    subject: Option<String>,
    function: String,
    running: bool,
}

/// What a follower hears of an app's calls for a subject (`follow`).
struct Follow {
    app: String,
    subject: String,
    follower: String,
    until: u128,
    left: usize,
    lines: Vec<String>,
    ended: Option<String>,
}

/// The one trace on this server (`trace`).
struct Trace {
    app: String,
    subject: String,
    function: Option<String>,
    left: u32,
    calls: u32,
    lines: Vec<String>,
    ended: Option<String>,
    /// Each traced call in flight, by its task.
    running: HashMap<Task, String>,
}

#[derive(Default)]
struct State {
    /// Each runtime thread's id in the OS, by its name, for its CPU time.
    threads: HashMap<String, u32>,
    calls: HashMap<Task, Seen>,
    follows: Vec<Follow>,
    trace: Option<Trace>,
}

#[derive(Default)]
pub struct Observe {
    state: Mutex<State>,
    said: Notify,
}

fn now() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
}

fn iso(ms: u128) -> String {
    let secs = (ms / 1000) as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Days since 1970 as a date (Howard Hinnant's civil_from_days).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3600, rem % 3600 / 60, rem % 60, ms % 1000)
}

fn thread() -> String {
    std::thread::current().name().unwrap_or_default().to_string()
}

/// Milliseconds of CPU a thread has used, by its id in the OS (Linux's `schedstat`); 0 where there's none.
fn cpu(tid: u32) -> u64 {
    std::fs::read_to_string(format!("/proc/self/task/{tid}/schedstat"))
        .ok()
        .and_then(|s| s.split_whitespace().next()?.parse::<u64>().ok())
        .map_or(0, |ns| ns / 1_000_000)
}

impl Observe {
    /// The thread an isolate runs on started.
    pub fn thread_started(&self) {
        let tid = std::fs::read_link("/proc/thread-self")
            .ok()
            .and_then(|p| p.file_name()?.to_str()?.parse().ok())
            .unwrap_or(0);
        self.state.lock().unwrap().threads.insert(thread(), tid);
    }

    /// A call was queued on this thread.
    pub fn queued(&self, task: Task, app: &str, subject: Option<&str>, function: &str) {
        let seen = Seen {
            thread: thread(),
            app: app.into(),
            subject: subject.map(Into::into),
            function: function.into(),
            running: false,
        };
        self.state.lock().unwrap().calls.insert(task, seen);
    }

    /// Whether a call that starts now is traced: if so, `args` gives what it was called with, as JSON.
    pub fn started(&self, task: Task, args: impl FnOnce() -> String) {
        let mut s = self.state.lock().unwrap();
        let Some(seen) = s.calls.get_mut(&task) else { return };
        seen.running = true;
        let (app, subject, function) = (seen.app.clone(), seen.subject.clone(), seen.function.clone());
        let Some(t) = s.trace.as_mut().filter(|t| t.ended.is_none()) else { return };
        if t.app != app || subject.as_deref() != Some(&t.subject) || t.function.as_ref().is_some_and(|f| *f != function)
        {
            return;
        }
        let line = format!("{} {function}({})", iso(now()), args());
        t.lines.push(line);
        t.running.insert(task, function);
    }

    /// A call ended: what it answered, as JSON, or why it failed, which a trace of it is given.
    pub fn ended(&self, task: Task, answer: impl FnOnce() -> Result<String, String>) {
        let mut s = self.state.lock().unwrap();
        s.calls.remove(&task);
        let Some(t) = s.trace.as_mut() else { return };
        let Some(function) = t.running.remove(&task) else { return };
        let line = match answer() {
            Ok(v) => format!("{} {function} returned {v}", iso(now())),
            Err(why) => format!("{} {function} threw {why}", iso(now())),
        };
        t.lines.push(line);
        t.calls += 1;
        t.left = t.left.saturating_sub(1);
        if t.left == 0 && t.ended.is_none() {
            t.ended = Some("it ran for as many calls as it was to".into());
        }
        drop(s);
        self.said.notify_waiters();
    }

    /// What a call said to `console`, at `level` (0 debug, 1 info, 2 warning, 3 error), which whoever follows its app
    /// for its subject hears.
    pub fn said(&self, task: Option<Task>, level: u32, text: &str) {
        let mut s = self.state.lock().unwrap();
        let Some(seen) = task.and_then(|t| s.calls.get(&t)) else { return };
        let (app, subject) = (seen.app.clone(), seen.subject.clone());
        let level = ["debug", "info", "warning", "error"].get(level as usize).copied().unwrap_or("info");
        let at = now();
        let mut heard = false;
        for f in
            s.follows.iter_mut().filter(|f| f.ended.is_none() && f.app == app && subject.as_deref() == Some(&f.subject))
        {
            if at > f.until {
                f.ended = Some("it followed for as long as it was to".into());
                continue;
            }
            f.lines.push(format!("{} [{level}] {text}", iso(at)));
            f.left -= 1;
            if f.left == 0 {
                f.ended = Some("it heard as many lines as it was to".into());
            }
            heard = true;
        }
        drop(s);
        if heard {
            self.said.notify_waiters();
        }
    }

    /// `env.RUNTIME.isolates`: each thread's isolate running the app's calls for `subject`, the top by `sort`, given
    /// each isolate's heap (used bytes, by the thread's number) and the databases held.
    pub fn isolates(
        &self,
        app: &str,
        subject: &str,
        sort: &str,
        top: usize,
        heaps: &[(usize, usize)],
        databases: Vec<Value>,
    ) -> Value {
        let s = self.state.lock().unwrap();
        let mut isolates: Vec<Value> = s
            .threads
            .iter()
            .filter_map(|(name, tid)| {
                let mine: Vec<&Seen> = s
                    .calls
                    .values()
                    .filter(|c| c.thread == *name && c.app == app && c.subject.as_deref() == Some(subject))
                    .collect();
                if mine.is_empty() {
                    return None;
                }
                let number: usize = name.rsplit('-').next()?.parse().ok()?;
                let current = mine.iter().find(|c| c.running).map(|c| format!("server/index.ts.{}", c.function));
                Some(json!({
                    "id": name,
                    "name": Value::Null,
                    "memory": heaps.get(number).map_or(0, |h| h.0),
                    "cpu": cpu(*tid),
                    "calls": mine.iter().filter(|c| c.running).count(),
                    "queued": mine.iter().filter(|c| !c.running).count(),
                    "current_function": current,
                }))
            })
            .collect();
        let key = match sort {
            "cpu" => "cpu",
            "queued" => "queued",
            _ => "memory",
        };
        isolates.sort_by_key(|i| std::cmp::Reverse(i[key].as_u64().unwrap_or(0)));
        let count = isolates.len();
        isolates.truncate(top);
        json!({ "count": count, "isolates": isolates, "databases": databases })
    }

    /// `env.RUNTIME.follow`: starts following, or answers what was said since the last call, waiting up to `wait`
    /// seconds for a first line.
    pub async fn follow(
        &self,
        app: &str,
        subject: &str,
        follower: &str,
        minutes: u64,
        lines: usize,
        wait: u64,
        stop: bool,
    ) -> Value {
        let find = |f: &Follow| f.app == app && f.subject == subject && f.follower == follower;
        {
            let mut s = self.state.lock().unwrap();
            if stop {
                let mut f = s.follows.iter().position(find).map(|i| s.follows.remove(i));
                let heard = f.as_mut().map(|f| std::mem::take(&mut f.lines)).unwrap_or_default();
                return json!({ "lines": heard, "ended": "you stopped it", "until": Value::Null });
            }
            if !s.follows.iter().any(find) {
                let until = now() + u128::from(minutes) * 60_000;
                let follow = Follow {
                    app: app.into(),
                    subject: subject.into(),
                    follower: follower.into(),
                    until,
                    left: lines,
                    lines: vec![],
                    ended: None,
                };
                s.follows.push(follow);
            }
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(wait);
        loop {
            let said = self.said.notified();
            {
                let mut s = self.state.lock().unwrap();
                let i = s.follows.iter().position(find).expect("it was started");
                let f = &mut s.follows[i];
                if f.ended.is_none() && now() > f.until {
                    f.ended = Some("it followed for as long as it was to".into());
                }
                if !f.lines.is_empty() || f.ended.is_some() || tokio::time::Instant::now() >= deadline {
                    let heard = std::mem::take(&mut f.lines);
                    let (ended, until) = (f.ended.clone(), f.until);
                    if ended.is_some() {
                        s.follows.remove(i);
                    }
                    let until = if ended.is_some() { Value::Null } else { json!(iso(until)) };
                    return json!({ "lines": heard, "ended": ended, "until": until });
                }
            }
            let _ = tokio::time::timeout_at(deadline, said).await;
        }
    }

    /// `env.RUNTIME.trace`: traces the app's calls of `function` (or all) for `subject`, until it has seen `calls` of
    /// them or `seconds` went by, and answers what each was called with and gave. One trace at a time.
    pub async fn trace(
        &self,
        app: &str,
        subject: &str,
        function: Option<&str>,
        calls: u32,
        seconds: u64,
    ) -> Result<Value, String> {
        {
            let mut s = self.state.lock().unwrap();
            if s.trace.as_ref().is_some_and(|t| t.ended.is_none()) {
                return Err("A trace already runs on this server: one at a time".into());
            }
            s.trace = Some(Trace {
                app: app.into(),
                subject: subject.into(),
                function: function.map(Into::into),
                left: calls,
                calls: 0,
                lines: vec![],
                ended: None,
                running: HashMap::new(),
            });
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(seconds);
        loop {
            let said = self.said.notified();
            let done = self.state.lock().unwrap().trace.as_ref().is_some_and(|t| t.ended.is_some());
            if done || tokio::time::Instant::now() >= deadline {
                break;
            }
            let _ = tokio::time::timeout_at(deadline, said).await;
        }
        let mut t = self.state.lock().unwrap().trace.take().expect("it was started");
        let ended = t.ended.take().unwrap_or_else(|| "it ran for as long as it was to".into());
        Ok(json!({ "lines": t.lines, "calls": t.calls, "ended": ended }))
    }
}

/// What the call running now says to `console`: printed as before, and heard by whoever follows its app.
#[op2(fast)]
pub fn op_console(state: &mut OpState, #[number] task: u64, level: u32, #[string] text: &str) {
    let host = super::host(state);
    if let Some(observe) = host.borrow().observe.as_ref() {
        observe.said((task != 0).then_some(task), level, text.trim_end());
    }
    if level > 1 {
        eprint!("{text}");
    } else {
        print!("{text}");
    }
}
