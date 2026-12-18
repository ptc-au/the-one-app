//! The CLI, a client on One Core in a client (`core/client`) and the native code of the apps it ships with. Every
//! tool is a command: the words before the first `--` input, joined by `_`, are the tool's name, so
//! `one notes add --text milk` calls `notes_add`. `one notes` shows the app's skill and its tools, and
//! `one mcp` serves MCP over stdio instead, or with `--code`, in code mode. `one search <words>` finds the tools for
//! a task, and `one run <file>` runs a script that calls them, as code mode's `execute`. What isn't a tool is in `COMMANDS`.

mod deploy;
mod events;
mod local;
mod mcp;
pub mod serving;
mod tasks;
mod vault;

use std::io::Write;
use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;
use std::{env, fs, io};

use anyhow::{Context, Result, bail};
use client::{Client, Connection, InputResolver, NotApproved, State};
use data_encoding::BASE64;
use serde_json::{Map, Value, json};

/// A caller's mistake (unknown command, bad flag or input): printed to stderr and exits non-zero, recorded with
/// `one.outcome = "refused"` rather than as an error so it never alerts.
#[derive(Debug)]
pub(crate) struct Refused(String);

impl Refused {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Refused {}

pub(crate) fn refused(message: impl Into<String>) -> anyhow::Error {
    anyhow::Error::new(Refused::new(message))
}

/// What the native code of the apps this program ships with fills in of a tool's inputs, which every client it
/// opens hands each call (`client::InputResolver`).
pub fn resolvers() -> Vec<Arc<dyn InputResolver>> {
    vec![Arc::new(encryption::Encrypts)]
}

pub fn main() -> ExitCode {
    if env::args().skip(1).take(2).ne(["serve", "run"]) {
        // What it prints, piped into a program that stops reading (`one builds | head`), ends it quietly, as it ends
        // `cat` and cargo: the system's own way, which Rust turns off, so printing panics. `one serve run` keeps it
        // off, since it writes to the server it keeps running, which may have gone.
        #[cfg(unix)]
        unsafe {
            libc::signal(libc::SIGPIPE, libc::SIG_DFL)
        };
    }
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("tokio starts");
    let args: Vec<String> = env::args().skip(1).collect();
    // Run by git as its remote helper, it's that, under the name git found it by, with `.exe` after it on Windows.
    let named = env::args().next().map(|program| Path::new(&program).file_stem().map(|name| name.to_owned()));
    let result = if named.flatten().is_some_and(|name| name == git_repos_client::helper_name().as_str()) {
        runtime.block_on(async { git_repos_client::helper(Client::open(client::home()?, "cli", resolvers(), Vec::new()).await?, &args).await })
    } else {
        git_repos_client::beside();
        runtime.block_on(run(args))
    };
    result.unwrap_or_else(|error| {
        // Whatever read its output stopped reading (`one builds | head`). Windows has no SIGPIPE, so the write fails
        // with "The pipe is being closed" instead, and that ends it quietly too.
        if error.chain().any(|cause| cause.downcast_ref::<io::Error>().is_some_and(|error| error.kind() == io::ErrorKind::BrokenPipe)) {
            return ExitCode::SUCCESS;
        }
        eprintln!("{error:#}");
        // Whatever stopped it, even before a client opened, is kept for Telemetry and told by the next that reaches a
        // server (`client::report_unopened`). A caller's mistake (bad command or input, or a request a server already
        // answered with a JSON-RPC error) is `refused`, not an error, so it never alerts.
        if let Ok(home) = client::home() {
            let record = if error.downcast_ref::<Refused>().is_some()
                || error.downcast_ref::<backups_client::UsageError>().is_some()
                || error.downcast_ref::<client::RpcError>().is_some()
            {
                json!({"name": "one.cli.failed", "attributes": {"one.outcome": "refused"}})
            } else {
                json!({"name": "one.cli.failed", "error": format!("{error:#}")})
            };
            client::report_unopened(home, "cli", &record);
        }
        ExitCode::FAILURE
    })
}

/// What isn't a tool: finding tools and running scripts with them, MCP, and what's about this device: its build,
/// making it a server (`serving`), and updating it.
const COMMANDS: &str = "Besides the tools:\n\n\
                           {one} update         takes the latest build for this device\n\
                           {one} search <words> finds the tools for a task, each with its command\n\
                           {one} run <file>     runs a script that calls tools, as MCP's execute does\n\
                           {one} vault run --handle <handle> [--env NAME] -- <command>\n\
                                              runs a command with a handle's secret, on its input or in NAME\n\
                           {one} task <id>      says how a tool called with --task is going; --result waits for its answer\n\
                           {one} mcp [--code]   serves MCP to an agent here: every tool, or code mode's few\n\
                           {one} events list|poll|subscribe|unsubscribe\n\
                                              MCP's events: subscribe --name <event> --url-from <file> --secret-from <file>\n\
                           {one} restore        restores a whole network from a backup, with none running\n\
                           {one} --version      says which build it is";

enum Parsed {
    Version,
    Restore(Vec<String>),
    Mcp { code: bool },
    Run { file: String },
    Search { query: String },
    ServeRun,
    Update,
    Task { id: String, result: bool },
    VaultRun(vault::Args),
    Events(events::Command),
    DeployFolder(Vec<String>),
    DeployRepo(deploy::RepoArgs),
    UpdateApp { name: String },
    Tool(Vec<String>),
}

/// Parses built-in CLI commands up front so every usage, flag, or argument mistake is `Refused`
/// before opening a network client.
fn parse(args: &[String]) -> std::result::Result<Parsed, Refused> {
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    let one = client::command();
    match words.as_slice() {
        ["--version"] => Ok(Parsed::Version),
        ["restore", ..] => Ok(Parsed::Restore(args[1..].to_vec())),
        ["mcp"] => Ok(Parsed::Mcp { code: false }),
        ["mcp", "--code"] => Ok(Parsed::Mcp { code: true }),
        ["mcp", ..] => Err(Refused::new(format!("Usage: {one} mcp [--code]"))),
        ["run", file] if !file.starts_with("--") => Ok(Parsed::Run { file: (*file).to_owned() }),
        ["run", ..] => Err(Refused::new(format!("Usage: {one} run <file>"))),
        ["search", query @ ..] if !query.is_empty() && !query[0].starts_with("--") => Ok(Parsed::Search { query: query.join(" ") }),
        ["search", ..] => Err(Refused::new(format!("Usage: {one} search <words>"))),
        ["serve", "run", ..] => Ok(Parsed::ServeRun),
        ["serve", ..] => Err(Refused::new(format!("Usage: {one} serve run"))),
        ["update"] => Ok(Parsed::Update),
        ["update", ..] => Err(Refused::new(format!("Usage: {one} update"))),
        ["task", id] if !id.starts_with("--") => Ok(Parsed::Task { id: (*id).to_owned(), result: false }),
        ["task", id, "--result"] if !id.starts_with("--") => Ok(Parsed::Task { id: (*id).to_owned(), result: true }),
        ["task", ..] => Err(Refused::new(format!("Usage: {one} task <id> [--result]"))),
        ["vault", "run", ..] => vault::parse(&args[2..]).map(Parsed::VaultRun),
        ["events", ..] => events::parse(&args[1..]).map(Parsed::Events),
        ["deploy", ..] if words.contains(&"--sandbox") && !words.contains(&"--files-from") && args.get(1).is_some_and(|arg| arg.starts_with("--")) => {
            Ok(Parsed::Tool(args.iter().filter(|arg| *arg != "--sandbox").cloned().collect()))
        }
        ["deploy", ..] if words.contains(&"--files-from") => Ok(Parsed::DeployFolder(args.to_vec())),
        ["deploy", repo, ..] if !repo.starts_with("--") => deploy::parse_repo(repo, &args[2..]).map(Parsed::DeployRepo),
        ["apps", "update", ..] if words.contains(&"--sandbox") => Ok(Parsed::Tool(args.iter().filter(|arg| *arg != "--sandbox").cloned().collect())),
        ["apps", "update", "--name", name] if !name.starts_with("--") => Ok(Parsed::UpdateApp { name: (*name).to_owned() }),
        _ => Ok(Parsed::Tool(args.to_vec())),
    }
}

async fn run(args: Vec<String>) -> Result<ExitCode> {
    let parsed = parse(&args)?;
    match parsed {
        Parsed::Version => {
            writeln!(io::stdout(), "{} {} {}", client::command(), client::build(), client::target())?;
            return Ok(ExitCode::SUCCESS);
        }
        // A network is restored where there's none running.
        Parsed::Restore(restore_args) => {
            return printed(backups_client::restore(&restore_args).await?);
        }
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        Parsed::Events(events::Command::Device(device_cmd)) => {
            return printed(events::run_device(device_cmd)?);
        }
        _ => {}
    }
    let service = match &parsed {
        Parsed::ServeRun => "daemon",
        Parsed::Mcp { .. } => "mcp",
        _ => "cli",
    };
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    let device = runtime::device::OnDevice::new(&client::home()?, None)?;
    let tools = if service == "daemon" {
        #[allow(unused_mut)]
        let mut tools = remote_shell_client::tools();
        // First, as it's asked only what One Core never asks, and Remote Shell's runner would take its names.
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        tools.insert(0, device.tools());
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        tools.extend::<[Arc<dyn client::DeviceTools>; 3]>([
            Arc::new(client::load::Load),
            Arc::new(client::ai_usage::Reader),
            Arc::new(client::events::Device { home: client::home()? }),
        ]);
        tools
    } else {
        Vec::new()
    };
    let client = Client::open(client::home()?, service, resolvers(), tools).await?;
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    device.opened(client.clone());
    remote_shell_client::set(&client);
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    if service == "daemon" {
        client::events::send(client.clone());
    }
    if service != "daemon" {
        signed_in(&client).await?;
    }
    let code = match parsed {
        Parsed::Version | Parsed::Restore(_) => unreachable!("handled before opening client"),
        Parsed::Mcp { code } => {
            let taking = client.clone();
            mcp::serve(client.clone(), code, async move { serving::keep_taking(&taking).await }).await?;
            ExitCode::SUCCESS
        }
        Parsed::Run { file } => {
            let code = fs::read_to_string(&file).map_err(|err| refused(format!("couldn't read {file}: {err}")))?;
            let request = json!({"name": "execute", "arguments": {"code": code}, "_meta": {"mode": "code"}});
            let result = client.request("tools/call", request).await?;
            writeln!(io::stdout(), "{}", result["structuredContent"]["text"].as_str().unwrap_or_default())?;
            if result["isError"] == true {
                client.report(json!({"name": "one.cli.run.failed", "error": text(&result)}));
                ExitCode::FAILURE
            } else {
                ExitCode::SUCCESS
            }
        }
        Parsed::Search { query } => {
            let request = json!({"name": "search", "arguments": {"query": query}, "_meta": {"mode": "cli"}});
            let result = client.request("tools/call", request).await?;
            printed(text(&result))?
        }
        Parsed::ServeRun => {
            serving::run(client.clone()).await?;
            ExitCode::SUCCESS
        }
        Parsed::Update => printed(serving::update(&client).await?)?,
        Parsed::Task { id, result } => tasks::show(&client, &id, result).await?,
        Parsed::VaultRun(vault_args) => vault::run(&client, vault_args).await?,
        Parsed::Events(events_cmd) => printed(events::run(&client, events_cmd).await?)?,
        Parsed::DeployFolder(deploy_args) => deploy::deploy_folder(&client, &deploy_args).await?,
        Parsed::DeployRepo(repo_args) => deploy::deploy_repo(&client, repo_args).await?,
        Parsed::UpdateApp { name } => deploy::update(&client, &name).await?,
        Parsed::Tool(tool_args) => command(&client, &tool_args).await?,
    };
    client.close().await;
    Ok(code)
}

/// Waits until this device is in its network. One that isn't says its code and where it's let in, and carries on
/// once it is; one whose code was denied or ended, or that's opening while its network doesn't answer, says so and
/// stops. Where its person approved it, and whatever they did that on tells this program so with SIGUSR1, as
/// `tooling/network` does for the device it signs in, it asks at once and doesn't wait out its next ask
/// (`Client::approved`).
async fn signed_in(client: &Client) -> Result<()> {
    let mut state = client.state();
    #[cfg(unix)]
    let mut approved = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::user_defined1())?;
    loop {
        match &*state.borrow_and_update() {
            State::SignedIn { .. } => return Ok(()),
            State::Opening { connection: Connection::Offline } => bail!("{}", Connection::Offline),
            State::Opening { .. } => {}
            out @ State::SignIn { why: Some(NotApproved::Denied | NotApproved::Expired), .. } => bail!("{out}"),
            out @ State::SignIn { .. } => eprintln!("{out}"),
        }
        loop {
            #[cfg(unix)]
            tokio::select! {
                changed = state.changed() => break changed?,
                _ = approved.recv() => client.approved(),
            }
            #[cfg(not(unix))]
            break state.changed().await?;
        }
    }
}

fn printed(text: String) -> Result<ExitCode> {
    writeln!(io::stdout(), "{text}")?;
    Ok(ExitCode::SUCCESS)
}

/// What a tool answered, `result`, as text: its parts' text, a line each.
pub(crate) fn text(result: &Value) -> String {
    let parts = result["content"].as_array().into_iter().flatten();
    parts.filter_map(|part| part["text"].as_str()).collect::<Vec<_>>().join("\n")
}

/// What a tool answered, `result`, as text, or the error it says.
pub(crate) fn said(result: Value) -> Result<String> {
    let text = text(&result);
    if result["isError"] == true {
        bail!("{text}")
    }
    Ok(text)
}

/// Prints what a tool answered: its text, or a file as it is, to be sent to a file (`> photo.jpg`). An answer that's
/// an error is printed to stderr, and fails.
pub(crate) fn answered(client: &Client, result: &Value) -> Result<ExitCode> {
    let parts = result["content"].as_array().map(Vec::as_slice).unwrap_or_default();
    if result["isError"] == true {
        eprintln!("{}", text(result));
        return Ok(ExitCode::FAILURE);
    }
    for part in parts {
        match part["text"].as_str() {
            Some(text) => writeln!(io::stdout(), "{}", answer_text(text))?,
            None => {
                // A large file is one the client fetched and kept, and any other is in the answer.
                let file = match part["uri"].as_str().and_then(|uri| uri.strip_prefix("/.file/")) {
                    Some(path) => client.file(path).context("the answer isn't a file")?.1,
                    None => {
                        let file = part["data"].as_str().or(part["resource"]["blob"].as_str());
                        BASE64.decode(file.unwrap_or_default().as_bytes()).context("the answer isn't a file")?
                    }
                };
                io::stdout().write_all(&file)?;
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}

/// Calls the tool `args` name, or shows what they could have named.
pub(crate) async fn command(client: &Client, args: &[String]) -> Result<ExitCode> {
    let (words, flags) = args.split_at(args.iter().take_while(|arg| !arg.starts_with("--")).count());
    let name = words.join("_");
    let help = flags.iter().any(|flag| flag == "--help");
    // A tool in the list kept from last time is called at once, with no round trip to ask for the list first. If the
    // call fails, the list is asked for again, so a tool whose inputs changed is right the next time.
    let kept = client.cached("tools/list", &json!({}));
    let kept = kept.as_ref().and_then(|listed| listed["tools"].as_array()?.iter().find(|tool| tool["name"] == name.as_str()));
    if let Some(tool) = kept.filter(|_| !help) {
        let called = call(client, tool, &name, flags).await;
        if !matches!(called, Ok(ExitCode::SUCCESS)) {
            if let Err(error) = client.fresh("tools/list", &json!({}), false).await {
                client.report(json!({"name": "one.client.cache", "error": format!("{error:#}")}));
            }
        }
        return called;
    }
    let (listed, listed_result) = match client.fresh("tools/list", &json!({}), false).await {
        Ok(listed) => (listed, Ok(())),
        Err(error) => (client.cached("tools/list", &json!({})).unwrap_or_default(), Err(error)),
    };
    let tools = listed["tools"].as_array().map(Vec::as_slice).unwrap_or_default();

    match tools.iter().find(|tool| tool["name"] == name.as_str()) {
        Some(tool) if help => usage(tool)?,
        Some(tool) => {
            listed_result?;
            return call(client, tool, &name, flags).await;
        }
        None => {
            let within: Vec<&Value> = tools
                .iter()
                .filter(|tool| {
                    name.is_empty() || tool["name"].as_str().is_some_and(|tool| tool.starts_with(&format!("{name}_")))
                })
                .collect();
            // What a server says now, or what one last said if none is answering.
            let says = async |method: &str, params: Value| match listed_result {
                Ok(()) => client.fresh(method, &params, false).await.ok(),
                Err(_) => client.cached(method, &params),
            };
            // An app with no tools can still have a skill: the UI library's says how an app is written with it. It's
            // read as any skill is, and what's printed of it is what follows its name and description. An app's
            // own skill is named here by the app's name, as it's added, and One Core's by its name. Where both
            // are, the app's is shown with its tools.
            let skills = says("skills/list", json!({})).await.unwrap_or_default();
            let skills = skills["skills"].as_array().map(Vec::as_slice).unwrap_or_default();
            let uri = skills.iter().filter_map(|skill| skill["uri"].as_str()).rfind(|uri| uri_words(uri) == words);
            let skill = match uri {
                Some(uri) => says("resources/read", json!({"uri": uri})).await,
                None => None,
            };
            let skill = skill.as_ref().and_then(|skill| skill["contents"][0]["text"].as_str());
            let skill = skill.map(|skill| skill.split_once("\n---\n").map_or(skill, |(_, text)| text).trim());
            if within.is_empty() && skill.is_none() {
                listed_result?;
                return Err(refused(format!(
                    "There's no tool, app or skill named `{}`. `{} --help` lists them.",
                    words.join(" "),
                    client::command()
                )));
            }
            if listed_result.is_err() {
                eprintln!("No server is answering, so this is what one last listed.\n");
            }
            if let Some(skill) = skill {
                writeln!(io::stdout(), "{}\n", skill_text(skill))?;
            }
            if within.is_empty() {
                return Ok(ExitCode::SUCCESS);
            }
            let width = within.iter().filter_map(|tool| tool["name"].as_str()).map(str::len).max().unwrap_or(0);
            for tool in within {
                let name = tool["name"].as_str().unwrap_or_default().replacen('_', " ", 1);
                let about = tool["description"].as_str().unwrap_or_default().lines().next().unwrap_or_default();
                writeln!(io::stdout(), "{} {name:width$}  {about}", client::command())?;
            }
            writeln!(io::stdout(), "\n`{} <tool> --help` shows a tool's inputs.", client::command())?;
            if name.is_empty() {
                writeln!(io::stdout(), "\n{}", COMMANDS.replace("{one}", client::command()))?;
                writeln!(io::stdout(), "\nA skill says when and how to use an app's tools, and `{} <skill>` shows one:\n", client::command())?;
                for skill in skills {
                    let words = uri_words(skill["uri"].as_str().unwrap_or_default()).join(" ");
                    let about = skill["frontmatter"]["description"].as_str().unwrap_or_default();
                    writeln!(io::stdout(), "{} {words:width$}  {about}", client::command())?;
                }
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}

/// Calls `tool`, which is called `name`, with the inputs `flags` give.
async fn call(client: &Client, tool: &Value, name: &str, flags: &[String]) -> Result<ExitCode> {
    let task = flags.iter().any(|flag| flag == "--task");
    let flags: Vec<String> = flags.iter().filter(|flag| *flag != "--task").cloned().collect();
    let inputs = inputs(client, tool, &flags).await?;
    tasks::call(client, name, inputs, task).await
}

/// A skill's text as this program's person reads it: the network's apps say `one` where they mean the command, as every
/// network's apps are the same text, and it's this program's (`client::command`), `ptc` for PTC's.
fn skill_text(skill: &str) -> String {
    let one = client::command();
    skill
        .replace("`one ", &format!("`{one} "))
        .replace("`one`", &format!("`{one}`"))
        .replace("\n    one ", &format!("\n    {one} "))
        .replace("ln -s one", &format!("ln -s {one}"))
        .replace("one.exe", &format!("{one}.exe"))
        .replace("git-remote-one", &format!("git-remote-{one}"))
        .replace("one::", &format!("{one}::"))
}

/// A tool's answer as this program's person reads it: Git Repos says the address git clones a repo by (`clone`) with
/// the scheme `one::` (`GitRepos.address/1`), and this program's is its command's (`git-remote-` and the scheme, run by git).
fn answer_text(answer: &str) -> String {
    answer.replace("\"clone\":\"one::", &format!("\"clone\":\"{}::", client::command()))
}

/// The words that show a skill, from its address (`core/runtime/src/serve/skills.rs`): an app's own,
/// `skill://<app>/<its own
/// name>/SKILL.md`, by the app's name; one of its `skills/` by the app's name and the skill's; and One Core's
/// own, `skill://<name>/SKILL.md`, by its name.
fn uri_words(uri: &str) -> Vec<&str> {
    let path = uri.strip_prefix("skill://").and_then(|uri| uri.strip_suffix("/SKILL.md")).unwrap_or_default();
    match path.split('/').collect::<Vec<_>>().as_slice() {
        [app, _own] => vec![app],
        [app, .., name] => vec![app, name],
        parts => parts.to_vec(),
    }
}

/// A tool's inputs from the command line: `--name value`, typed as the tool says (`value`), or `--name-from path`
/// to read the value from a file. A list takes its items one after another, or again with each `--name`.
/// `--no-name` is nothing (`null`) for an input that takes it, and `false` for one that's true or false, which
/// `--name` alone is `true` for. A file for an input that says it's an upload (its schema's `format`) is sent to
/// where the network keeps it, and the input is the name it was given there.
async fn inputs(client: &Client, tool: &Value, flags: &[String]) -> Result<Value> {
    let known = &tool["inputSchema"]["properties"];
    let mut inputs = Map::new();
    let mut flags = flags.iter().peekable();
    while let Some(flag) = flags.next() {
        let Some(name) = flag.strip_prefix("--") else {
            return Err(refused(format!("`{flag}` isn't an input: write --name value")));
        };
        if let Some(none) =
            name.strip_prefix("no-").filter(|none| known.get(name).is_none() && known.get(none).is_some())
        {
            let value = match kinds(&known[none]) {
                kinds if kinds.contains(&"null") => Value::Null,
                kinds if kinds.contains(&"boolean") => Value::Bool(false),
                _ => return Err(refused(format!("--{none} can't be nothing. Leave it out, or give it {}.", takes(&known[none])))),
            };
            inputs.insert(none.to_owned(), value);
            continue;
        }
        let (name, from_file) = match name.strip_suffix("-from") {
            Some(name) if known.get(name).is_some() => (name, true),
            _ => (name, false),
        };
        let Some(schema) = known.get(name) else {
            return Err(refused(format!("It has no input named `{name}`. --help shows them.")));
        };
        let kinds = kinds(schema);
        let value = match flags.next_if(|next| !next.starts_with("--")) {
            None if kinds.contains(&"boolean") => Value::Bool(true),
            None => return Err(refused(format!("--{name} needs {}", takes(schema)))),
            Some(path) if from_file && schema["format"] == "upload" => {
                let file = fs::read(path).map_err(|err| refused(format!("couldn't read {path}: {err}")))?;
                let app = tool["name"].as_str().and_then(|tool| tool.split('_').next()).unwrap_or_default();
                Value::String(client.upload(app, file).await?)
            }
            Some(path) if from_file => read(Path::new(path), schema["contentEncoding"] == "base64")?,
            // A list's items are the words up to the next input, unless it's written as JSON.
            Some(word) if kinds.contains(&"array") && !word.starts_with('[') => {
                let mut items = vec![value(name, &schema["items"], word)?];
                while let Some(word) = flags.next_if(|next| !next.starts_with("--")) {
                    items.push(value(name, &schema["items"], word)?);
                }
                match inputs.remove(name) {
                    Some(Value::Array(before)) => Value::Array([before, items].concat()),
                    _ => Value::Array(items),
                }
            }
            Some(word) => value(name, schema, word)?,
        };
        inputs.insert(name.to_owned(), value);
    }
    needed(tool, &inputs)?;
    Ok(Value::Object(inputs))
}

/// Refuses a call that leaves out an input its tool says is required, each as the person types it and what it is:
/// `--command is needed: the command line, run by sh -c … (see one remote-shell run --help).`
fn needed(tool: &Value, inputs: &Map<String, Value>) -> Result<()> {
    let schema = &tool["inputSchema"];
    let required = schema["required"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut missing: Vec<(String, Option<&str>)> = Vec::new();
    for name in required.iter().filter_map(Value::as_str) {
        if inputs.contains_key(name) {
            continue;
        }
        let input = schema.get("properties").and_then(|props| props.get(name));
        // `device` and `device-name` are this device's, filled in where the call gives none (`client::resolve`); an
        // input of any other kind is the person's to give, so a call without it is missing it.
        if input.is_some_and(|input| matches!(input["format"].as_str(), Some("device" | "device-name"))) {
            continue;
        }
        missing.push((format!("--{name}"), input.and_then(|input| input["description"].as_str())));
    }
    let shown = |(name, said): &(String, Option<&str>)| match said {
        Some(said) => format!("{name} ({})", said.trim_end_matches('.')),
        None => name.clone(),
    };
    let named = match missing.as_slice() {
        [] => return Ok(()),
        [(name, Some(said))] => format!("{name} is needed: {}", said.trim_end_matches('.')),
        [(name, None)] => format!("{name} is needed"),
        several => format!("{} are needed", said_together(&several.iter().map(shown).collect::<Vec<_>>())),
    };
    let words = tool["name"].as_str().unwrap_or_default().replacen('_', " ", 1);
    Err(refused(format!("{named} (see {} {words} --help).", client::command())))
}

/// Names as a sentence has them: `a`, `a and b`, or `a, b and c`.
fn said_together(names: &[String]) -> String {
    match names.split_last() {
        Some((last, [])) => last.clone(),
        Some((last, rest)) => format!("{} and {last}", rest.join(", ")),
        None => String::new(),
    }
}

/// The kinds of value a schema takes, by JSON Schema's names: its `type`, one or several. None for a schema that
/// doesn't say, which takes any JSON.
fn kinds(schema: &Value) -> Vec<&str> {
    match &schema["type"] {
        Value::String(kind) => vec![kind.as_str()],
        Value::Array(kinds) => kinds.iter().filter_map(Value::as_str).collect(),
        _ => vec![],
    }
}

/// One word as a value `schema` takes: a word that's JSON of a kind it takes besides text and nothing is that
/// (`12`, `true`, `["a"]`), and any other word is text, where it takes text. Nothing is `--no-<input>`, so a word
/// is never it, and `null` is the text it says.
fn value(name: &str, schema: &Value, word: &str) -> Result<Value> {
    let kinds = kinds(schema);
    let is = |value: &Value, kind: &str| match kind {
        "integer" => value.is_i64() || value.is_u64(),
        "number" => value.is_number(),
        "boolean" => value.is_boolean(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        _ => false,
    };
    let json = serde_json::from_str::<Value>(word).ok();
    match json.filter(|value| kinds.is_empty() && !value.is_null() || kinds.iter().any(|kind| is(value, kind))) {
        Some(value) => Ok(value),
        None if kinds.is_empty() || kinds.contains(&"string") => Ok(Value::String(word.to_owned())),
        None => Err(refused(format!("--{name} takes {}, which `{word}` isn't", takes(schema)))),
    }
}

/// What a schema takes, as `--help` says it: one of a few as the few, `text`, `a number` and the rest.
fn takes(schema: &Value) -> String {
    let one_of: Vec<&str> = schema["enum"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    if !one_of.is_empty() {
        return one_of.join("|");
    }
    let taken: Vec<String> = kinds(schema)
        .into_iter()
        .filter(|kind| *kind != "null")
        .map(|kind| match kind {
            "string" => "text".to_owned(),
            "integer" => "a whole number".to_owned(),
            "number" => "a number".to_owned(),
            "boolean" => "true|false".to_owned(),
            "array" => format!("{} ...", takes(&schema["items"])),
            _ => "JSON".to_owned(),
        })
        .collect();
    if taken.is_empty() { "JSON".to_owned() } else { taken.join(" or ") }
}

/// A file's text, or a folder as its files by their paths in it, as `client::files` reads a folder: each one's text,
/// or `{"base64": ...}` for one that isn't text, as `deploy` takes an app's files. A file for an input that says
/// it's base64 (its schema's `contentEncoding`) is read as it is and written as that.
pub(crate) fn read(path: &Path, base64: bool) -> Result<Value> {
    let couldnt = |err: std::io::Error| refused(format!("couldn't read {}: {err}", path.display()));
    if base64 {
        return Ok(Value::String(BASE64.encode(&fs::read(path).map_err(couldnt)?)));
    }
    if !path.is_dir() {
        return Ok(Value::String(fs::read_to_string(path).map_err(couldnt)?));
    }
    let mut into = Map::new();
    for file in client::files(path).map_err(|err| refused(format!("couldn't read {}: {err}", path.display())))? {
        let data = fs::read(path.join(&file)).map_err(couldnt)?;
        let value = match String::from_utf8(data) {
            Ok(text) => Value::String(text),
            Err(data) => json!({"base64": BASE64.encode(data.as_bytes())}),
        };
        into.insert(file, value);
    }
    Ok(Value::Object(into))
}

fn usage(tool: &Value) -> Result<()> {
    writeln!(io::stdout(), "{} {}\n", client::command(), tool["name"].as_str().unwrap_or_default().replacen('_', " ", 1))?;
    writeln!(io::stdout(), "{}\n", tool["description"].as_str().unwrap_or_default().trim_end())?;
    let required = tool["inputSchema"]["required"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut inputs: Vec<_> = tool["inputSchema"]["properties"].as_object().into_iter().flatten().collect();
    inputs.sort_by_key(|(name, _)| !required.iter().any(|required| required == *name));
    for (name, input) in inputs {
        let optional = if required.iter().any(|required| required == name) { "" } else { ", optional" };
        let about = input["description"].as_str().unwrap_or_default();
        let none = if kinds(input).contains(&"null") { format!(" or --no-{name}") } else { String::new() };
        writeln!(io::stdout(), "  --{name} <{}{optional}>{none}  {about}", takes(input))?;
    }
    writeln!(io::stdout(), "\nA list takes its items one after another. --no-<input> is nothing, where an input says it takes that.")?;
    writeln!(io::stdout(), "--<input>-from <path> reads an input from a file, or from a folder's files that git doesn't ignore.")?;
    Ok(())
}
