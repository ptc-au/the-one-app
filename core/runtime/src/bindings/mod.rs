//! Device-side bindings: HTTP fetch (direct and via edge Vault), edge signing, and native programs.
pub mod edge;
pub mod fetch;
pub mod program;

use serde_json::{Value, json};

pub use client::native::{PlatformAnswer, PlatformCall};

/// Sends an HTTP request from device JS (`quick.rs`) and returns `(status/headers, body bytes)`.
pub(crate) async fn fetch(
    client: reqwest::Client,
    _app: &str,
    args: &Value,
    body: Option<bytes::Bytes>,
) -> Result<(Value, bytes::Bytes), String> {
    let url = args["url"].as_str().ok_or("fetch needs a url")?;
    let method =
        reqwest::Method::from_bytes(args["method"].as_str().unwrap_or("GET").as_bytes()).map_err(|e| e.to_string())?;
    let mut req = client.request(method, url);
    for (k, v) in args["headers"].as_object().into_iter().flatten() {
        req = req.header(k, v.as_str().unwrap_or_default());
    }
    if let Some(body) = body {
        req = req.body(body);
    } else if let Some(text) = args["body"].as_str() {
        req = req.body(text.to_owned());
    }
    let res = req.send().await.map_err(|e| e.to_string())?;
    let status = res.status().as_u16();
    let headers: serde_json::Map<String, Value> = res
        .headers()
        .iter()
        .map(|(k, v)| (k.to_string(), Value::String(v.to_str().unwrap_or_default().to_string())))
        .collect();
    let bytes = res.bytes().await.map_err(|e| e.to_string())?;
    Ok((json!({ "status": status, "headers": headers }), bytes))
}
