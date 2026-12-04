//! MCP's Events (`OneCore.Events`) as commands, each its method's: `one events list`, `one events poll --name <event>
//! [--cursor <cursor>]`, `one events read --id <id>` (the tool `events_read`), `one events subscribe --name <event>... --url-from <file> --secret-from <file> [--ttl-ms
//! <ms>]`, a subscription for each event named, which lasts until it's unsubscribed unless `--ttl-ms` says, and `one
//! events unsubscribe --name <event>... --url-from <file>`. A webhook's address may carry its receiver's token, so it
//! and its secret (Standard Webhooks' `whsec_…`) are read from files, and neither is printed.
//!
//! With `--device`, `subscribe`, `unsubscribe`, `subscriptions`, `on` and `off` are this device's own, which wake a
//! destination on this computer (`client::events`), and are kept on it alone.

use std::fs;

use anyhow::{Context, Result, bail};
use client::Client;
use serde_json::{Value, json};

pub async fn run(client: &Client, args: &[String]) -> Result<String> {
    let method = args.first().map(String::as_str).unwrap_or_default();
    // Only a computer or a server wakes anything on it (`client::events`).
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    if args.iter().any(|arg| arg == "--device") {
        return here(method, &args[1..]);
    }
    let mut names = Vec::new();
    let (mut url, mut secret, mut cursor, mut ttl, mut id) = (None, None, None, Value::Null, None);
    let mut given = args.get(1..).unwrap_or_default().iter();
    while let Some(flag) = given.next() {
        let value = given.next().with_context(|| format!("{flag} takes a value"))?;
        match flag.as_str() {
            "--name" => names.push(value.clone()),
            "--url-from" => url = Some(read(value)?),
            "--secret-from" => secret = Some(read(value)?),
            "--cursor" => cursor = Some(value.clone()),
            "--id" => id = Some(value.clone()),
            "--ttl-ms" => ttl = json!(value.parse::<u64>().context("--ttl-ms is a whole number of milliseconds")?),
            _ => bail!("one events {method} doesn't take {flag}"),
        }
    }
    match method {
        "list" => Ok(client.request("events/list", json!({})).await?.to_string()),
        "poll" => {
            let [name] = names.as_slice() else { bail!("one events poll takes one --name") };
            Ok(client.request("events/poll", json!({"name": name, "cursor": cursor})).await?.to_string())
        }
        "read" => {
            let Some(id) = id else { bail!("one events read takes --id <event's id>") };
            let result = client.request("tools/call", json!({"name": "events_read", "arguments": {"id": id}})).await?;
            if result["isError"] == true {
                bail!("{}", result["content"][0]["text"].as_str().unwrap_or("it refused"));
            }
            Ok(result["structuredContent"].to_string())
        }
        "subscribe" | "unsubscribe" => {
            let Some(url) = url else { bail!("one events {method} takes --url-from <file>") };
            if method == "subscribe" && secret.is_none() {
                bail!("one events subscribe takes --secret-from <file>, the receiver's whsec_… secret");
            }
            if names.is_empty() {
                bail!("one events {method} takes --name <event>, once for each event");
            }
            let mut answers = Vec::new();
            for name in &names {
                let delivery = json!({"mode": "webhook", "url": url, "secret": secret});
                let mut params = json!({"name": name, "delivery": delivery});
                if method == "subscribe" {
                    params["ttlMs"] = ttl.clone();
                }
                let answer = client.request(&format!("events/{method}"), params).await?;
                answers.push(json!({"name": name, "answer": answer}));
            }
            Ok(Value::Array(answers).to_string())
        }
        _ => bail!("one events takes list, poll, read, subscribe or unsubscribe"),
    }
}

/// This device's own subscriptions, which wake a destination on this computer: a URL (`--url-from <file>`, with
/// `--secret-from <file>` to sign them) or a command (`--command "<command>"`, given the wake-up on its standard input).
/// `--for network` or `--for groups/<name>` follows an event that happens for them; `--arguments '<json>'` filters it.
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn here(method: &str, args: &[String]) -> Result<String> {
    use client::events::{Destination, Subscription, keep, subscriptions};
    let home = client::home()?;
    let mut subscribed = subscriptions(&home)?;
    let (mut names, mut url, mut secret, mut command, mut subject, mut arguments) = (Vec::new(), None, None, None, None, serde_json::Map::new());
    let mut given = args.iter().filter(|arg| *arg != "--device");
    while let Some(flag) = given.next() {
        let value = given.next().with_context(|| format!("{flag} takes a value"))?;
        match flag.as_str() {
            "--name" => names.push(value.clone()),
            "--url-from" => url = Some(read(value)?),
            "--secret-from" => secret = Some(read(value)?),
            "--command" => command = Some(value.clone()),
            "--for" => subject = Some(value.clone()),
            "--arguments" => arguments = serde_json::from_str(value).context("--arguments is a JSON object")?,
            _ => bail!("one events {method} --device doesn't take {flag}"),
        }
    }
    let destination = match (url, command) {
        (Some(url), None) => Some(Destination::Url { url, secret }),
        (None, Some(command)) => Some(Destination::Command { command }),
        (None, None) => None,
        _ => bail!("a subscription sends to a URL or a command, not both"),
    };
    match method {
        "subscribe" | "unsubscribe" => {
            let destination = destination.with_context(|| format!("one events {method} --device takes --url-from <file> or --command <command>"))?;
            if names.is_empty() {
                bail!("one events {method} --device takes --name <event>, once for each event");
            }
            for name in names {
                let subscription = Subscription { name, arguments: arguments.clone(), subject: subject.clone(), destination: destination.clone() };
                subscribed.subscriptions.retain(|kept| kept != &subscription);
                if method == "subscribe" {
                    subscribed.subscriptions.push(subscription);
                }
            }
            keep(&home, &subscribed)?;
        }
        "subscriptions" => {}
        "on" | "off" => {
            subscribed.off = method == "off";
            keep(&home, &subscribed)?;
        }
        _ => bail!("one events takes subscribe, unsubscribe, subscriptions, on or off with --device"),
    }
    let listed: Vec<Value> = subscribed
        .subscriptions
        .iter()
        .map(|s| json!({"name": s.name, "arguments": s.arguments, "for": s.subject, "to": s.destination.shown()}))
        .collect();
    Ok(json!({"off": subscribed.off, "subscriptions": listed}).to_string())
}

/// A file's text, without the line end an editor or `echo` leaves.
fn read(path: &str) -> Result<String> {
    Ok(fs::read_to_string(path).with_context(|| format!("couldn't read {path}"))?.trim().to_owned())
}
