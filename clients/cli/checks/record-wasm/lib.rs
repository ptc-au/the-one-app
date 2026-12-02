//! `one serve`'s record and its step functions, as they are (`#[path]`), for `core/edge/checks/update.ts` to run in
//! WebAssembly. The check writes a request as JSON at what `alloc` gives, `step` changes the record as it says, and
//! gives where its answer is, as JSON: the record changed, what the step gave, and what the server then says of itself.
//! `client::serve` is the client crate's own file, the protocol `record.rs` speaks, so this builds without the rest of
//! that crate (iroh, tokio), which doesn't build for WebAssembly.

extern crate self as client;

#[path = "../../../../core/client/src/serve.rs"]
pub mod serve;
#[path = "../../src/serving/record.rs"]
// Taking over beside the running build has its own check, `checks/takeover.rs`.
#[allow(dead_code)]
mod record;

use record::{Pair, Record};
use serde::Deserialize;
use serde_json::{Map, Value, json};

/// A step: the record it's taken on, the time, and what happened, each the function of `record.rs` it calls.
#[derive(Deserialize)]
struct Request {
    record: Record,
    now: u64,
    #[serde(flatten)]
    step: Step,
}

#[derive(Deserialize)]
#[serde(tag = "step", rename_all = "snake_case")]
enum Step {
    Begun { subject: String },
    Started { verifying: bool },
    DidntStart { why: String, verifying: bool },
    EndedUnasked { why: String },
    Prepare,
    Latest { builds: Map<String, Value> },
    Checked,
    Stayed { why: String },
    Go,
    /// Changes nothing: what the server says of itself again, as it passes its liveness check.
    Status,
}

/// `len` bytes for the request, which `step` frees.
#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::leak(vec![0u8; len].into_boxed_slice()).as_mut_ptr()
}

/// Frees an answer `step` gave.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(at: *mut u8, len: usize) {
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(at, len)) });
}

/// Takes the step the JSON at `at` says, and gives where its answer is, and how long, as `at << 32 | len`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn step(at: *mut u8, len: usize) -> u64 {
    let request = unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(at, len)) };
    let Request { mut record, now, step } = serde_json::from_slice(&request).expect("a step's request");
    let pair = |pair: Option<Pair>| pair.map(|Pair { build, program }| json!({"build": build, "program": program}));
    let gave = match step {
        Step::Begun { subject } => json!(record.begun(subject)),
        Step::Started { verifying } => {
            let started = record.pair().expect("a pair to start");
            let started = record.started(&started, verifying);
            json!({"ended": started.ended, "began": started.began, "from": started.from})
        }
        Step::DidntStart { why, verifying } => json!(record.didnt_start(&format!("didn't start: {why}"), &why, verifying, now)),
        Step::EndedUnasked { why } => json!(record.ended_unasked(&why, now)),
        Step::Prepare => json!(record.prepare()),
        Step::Latest { builds } => pair(record.latest(&builds)).into(),
        Step::Checked => json!(record.checked()),
        Step::Stayed { why } => pair(record.stayed(&why)).into(),
        Step::Go => pair(record.go(now)).into(),
        Step::Status => Value::Null,
    };
    let status = record.status(serve::ServerDaemonStatus::Running, format!("{}/wasm32", record::PROGRAM));
    let answer = serde_json::to_vec(&json!({"record": record, "gave": gave, "status": status})).expect("an answer");
    let answer = Box::leak(answer.into_boxed_slice());
    ((answer.as_mut_ptr() as u64) << 32) | answer.len() as u64
}
