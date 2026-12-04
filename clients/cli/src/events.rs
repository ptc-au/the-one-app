//! MCP's Events (`OneCore.Events`) as commands, each its method's: `one events list`, `one events poll --name <event>
//! [--cursor <cursor>]`, `one events read --id <id>` (the tool `events_read`), `one events subscribe --name <event>... --url-from <file> --secret-from <file> [--ttl-ms
//! <ms>]`, a subscription for each event named, which lasts until it's unsubscribed unless `--ttl-ms` says, and `one
//! events unsubscribe --name <event>... --url-from <file>`. A webhook's address may carry its receiver's token, so it
//! and its secret (Standard Webhooks' `whsec_…`) are read from files, and neither is printed.

use std::fs;

use anyhow::{Context, Result, bail};
use client::Client;
use serde_json::{Value, json};

pub async fn run(client: &Client, args: &[String]) -> Result<String> {
    let method = args.first().map(String::as_str).unwrap_or_default();
    let mut names = Vec::new();
    let (mut url, mut secret, mut cursor, mut ttl, mut id) = (None, None, None, Value::Null, None);
    let mut given = args[1..].iter();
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

/// A file's text, without the line end an editor or `echo` leaves.
fn read(path: &str) -> Result<String> {
    Ok(fs::read_to_string(path).with_context(|| format!("couldn't read {path}"))?.trim().to_owned())
}
