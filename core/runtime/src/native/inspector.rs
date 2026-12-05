//! `env.INSPECTOR`: the renderer's inspector protocol for this device's native windows (`clients/app/renderer/src/inspect.rs`).
//! The windows are the One App's own, drawn by its process, so the program that has them gives `Windows`, and this
//! turns an op into the protocol's request and its reply into what the binding says: the answer, and the pictures it took.
use crate::bindings::{PlatformAnswer, PlatformCall};
use futures::future::BoxFuture;
use serde_json::{Map, Value, json};

/// The native windows of this device, as the program that draws them answers for them.
pub trait Windows: Send + Sync {
    /// Every window open, each `{window, app, ...}` as the protocol's `windows` lists it.
    fn list(&self) -> BoxFuture<'static, Vec<Value>>;
    /// A protocol request (`{"v", "id", "op", ...}`) for window `window`: its reply, `{"result": ...}` or `{"error": "why"}`.
    fn ask(&self, window: u64, request: Value) -> BoxFuture<'static, Value>;
}

/// The protocol's version, which a request says.
const VERSION: u64 = 1;

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

/// `inspector.call`: `op` with `args`, as the protocol has them (`window` names which window).
pub async fn call(name: &str, windows: Option<&dyn Windows>, call: PlatformCall) -> PlatformAnswer {
    let op = call.args["op"].as_str().ok_or_else(|| refused("No op was given."))?;
    let listed = match windows {
        Some(windows) => windows.list().await,
        None => Vec::new(),
    };
    if op == "windows" {
        return Ok((json!({ "result": { "device": name, "windows": listed }, "pictures": [] }), None));
    }
    let mut request: Map<String, Value> = call.args["args"].as_object().cloned().unwrap_or_default();
    let window = request.remove("window").and_then(|window| window.as_u64());
    let window = window.or_else(|| (listed.len() == 1).then(|| listed[0]["window"].as_u64()).flatten());
    let (Some(windows), Some(window)) = (windows, window) else {
        return Err(refused(if listed.is_empty() {
            "No native window is open on this device.".to_owned()
        } else {
            "Say which native window, by the `window` that `windows` lists: none or more than one is open here."
                .to_owned()
        }));
    };
    request.remove("device");
    request.insert("v".into(), json!(VERSION));
    request.insert("id".into(), json!(1));
    request.insert("op".into(), json!(op));
    let mut reply = windows.ask(window, Value::Object(request)).await;
    if let Some(error) = reply.get("error") {
        return Err(refused(error.as_str().unwrap_or("The window refused that.")));
    }
    let mut result = reply["result"].take();
    let mut pictures = Vec::new();
    match op {
        "snap" => pictures.extend(result.as_object_mut().and_then(|r| r.remove("png"))),
        // Each frame's picture, after what it cost.
        "profile" | "replay" => {
            for frame in result["frames"].as_array_mut().into_iter().flatten() {
                pictures.extend(frame.as_object_mut().and_then(|f| f.remove("png")));
            }
        }
        _ => {}
    }
    Ok((json!({ "result": result, "pictures": pictures }), None))
}
