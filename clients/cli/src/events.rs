//! MCP Events commands (`list`, `poll`, `read`, `subscribe`, `unsubscribe`), plus `--device` local subscriptions
//! (`subscribe`, `unsubscribe`, `subscriptions`, `on`, `off`). Webhook URLs and `whsec_…` secrets are read from files
//! so neither appears in arguments or stdout.

use std::fs;
use std::path::PathBuf;

use anyhow::Result;
use client::Client;
use serde_json::{Map, Value, json};

use crate::{Refused, refused};

pub enum Command {
    List,
    Poll { name: String, cursor: Option<String> },
    Read { id: String },
    Subscribe { names: Vec<String>, url_from: PathBuf, secret_from: PathBuf, ttl_ms: Value },
    Unsubscribe { names: Vec<String>, url_from: PathBuf },
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    Device(DeviceCommand),
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub enum DeviceCommand {
    Subscribe { names: Vec<String>, destination: DeviceDestination, subject: Option<String>, arguments: Map<String, Value> },
    Unsubscribe { names: Vec<String>, destination: DeviceDestination, subject: Option<String>, arguments: Map<String, Value> },
    Subscriptions,
    SetOff(bool),
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub enum DeviceDestination {
    Url { url_from: PathBuf, secret_from: Option<PathBuf> },
    Command(String),
}

/// Parses `one events ...` arguments. Every syntax, flag, or missing-argument mistake returns `Refused`.
pub fn parse(args: &[String]) -> std::result::Result<Command, Refused> {
    let method = args.first().map(String::as_str).unwrap_or_default();
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    if args.iter().any(|arg| arg == "--device") {
        return parse_device(method, &args[1..]).map(Command::Device);
    }

    let mut names = Vec::new();
    let (mut url_from, mut secret_from, mut cursor, mut ttl_ms, mut id) = (None, None, None, Value::Null, None);
    let mut given = args.get(1..).unwrap_or_default().iter();
    while let Some(flag) = given.next() {
        let Some(value) = given.next() else {
            return Err(Refused::new(format!("{flag} takes a value")));
        };
        match flag.as_str() {
            "--name" => names.push(value.clone()),
            "--url-from" => url_from = Some(PathBuf::from(value)),
            "--secret-from" => secret_from = Some(PathBuf::from(value)),
            "--cursor" => cursor = Some(value.clone()),
            "--id" => id = Some(value.clone()),
            "--ttl-ms" => {
                let ms = value.parse::<u64>().map_err(|_| Refused::new("--ttl-ms is a whole number of milliseconds"))?;
                ttl_ms = json!(ms);
            }
            _ => return Err(Refused::new(format!("one events {method} doesn't take {flag}"))),
        }
    }

    match method {
        "list" => {
            if !names.is_empty() || url_from.is_some() || secret_from.is_some() || cursor.is_some() || !ttl_ms.is_null() || id.is_some() {
                return Err(Refused::new("one events list takes no flags"));
            }
            Ok(Command::List)
        }
        "poll" => {
            if url_from.is_some() || secret_from.is_some() || !ttl_ms.is_null() || id.is_some() {
                return Err(Refused::new("one events poll takes --name <event> [--cursor <cursor>]"));
            }
            let [name] = names.as_slice() else {
                return Err(Refused::new("one events poll takes one --name"));
            };
            Ok(Command::Poll { name: name.clone(), cursor })
        }
        "read" => {
            if !names.is_empty() || url_from.is_some() || secret_from.is_some() || cursor.is_some() || !ttl_ms.is_null() {
                return Err(Refused::new("one events read takes --id <event's id>"));
            }
            let Some(id) = id else {
                return Err(Refused::new("one events read takes --id <event's id>"));
            };
            Ok(Command::Read { id })
        }
        "subscribe" => {
            if cursor.is_some() || id.is_some() {
                return Err(Refused::new("one events subscribe takes --name <event>... --url-from <file> --secret-from <file> [--ttl-ms <ms>]"));
            }
            let Some(url_from) = url_from else {
                return Err(Refused::new("one events subscribe takes --url-from <file>"));
            };
            let Some(secret_from) = secret_from else {
                return Err(Refused::new("one events subscribe takes --secret-from <file>, the receiver's whsec_… secret"));
            };
            if names.is_empty() {
                return Err(Refused::new("one events subscribe takes --name <event>, once for each event"));
            }
            Ok(Command::Subscribe { names, url_from, secret_from, ttl_ms })
        }
        "unsubscribe" => {
            if cursor.is_some() || id.is_some() || !ttl_ms.is_null() {
                return Err(Refused::new("one events unsubscribe takes --name <event>... --url-from <file>"));
            }
            let Some(url_from) = url_from else {
                return Err(Refused::new("one events unsubscribe takes --url-from <file>"));
            };
            if names.is_empty() {
                return Err(Refused::new("one events unsubscribe takes --name <event>, once for each event"));
            }
            Ok(Command::Unsubscribe { names, url_from })
        }
        _ => Err(Refused::new("one events takes list, poll, read, subscribe or unsubscribe")),
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn parse_device(method: &str, args: &[String]) -> std::result::Result<DeviceCommand, Refused> {
    let (mut names, mut url_from, mut secret_from, mut command, mut subject, mut arguments) =
        (Vec::new(), None, None, None, None, Map::new());
    let mut given = args.iter().filter(|arg| *arg != "--device");
    while let Some(flag) = given.next() {
        let Some(value) = given.next() else {
            return Err(Refused::new(format!("{flag} takes a value")));
        };
        match flag.as_str() {
            "--name" => names.push(value.clone()),
            "--url-from" => url_from = Some(PathBuf::from(value)),
            "--secret-from" => secret_from = Some(PathBuf::from(value)),
            "--command" => command = Some(value.clone()),
            "--for" => subject = Some(value.clone()),
            "--arguments" => {
                arguments = serde_json::from_str(value).map_err(|_| Refused::new("--arguments is a JSON object"))?;
            }
            _ => return Err(Refused::new(format!("one events {method} --device doesn't take {flag}"))),
        }
    }
    let destination = match (url_from, command) {
        (Some(url_from), None) => Some(DeviceDestination::Url { url_from, secret_from }),
        (None, Some(command)) => Some(DeviceDestination::Command(command)),
        (None, None) => None,
        (Some(_), Some(_)) => return Err(Refused::new("a subscription sends to a URL or a command, not both")),
    };
    match method {
        "subscribe" | "unsubscribe" => {
            let Some(destination) = destination else {
                return Err(Refused::new(format!("one events {method} --device takes --url-from <file> or --command <command>")));
            };
            if names.is_empty() {
                return Err(Refused::new(format!("one events {method} --device takes --name <event>, once for each event")));
            }
            Ok(if method == "subscribe" {
                DeviceCommand::Subscribe { names, destination, subject, arguments }
            } else {
                DeviceCommand::Unsubscribe { names, destination, subject, arguments }
            })
        }
        "subscriptions" => Ok(DeviceCommand::Subscriptions),
        "on" | "off" => Ok(DeviceCommand::SetOff(method == "off")),
        _ => Err(Refused::new("one events takes subscribe, unsubscribe, subscriptions, on or off with --device")),
    }
}

pub async fn run(client: &Client, command: Command) -> Result<String> {
    match command {
        Command::List => Ok(client.request("events/list", json!({})).await?.to_string()),
        Command::Poll { name, cursor } => {
            Ok(client.request("events/poll", json!({"name": name, "cursor": cursor})).await?.to_string())
        }
        Command::Read { id } => {
            let result = client.request("tools/call", json!({"name": "events_read", "arguments": {"id": id}})).await?;
            if result["isError"] == true {
                return Err(refused(result["content"][0]["text"].as_str().unwrap_or("it refused")));
            }
            Ok(result["structuredContent"].to_string())
        }
        Command::Subscribe { names, url_from, secret_from, ttl_ms } => {
            let url = read(&url_from)?;
            let secret = read(&secret_from)?;
            let mut answers = Vec::new();
            for name in &names {
                let delivery = json!({"mode": "webhook", "url": url, "secret": secret});
                let params = json!({"name": name, "delivery": delivery, "ttlMs": ttl_ms});
                let answer = client.request("events/subscribe", params).await?;
                answers.push(json!({"name": name, "answer": answer}));
            }
            Ok(Value::Array(answers).to_string())
        }
        Command::Unsubscribe { names, url_from } => {
            let url = read(&url_from)?;
            let mut answers = Vec::new();
            for name in &names {
                let delivery = json!({"mode": "webhook", "url": url, "secret": Value::Null});
                let params = json!({"name": name, "delivery": delivery});
                let answer = client.request("events/unsubscribe", params).await?;
                answers.push(json!({"name": name, "answer": answer}));
            }
            Ok(Value::Array(answers).to_string())
        }
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        Command::Device(command) => run_device(command),
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub fn run_device(command: DeviceCommand) -> Result<String> {
    use client::events::{Destination, Subscription, keep, subscriptions};
    let home = client::home()?;
    let mut subscribed = subscriptions(&home)?;
    match command {
        DeviceCommand::Subscribe { names, destination, subject, arguments } => {
            let destination = match destination {
                DeviceDestination::Url { url_from, secret_from } => Destination::Url {
                    url: read(&url_from)?,
                    secret: secret_from.as_deref().map(read).transpose()?,
                },
                DeviceDestination::Command(command) => Destination::Command { command },
            };
            for name in names {
                let subscription = Subscription { name, arguments: arguments.clone(), subject: subject.clone(), destination: destination.clone() };
                subscribed.subscriptions.retain(|kept| kept != &subscription);
                subscribed.subscriptions.push(subscription);
            }
            keep(&home, &subscribed)?;
        }
        DeviceCommand::Unsubscribe { names, destination, subject, arguments } => {
            let destination = match destination {
                DeviceDestination::Url { url_from, secret_from } => Destination::Url {
                    url: read(&url_from)?,
                    secret: secret_from.as_deref().map(read).transpose()?,
                },
                DeviceDestination::Command(command) => Destination::Command { command },
            };
            for name in names {
                let subscription = Subscription { name, arguments: arguments.clone(), subject: subject.clone(), destination: destination.clone() };
                subscribed.subscriptions.retain(|kept| kept != &subscription);
            }
            keep(&home, &subscribed)?;
        }
        DeviceCommand::Subscriptions => {}
        DeviceCommand::SetOff(off) => {
            subscribed.off = off;
            keep(&home, &subscribed)?;
        }
    }
    let listed: Vec<Value> = subscribed
        .subscriptions
        .iter()
        .map(|s| json!({"name": s.name, "arguments": s.arguments, "for": s.subject, "to": s.destination.shown()}))
        .collect();
    Ok(json!({"off": subscribed.off, "subscriptions": listed}).to_string())
}

/// Reads a caller-supplied file path, trimming trailing newlines. Missing or unreadable files are `Refused`.
fn read(path: &std::path::Path) -> Result<String> {
    fs::read_to_string(path)
        .map(|text| text.trim().to_owned())
        .map_err(|err| refused(format!("couldn't read {}: {err}", path.display())))
}
