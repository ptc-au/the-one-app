//! Asking the network's edge as this server: signed by its key, with its token, as One Core's `OneCore.Edge.signed/2`
//! signs, which the edge answers only for a server acting for the network.
use base64::Engine as _;
use iroh::SecretKey;
use serde_json::{Value, json};

/// POSTs `body` to `path` at the edge at `address`, as the server whose key is `secret`, of the network whose first
/// owner is `owner`: the status it answered, and its body as JSON (null if it wasn't).
pub async fn ask(
    address: &str,
    path: &str,
    body: String,
    secret: &SecretKey,
    owner: &str,
) -> Result<(u16, Value), String> {
    let at =
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis().to_string();
    let signature = hex::encode(secret.sign(format!("one/ask/1\n{path}\n{at}\n{body}").as_bytes()).to_bytes());
    // This server's token: the list of servers it's on (`OneCore.Edge.token/0`).
    let token =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json!({ "list": format!("{owner}/") }).to_string());
    let response = reqwest::Client::new()
        .post(format!("{address}{path}"))
        .header("content-type", "application/json")
        .header("one-key", secret.public().to_string())
        .header("one-at", at)
        .header("one-signature", signature)
        .header("one-token", token)
        .body(body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = response.status().as_u16();
    Ok((status, response.json().await.unwrap_or(Value::Null)))
}

/// What a refusal of the edge's says, as One Core says it (`OneCore.Edge.detail/1`).
pub fn refusal(status: u16, answer: &Value) -> String {
    let why = answer["detail"].as_str().or(answer["title"].as_str()).map(|w| format!(": {w}")).unwrap_or_default();
    format!("the network's edge answered {status}{why}")
}
