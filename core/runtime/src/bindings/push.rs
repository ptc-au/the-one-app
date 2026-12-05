//! `env.PUSH`: wakes phones and browsers through their push services, which only the network's edge holds the keys to
//! (`apps/notifications/edge`). What's shown is sealed to each device's notification key first (`cipher::seal`, with
//! the X-Wing key it signed, or X25519 where it signed none), so neither the edge nor a push service reads it; the edge
//! is asked as this server, signed by its key, and answers only a server acting for the network.
use base64::Engine as _;
use encryption_client::cipher;
use iroh::{PublicKey, SecretKey};
use serde_json::{Value, json};

/// What a device is bound to when it opens what it's shown.
const ABOUT: &str = "one/notifications/1/notification\n";

fn key(text: &str) -> Result<PublicKey, String> {
    text.parse().map_err(|_| format!("{text} isn't a device's key"))
}

/// `xWing`: the X-Wing key in `signed`, if the device whose key is `key` signed it.
pub fn x_wing(key_text: &str, signed: &str) -> Value {
    match key(key_text).and_then(|k| cipher::x_wing_of(&k, signed).map_err(|e| e.to_string())) {
        Ok(_) => json!(signed),
        Err(_) => Value::Null,
    }
}

/// `send`: each device sealed what's shown (none to just wake it), and the edge at `address` asked, as the server
/// whose key is `secret`, to wake them. What the edge answers: the tokens gone, and the ones that failed and why.
pub async fn send(
    devices: &[Value],
    notification: &Value,
    address: &str,
    secret: &SecretKey,
    owner: &str,
) -> Result<Value, String> {
    let shown = (!notification.is_null()).then(|| notification.to_string());
    let mut sent = vec![];
    for d in devices {
        let mut device = json!({ "via": d["via"], "token": d["token"] });
        if let (Some(shown), Some(k)) = (&shown, d["key"].as_str()) {
            let to = key(k)?;
            let about = format!("{ABOUT}{k}");
            let sealed = match d["xWing"].as_str() {
                Some(x) => cipher::seal(&to, x, &about, shown.as_bytes()),
                None => cipher::seal_x25519(&to, &about, shown.as_bytes()),
            }
            .map_err(|e| e.to_string())?;
            device["sealed"] = json!(base64::engine::general_purpose::STANDARD.encode(sealed));
        }
        sent.push(device);
    }
    let body = json!({ "devices": sent }).to_string();
    let (status, answer) = super::edge::ask(address, "/notifications/send", body, secret, owner).await?;
    if status != 200 {
        return Err(super::edge::refusal(status, &answer));
    }
    Ok(json!({ "gone": answer["gone"], "failed": answer["failed"] }))
}
