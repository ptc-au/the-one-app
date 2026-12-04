//! The AI plans signed in on this computer or server, read from the providers themselves, as a tool of the device's
//! own (`ai-usage_read`) that AI Usage (the app `ai-usage`) asks each of its person's devices: Claude Code's own
//! sign-in and every account claude-swap keeps, Codex's and OpenCode Go's, where those tools keep them. It asks each
//! provider for that account's numbers and gives back only those: used percent, reset times, per-model windows and
//! the plan. A token never leaves it, not in an answer, a log or an error.
//!
//! It only reads, and never renews a sign-in: renewing one would sign out the tool it belongs to. One whose access
//! token ran out says so, and renews the next time its tool is used. An account claude-swap has switched off isn't
//! read, and one its provider rate limits isn't asked again until the provider's `retry-after` has passed: this
//! process keeps when each may be asked again.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use std::{env, fs};

use anyhow::{Result, bail};
use futures_util::future::BoxFuture;
use serde_json::{Value, json};

const CLAUDE: &str = "https://api.anthropic.com/api/oauth/usage";
const CODEX: &str = "https://chatgpt.com/backend-api/wham/usage";
const OPENCODE: &str = "https://opencode.ai/zen/go/v1/usage";

/// How long a provider may take to answer.
const ANSWERS: Duration = Duration::from_secs(15);

/// An account, by its provider, email and organization.
type Key = (String, String, String);

/// When each rate-limited account may be asked again, in milliseconds.
static HELD: Mutex<Option<HashMap<Key, u64>>> = Mutex::new(None);

/// This device's reader.
pub struct Reader;

impl crate::DeviceTools for Reader {
    fn app(&self) -> &'static str {
        "ai-usage"
    }

    /// AI Usage's server reads each device's plans for any call of its own, which only reads.
    fn allows(&self, _tool: &str, _arguments: &Value, call: &crate::signed::Call) -> bool {
        crate::signed::of(&["ai-usage"], call)
    }

    fn call<'a>(&'a self, tool: &'a str, _arguments: Value) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            let answer = match tool {
                "about" => json!({"name": crate::name(), "os": env::consts::OS}),
                "read" => json!({"accounts": read().await?}),
                _ => bail!("this device has no tool ai-usage_{tool}"),
            };
            Ok(json!({"content": [{"type": "text", "text": answer.to_string()}], "structuredContent": answer}))
        })
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

/// An account signed in here, which provider it's with and how to ask it: never said as it is, for its token.
struct Account {
    provider: &'static str,
    tool: &'static str,
    email: String,
    org: String,
    active: bool,
    disabled: bool,
    plan: Option<String>,
    token: String,
    expires_at: Option<u64>,
    account_id: String,
}

impl Account {
    fn new(provider: &'static str, tool: &'static str, token: String) -> Self {
        Self { provider, tool, email: String::new(), org: String::new(), active: true, disabled: false, plan: None, token, expires_at: None, account_id: String::new() }
    }

    fn title(&self) -> &'static str {
        match self.provider {
            "claude" => "Claude",
            "codex" => "Codex",
            _ => "OpenCode",
        }
    }

    /// What's said of the account, without its token.
    fn said(&self) -> Value {
        let label = if self.email.is_empty() {
            String::new()
        } else if self.org.is_empty() || self.org.ends_with("'s Organization") {
            format!("Personal · {}", self.email)
        } else {
            format!("{} · {}", self.org, self.email)
        };
        json!({"provider": self.provider, "account": label, "email": self.email, "active": self.active, "disabled": self.disabled, "plan": self.plan})
    }

    fn key(&self) -> Key {
        (self.provider.to_owned(), self.email.clone(), self.org.clone())
    }
}

/// Every plan signed in here, each read from its provider: `provider`, `account`, `email`, `active` (the one its tool
/// is signed in to now), `disabled`, `plan`, and its `session`, `weekly` and `monthly` windows (`used` percent,
/// `resets_at` in milliseconds), its per-model `models`, its `extra` usage and a `note` ("Plan ended"), or an `error`
/// saying why it couldn't be read. A disabled account has no windows: it isn't read.
async fn read() -> Result<Vec<Value>> {
    let web = crate::web()?;
    let accounts = tokio::task::spawn_blocking(accounts).await?;
    let reads = accounts.iter().map(|account| reading(&web, account));
    Ok(futures_util::future::join_all(reads).await)
}

async fn reading(web: &reqwest::Client, account: &Account) -> Value {
    let mut said = account.said();
    let held = HELD.lock().expect("no reading panics").as_ref().and_then(|held| held.get(&account.key()).copied()).unwrap_or(0);
    let error = if account.disabled {
        return said;
    } else if held > now() {
        format!("rate limited by {}", account.title())
    } else if let Some(ended) = account.expires_at.filter(|ended| *ended < now()) {
        format!("its sign-in ran out {} ago; it renews when {} is next used", ago(ended), account.tool)
    } else {
        match fetch(web, account).await {
            Ok(read) => {
                said.as_object_mut().expect("it's an object").extend(read.as_object().cloned().unwrap_or_default());
                return said;
            }
            Err(Problem::Limited(seconds)) => {
                if let Some(seconds) = seconds {
                    HELD.lock().expect("no reading panics").get_or_insert_default().insert(account.key(), now() + seconds * 1000);
                }
                format!("rate limited by {}", account.title())
            }
            Err(Problem::Said(why)) => why,
        }
    };
    said["error"] = json!(error);
    said
}

fn ago(at: u64) -> String {
    let minutes = now().saturating_sub(at) / 60_000;
    match minutes {
        0..60 => format!("{minutes} min"),
        60..1440 => format!("{} h", minutes / 60),
        _ => format!("{} d", minutes / 1440),
    }
}

fn home() -> Option<PathBuf> {
    dirs::home_dir()
}

fn variable(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

fn data_home() -> Option<PathBuf> {
    variable("XDG_DATA_HOME").map(PathBuf::from).or_else(|| Some(home()?.join(".local/share")))
}

fn json_file(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

/// The accounts signed in here: claude-swap's, or Claude Code's own where it has none; Codex's; OpenCode Go's.
fn accounts() -> Vec<Account> {
    let mut claude = claude_swap();
    if claude.is_empty() {
        claude.extend(claude_code());
    }
    claude.into_iter().chain(codex()).chain(opencode()).collect()
}

/// The OAuth fields of Claude's credentials: its access token and when it runs out.
fn oauth(text: &str) -> Option<(String, Option<u64>)> {
    let credentials: Value = serde_json::from_str(text).ok()?;
    let oauth = &credentials["claudeAiOauth"];
    Some((oauth["accessToken"].as_str()?.to_owned(), oauth["expiresAt"].as_u64()))
}

/// A Keychain item's text, on a Mac: what `security find-generic-password -w` gives.
#[cfg(target_os = "macos")]
fn keychain(service: &str, account: &str) -> Option<String> {
    let found = std::process::Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", service, "-a", account, "-w"])
        .output()
        .ok()?;
    found.status.success().then(|| String::from_utf8_lossy(&found.stdout).trim().to_owned())
}

#[cfg(not(target_os = "macos"))]
fn keychain(_service: &str, _account: &str) -> Option<String> {
    None
}

/// Claude Code's folder, and its .claude.json, which says who it's signed in as: in that folder when
/// CLAUDE_CONFIG_DIR names one, and in the home folder otherwise.
fn claude_config() -> Option<(PathBuf, PathBuf)> {
    match variable("CLAUDE_CONFIG_DIR") {
        Some(dir) => Some((PathBuf::from(&dir), PathBuf::from(dir).join(".claude.json"))),
        None => Some((home()?.join(".claude"), home()?.join(".claude.json"))),
    }
}

/// claude-swap's accounts in its rotation order, from its sequence.json, each one's credentials from its own file
/// (base64'd JSON) or, on a Mac, its Keychain item. Its folder is $XDG_DATA_HOME/claude-swap, or on a Mac
/// ~/.claude-swap-backup. The active one is the one Claude Code is signed in to now, by its account and organization.
fn claude_swap() -> Vec<Account> {
    let Some((_, settings)) = claude_config() else { return Vec::new() };
    let me = json_file(&settings).map(|settings| settings["oauthAccount"].clone()).unwrap_or_default();
    let folders = [data_home().map(|data| data.join("claude-swap")), home().map(|home| home.join(".claude-swap-backup"))];
    let Some(dir) = folders.into_iter().flatten().find(|dir| dir.join("sequence.json").is_file()) else { return Vec::new() };
    let Some(sequence) = json_file(&dir.join("sequence.json")) else { return Vec::new() };
    let Some(accounts) = sequence["accounts"].as_object() else { return Vec::new() };
    let mut order: Vec<String> = sequence["sequence"].as_array().into_iter().flatten().map(|n| n.as_str().map_or_else(|| n.to_string(), str::to_owned)).collect();
    let rest: Vec<String> = accounts.keys().filter(|key| !order.contains(key)).cloned().collect();
    order.extend(rest);
    order
        .iter()
        .filter_map(|n| {
            let meta = accounts.get(n)?;
            let email = meta["email"].as_str().unwrap_or_default();
            let (token, expires_at) = oauth(&swap_credentials(&dir, n, email)?)?;
            let mut account = Account::new("claude", "Claude Code", token);
            account.email = email.to_owned();
            account.org = meta["organizationName"].as_str().unwrap_or_default().to_owned();
            account.active = !me["accountUuid"].is_null() && meta["uuid"] == me["accountUuid"] && meta["organizationUuid"] == me["organizationUuid"];
            account.disabled = meta["disabled"] == true;
            account.expires_at = expires_at;
            Some(account)
        })
        .collect()
}

fn swap_credentials(dir: &Path, n: &str, email: &str) -> Option<String> {
    match fs::read_to_string(dir.join("credentials").join(format!(".creds-{n}-{email}.enc"))) {
        Ok(text) => {
            let decoded = data_encoding::BASE64.decode(text.trim().as_bytes()).ok()?;
            String::from_utf8(decoded).ok()
        }
        Err(_) => keychain("claude-swap", &format!("account-{n}-{email}")),
    }
}

/// Claude Code's own sign-in: .credentials.json in its folder (on a Mac, its Keychain item).
fn claude_code() -> Option<Account> {
    let (config, settings) = claude_config()?;
    let text = fs::read_to_string(config.join(".credentials.json")).ok().or_else(|| keychain("Claude Code-credentials", &variable("USER").unwrap_or_default()))?;
    let (token, expires_at) = oauth(&text)?;
    let me = json_file(&settings).map(|settings| settings["oauthAccount"].clone()).unwrap_or_default();
    let mut account = Account::new("claude", "Claude Code", token);
    account.email = me["emailAddress"].as_str().unwrap_or_default().to_owned();
    account.org = me["organizationName"].as_str().unwrap_or_default().to_owned();
    account.expires_at = expires_at;
    Some(account)
}

/// Codex's sign-in: auth.json's access token and account id, its email and plan in the id token's claims.
fn codex() -> Option<Account> {
    let dir = variable("CODEX_HOME").map(PathBuf::from).or_else(|| Some(home()?.join(".codex")))?;
    let auth = json_file(&dir.join("auth.json"))?;
    let tokens = &auth["tokens"];
    let mut account = Account::new("codex", "Codex", tokens["access_token"].as_str()?.to_owned());
    let claims = claims(tokens["id_token"].as_str().unwrap_or_default());
    account.email = claims["email"].as_str().unwrap_or_default().to_owned();
    let plan = &claims["https://api.openai.com/auth"]["chatgpt_plan_type"];
    account.plan = plan.as_str().or(claims["chatgpt_plan_type"].as_str()).map(str::to_owned);
    account.account_id = tokens["account_id"].as_str().unwrap_or_default().to_owned();
    Some(account)
}

/// A JWT's claims, unchecked: it's this machine's own file, and only its email and plan are read.
fn claims(jwt: &str) -> Value {
    let part = jwt.split('.').nth(1).unwrap_or_default();
    data_encoding::BASE64URL_NOPAD.decode(part.as_bytes()).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default()
}

/// OpenCode Go's key: auth.json where older OpenCode kept it, or the credential table of its opencode.db.
fn opencode() -> Option<Account> {
    let dir = data_home()?.join("opencode");
    let auth = json_file(&dir.join("auth.json")).unwrap_or_default();
    let key = [&auth["opencode"]["key"], &auth["opencode"]["access"], &auth["opencodego"]["key"]].into_iter().find_map(Value::as_str);
    match key {
        Some(key) => Some(go(key.to_owned(), String::new())),
        None if dir.join("opencode.db").is_file() => opencode_db(&dir.join("opencode.db")),
        None => None,
    }
}

fn go(key: String, email: String) -> Account {
    let mut account = Account::new("opencodego", "OpenCode", key);
    account.email = email;
    account.plan = Some("Go".to_owned());
    account
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn opencode_db(path: &Path) -> Option<Account> {
    let db = rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let value: String = db.query_row("select value from credential where integration_id = 'opencode-go' limit 1", [], |row| row.get(0)).ok()?;
    let key = serde_json::from_str::<Value>(&value).ok()?["key"].as_str()?.to_owned();
    let email: Option<String> = db.query_row("select email from account limit 1", [], |row| row.get(0)).ok().flatten();
    Some(go(key, email.unwrap_or_default()))
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn opencode_db(_path: &Path) -> Option<Account> {
    None
}

/// Why an account couldn't be read, in words of its own, never the request's.
enum Problem {
    /// The provider rate limits it, and its `retry-after` in seconds if it said.
    Limited(Option<u64>),
    Said(String),
}

/// A GET with the account's token, only ever to its provider's own usage endpoint.
async fn get(web: &reqwest::Client, account: &Account, url: &str, headers: &[(&str, &str)]) -> Result<Value, Problem> {
    let mut request = web.get(url).timeout(ANSWERS).bearer_auth(&account.token);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = request.send().await.map_err(|_| Problem::Said(format!("{} couldn't be reached", account.title())))?;
    match response.status().as_u16() {
        200 => response.json().await.map_err(|_| Problem::Said(format!("{} answered with something that isn't JSON", account.title()))),
        401 | 403 => Err(Problem::Said(format!("its sign-in was refused; it renews when {} is next used", account.tool))),
        429 => Err(Problem::Limited(response.headers().get("retry-after").and_then(|value| value.to_str().ok()?.parse().ok()))),
        _ => Err(Problem::Said(format!("{} couldn't be reached", account.title()))),
    }
}

fn window(used: &Value, resets: &Value) -> Value {
    json!({"used": if used.is_number() { used } else { &Value::Null }, "resets_at": ms(resets)})
}

/// An ISO 8601 time, or unix seconds or milliseconds, as milliseconds.
fn ms(value: &Value) -> Option<u64> {
    let seconds_or_ms = |n: u64| if n < 1_000_000_000_000 { n * 1000 } else { n };
    match value {
        Value::Number(n) => n.as_u64().or_else(|| n.as_f64().map(|f| f as u64)).map(seconds_or_ms),
        Value::String(text) => match text.parse::<jiff::Timestamp>() {
            Ok(at) => u64::try_from(at.as_millisecond()).ok(),
            Err(_) => text.parse().ok().map(seconds_or_ms),
        },
        _ => None,
    }
}

async fn fetch(web: &reqwest::Client, account: &Account) -> Result<Value, Problem> {
    match account.provider {
        "claude" => {
            let read = get(web, account, CLAUDE, &[("anthropic-beta", "oauth-2025-04-20"), ("user-agent", "claude-code/2.0")]).await?;
            let windows = |key: &str| window(&read[key]["utilization"], &read[key]["resets_at"]);
            let models: Vec<Value> = [("seven_day_sonnet", "Sonnet"), ("seven_day_opus", "Opus")]
                .into_iter()
                .filter(|(key, _)| read[key].is_object())
                .map(|(key, name)| json!({"name": name, "used": read[key]["utilization"], "resets_at": ms(&read[key]["resets_at"])}))
                .collect();
            let extra = &read["extra_usage"];
            // A Claude plan always has a session and a weekly window; an account without either has none.
            let ended = read["five_hour"].is_null() && read["seven_day"].is_null();
            Ok(json!({
                "note": ended.then_some("Plan ended"),
                "session": windows("five_hour"),
                "weekly": windows("seven_day"),
                "monthly": window(&Value::Null, &Value::Null),
                "models": models,
                "extra": extra.is_object().then(|| json!({"used": extra["used_credits"], "limit": extra["monthly_limit"]})),
            }))
        }
        "codex" => {
            let read = get(web, account, CODEX, &[("chatgpt-account-id", &account.account_id), ("user-agent", "codex/1.0")]).await?;
            let windows = |key: &str| window(&read["rate_limit"][key]["used_percent"], &read["rate_limit"][key]["reset_at"]);
            let (session, weekly) = (windows("primary_window"), windows("secondary_window"));
            if session["used"].is_null() && weekly["used"].is_null() {
                return Err(Problem::Said("Codex's usage endpoint gave no windows".to_owned()));
            }
            let mut said = json!({"session": session, "weekly": weekly, "monthly": window(&Value::Null, &Value::Null), "models": []});
            if let Some(plan) = read["plan_type"].as_str().filter(|plan| !plan.is_empty()) {
                said["plan"] = json!(plan);
            }
            Ok(said)
        }
        _ => {
            let read = get(web, account, OPENCODE, &[("user-agent", "opencode/2.2.5")]).await?;
            let windows = |key: &str| window(&read["usage"][key]["percent"], &read["usage"][key]["resetsAt"]);
            let (session, weekly) = (windows("rolling"), windows("weekly"));
            if session["used"].is_null() && weekly["used"].is_null() {
                return Err(Problem::Said("OpenCode's usage endpoint gave no windows".to_owned()));
            }
            Ok(json!({"session": session, "weekly": weekly, "monthly": windows("monthly"), "models": []}))
        }
    }
}
