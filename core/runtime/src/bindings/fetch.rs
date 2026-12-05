//! The `env.FETCH(url, { vault, account?, onBehalfOf?, query? })` runtime binding.
//!
//! Apps never see secrets and never choose where a request runs:
//! - No `{ vault }` → [`FetchPath::Direct`] (plain HTTP fetch).
//! - Running on a person's own device (`RuntimeLocation::Device { user }`) for an item owned by that same person
//!   → [`FetchPath::DeviceLocal`]: opens the item locally with the person's AES-256-GCM key, injects the secret by
//!   item type (`header`, `query`, `oauth_bearer` with direct OAuth refresh), blots secrets from the response, and
//!   makes the request directly with no edge hop.
//! - Network/group items, or any item when running on a server (`RuntimeLocation::Server`)
//!   → [`FetchPath::Edge`]: sends an Ed25519-signed (`one/ask/1`) request to `<edge>/vault/fetch`, persists any
//!   refreshed sealed OAuth tokens from `x-one-vault-refreshed`, and returns the response. Each request carries a
//!   nonce the edge spends once. From a device, it carries a call the device signs for that request alone (`uses`:
//!   the item, host, method and body's SHA-256), which the edge spends once too; a server, which holds no key of its
//!   person's, passes on the call they signed. What the edge refuses is an error, never taken for the site's answer.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD as B64_URL};
use ed25519_dalek::{Signer, SigningKey};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use url::Url;

const REFRESH_SKEW_MS: u64 = 60_000;
const ALLOWED_METHODS: &[&str] = &["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];

/// Where this runtime instance is executing.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum RuntimeLocation {
    /// A person's own device (phone, laptop, desktop), authenticated as `user` (e.g. `"users/alice"`).
    Device { user: String },
    /// A network server (home server or Cloudflare Container).
    Server,
}

/// Which path `env.FETCH` takes. Chosen solely by runtime location and Vault item owner; never by app code.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FetchPath {
    /// Plain HTTP fetch with no Vault item.
    Direct,
    /// Open the person's own item on their own device with their key and fetch directly (no edge hop).
    DeviceLocal,
    /// Send a signed request to the network edge `/vault/fetch`.
    Edge,
}

/// Pure routing decision: where a call takes which path.
pub fn choose_path(location: &RuntimeLocation, vault_item_owner: Option<&str>) -> FetchPath {
    match (location, vault_item_owner) {
        (_, None) => FetchPath::Direct,
        (RuntimeLocation::Device { user }, Some(owner)) if owner == user => FetchPath::DeviceLocal,
        (_, Some(_)) => FetchPath::Edge,
    }
}

/// Extracts the owner (`users/<name>`, `groups/<name>`, or `network`) from a Vault artifact path.
pub fn item_owner(artifact: &str) -> Option<&str> {
    let (owner, rest) = artifact.split_once("/made/vault/")?;
    if rest.is_empty() || rest.contains('/') {
        return None;
    }
    if owner == "network"
        || owner.strip_prefix("users/").is_some_and(|u| !u.is_empty() && !u.contains('/'))
        || owner.strip_prefix("groups/").is_some_and(|g| !g.is_empty() && !g.contains('/'))
    {
        Some(owner)
    } else {
        None
    }
}

/// Deduplicated, sorted union of OAuth scopes declared across apps.
pub fn merge_scopes(scopes: &[String]) -> Vec<String> {
    let mut set = BTreeSet::new();
    for entry in scopes {
        for part in entry.split_whitespace() {
            if !part.is_empty() {
                set.insert(part.to_string());
            }
        }
    }
    set.into_iter().collect()
}

pub fn needs_scope_refresh(requested: &[String], granted: Option<&[String]>) -> bool {
    let Some(granted) = granted else {
        return false;
    };
    if requested.is_empty() {
        return false;
    }
    let have: BTreeSet<String> = merge_scopes(granted).into_iter().collect();
    merge_scopes(requested).iter().any(|s| !have.contains(s))
}

/// A field as passed to the edge `/vault/fetch` route.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EdgeGiven {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sealed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hosts: Option<Vec<String>>,
}

/// OAuth configuration for `oauth_bearer` items (both device-local and edge paths).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthConfig {
    pub token_url: String,
    pub client_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<EdgeGiven>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<EdgeGiven>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scopes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub granted_scopes: Option<Vec<String>>,
    pub hosts: Vec<String>,
}

/// How an item's secret is injected into an outside HTTP request.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum VaultAuth {
    Header {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        prefix: Option<String>,
        field: String,
    },
    Query {
        param: String,
        field: String,
    },
    OauthBearer {
        #[serde(skip_serializing_if = "Option::is_none")]
        field: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        oauth: Option<OAuthConfig>,
    },
}

/// A field stored on a person's own device: plaintext (non-secret) or AES-256-GCM encrypted with the item's key.
#[derive(Clone, Debug)]
pub enum LocalField {
    Plain(String),
    Encrypted { nonce_and_ct: Vec<u8>, aad: String },
}

/// A person's own Vault item opened locally on their own device.
#[derive(Clone, Debug)]
pub struct LocalVaultItem {
    pub artifact: String,
    pub owner: String,
    pub key: [u8; 32],
    pub hosts: Vec<String>,
    pub auth: VaultAuth,
    pub fields: BTreeMap<String, LocalField>,
    pub local_oauth_refresh_token: Option<LocalField>,
    pub local_oauth_client_secret: Option<LocalField>,
}

/// A Vault item whose secrets are sealed to the network edge.
#[derive(Clone, Debug)]
pub struct EdgeVaultItem {
    pub artifact: String,
    pub owner: String,
    pub auth: VaultAuth,
    pub fields: BTreeMap<String, EdgeGiven>,
}

/// Resolved Vault item for either the device-local path or the edge path.
#[derive(Clone, Debug)]
pub enum ResolvedItem {
    Local(LocalVaultItem),
    Edge(EdgeVaultItem),
}

impl ResolvedItem {
    pub fn owner(&self) -> &str {
        match self {
            ResolvedItem::Local(i) => &i.owner,
            ResolvedItem::Edge(i) => &i.owner,
        }
    }
}

/// Sealed tokens returned by `/vault/fetch` in `x-one-vault-refreshed`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct SealedField {
    pub sealed: String,
    pub length: usize,
    pub sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct RefreshedTokens {
    pub sealed: BTreeMap<String, SealedField>,
    pub expires_in: Option<u64>,
    pub scope: Option<String>,
    pub token_type: Option<String>,
}

/// Input to `env.FETCH(url, init)` as deserialized from V8.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchRequest {
    pub url: String,
    #[serde(default = "default_method")]
    pub method: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub body_base64: Option<String>,
    #[serde(default)]
    pub query: Option<BTreeMap<String, Value>>,
    #[serde(default)]
    pub vault: Option<String>,
    #[serde(default)]
    pub account: Option<String>,
    #[serde(default)]
    pub on_behalf_of: Option<String>,
    #[serde(default)]
    pub timeout: Option<u64>,
}

fn default_method() -> String {
    "GET".to_string()
}

/// Response returned to V8 for `env.FETCH`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct FetchResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_base64: Option<String>,
}

/// Explicit per-call context (never hidden in process state).
#[derive(Clone, Debug)]
pub struct FetchContext {
    pub subject: Option<String>,
    pub background: bool,
    pub signed: Option<Value>,
    pub now_ms: u64,
}

/// Low-level HTTP request/response passed through [`HttpTransport`] (so tests & replay control all network I/O).
#[derive(Clone, Debug)]
pub struct RawHttpRequest {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub timeout_secs: u64,
}

#[derive(Clone, Debug)]
pub struct RawHttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

pub trait HttpTransport: Send + Sync {
    fn send(&self, req: RawHttpRequest) -> Result<RawHttpResponse, String>;
}

/// Production HTTP transport over `ureq`, with redirects disabled (`max_redirects(0)`) so secrets never leak.
pub struct UreqTransport;

impl HttpTransport for UreqTransport {
    fn send(&self, req: RawHttpRequest) -> Result<RawHttpResponse, String> {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_global(Some(std::time::Duration::from_secs(req.timeout_secs)))
            .build()
            .into();
        let mut builder = ureq::http::Request::builder().method(req.method.as_str()).uri(&req.url);
        for (k, v) in &req.headers {
            builder = builder.header(k.as_str(), v.as_str());
        }
        let body = req.body.unwrap_or_default();
        let http_req = builder.body(body).map_err(|e| e.to_string())?;
        let mut res = agent.run(http_req).map_err(|e| e.to_string())?;
        let status = res.status().as_u16();
        let headers = res
            .headers()
            .iter()
            .map(|(k, v)| (k.as_str().to_lowercase(), v.to_str().unwrap_or_default().to_string()))
            .collect();
        let bytes = res.body_mut().read_to_vec().map_err(|e| e.to_string())?;
        Ok(RawHttpResponse { status, headers, body: bytes })
    }
}

/// Resolves `{ vault, account? }` for a call and persists refreshed OAuth tokens.
pub trait VaultResolver: Send + Sync {
    fn resolve(&self, vault: &str, account: Option<&str>, subject: Option<&str>) -> Result<ResolvedItem, String>;

    fn save_local_tokens(
        &self,
        _artifact: &str,
        _access_token: &str,
        _refresh_token: Option<&str>,
        _expires_at: Option<u64>,
        _scope: Option<&str>,
    ) -> Result<(), String> {
        Ok(())
    }

    fn save_edge_tokens(&self, _artifact: &str, _refreshed: &RefreshedTokens) -> Result<(), String> {
        Ok(())
    }
}

/// Signs requests from any runtime (server or device) to the network edge `/vault/fetch` using `one/ask/1`.
#[derive(Clone)]
pub struct EdgeSigner {
    pub edge_url: String,
    pub signing_key: SigningKey,
    pub outside: Option<BTreeMap<String, String>>,
}

impl EdgeSigner {
    pub fn public_key_hex(&self) -> String {
        hex::encode(self.signing_key.verifying_key().to_bytes())
    }

    /// Produces `(one-key, one-at, one-signature)` matching `core/edge/ask.ts`.
    pub fn sign(&self, path: &str, at_ms: u64, body: &[u8]) -> (String, String, String) {
        let at = at_ms.to_string();
        let head = format!("one/ask/1\n{path}\n{at}\n");
        let mut msg = Vec::with_capacity(head.len() + body.len());
        msg.extend_from_slice(head.as_bytes());
        msg.extend_from_slice(body);
        let sig = self.signing_key.sign(&msg);
        (self.public_key_hex(), at, hex::encode(sig.to_bytes()))
    }
}

/// Encrypts a Vault field value with the person's 32-byte AES-256-GCM item key (12-byte nonce + ciphertext + tag).
pub fn seal_local_field(key: &[u8; 32], aad: &str, plaintext: &str) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    let mut nonce_bytes = [0u8; 12];
    getrandom::fill(&mut nonce_bytes).map_err(|e| e.to_string())?;
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload { msg: plaintext.as_bytes(), aad: aad.as_bytes() },
        )
        .map_err(|_| "failed to encrypt local Vault field".to_string())?;
    let mut out = Vec::with_capacity(12 + ct.len());
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Decrypts a Vault field encrypted with [`seal_local_field`].
pub fn open_local_field(key: &[u8; 32], aad: &str, blob: &[u8]) -> Result<String, String> {
    if blob.len() < 28 {
        return Err("local Vault field ciphertext too short".to_string());
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    let plain = cipher
        .decrypt(
            Nonce::from_slice(&blob[..12]),
            Payload { msg: &blob[12..], aad: aad.as_bytes() },
        )
        .map_err(|_| "failed to decrypt local Vault field".to_string())?;
    String::from_utf8(plain).map_err(|_| "local Vault field is not valid UTF-8".to_string())
}

fn open_field(key: &[u8; 32], field: &LocalField) -> Result<String, String> {
    match field {
        LocalField::Plain(v) => Ok(v.clone()),
        LocalField::Encrypted { nonce_and_ct, aad } => open_local_field(key, aad, nonce_and_ct),
    }
}

/// Validates HTTPS, no userinfo, and extracts `host[:port]` (omitting `:443`).
pub fn check_site(url: &Url) -> Result<String, String> {
    if url.scheme() != "https" {
        return Err("A request goes to an https address.".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("A request names nobody before its site, as user@ would.".to_string());
    }
    let host = url.host_str().ok_or("URL has no host")?;
    Ok(match url.port() {
        Some(p) if p != 443 => format!("{host}:{p}"),
        _ => host.to_string(),
    })
}

fn check_allowed_host(url: &Url, hosts: &[String], field: &str) -> Result<(), String> {
    let to = check_site(url)?;
    if !hosts.iter().any(|h| h == &to) {
        return Err(format!("{field} is used only with {}, and that's {to}.", hosts.join(", ")));
    }
    Ok(())
}

fn append_query(url: &mut Url, query: &Option<BTreeMap<String, Value>>) {
    let Some(map) = query else { return };
    let mut pairs = url.query_pairs_mut();
    for (k, v) in map {
        match v {
            Value::Null => {}
            Value::Array(items) => {
                for item in items {
                    if let Some(s) = json_query_str(item) {
                        pairs.append_pair(k, &s);
                    }
                }
            }
            other => {
                if let Some(s) = json_query_str(other) {
                    pairs.append_pair(k, &s);
                }
            }
        }
    }
}

fn json_query_str(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::String(s) if s.is_empty() => None,
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        other => Some(other.to_string()),
    }
}

fn secret_forms(secret: &str) -> Vec<String> {
    if secret.is_empty() {
        return vec![];
    }
    let bytes = secret.as_bytes();
    let b64 = B64.encode(bytes);
    let b64_nopad = b64.trim_end_matches('=').to_string();
    let b64_url = B64_URL.encode(bytes);
    let json_escaped = serde_json::to_string(secret).unwrap_or_default();
    let json_inner = json_escaped.strip_prefix('"').and_then(|s| s.strip_suffix('"')).unwrap_or(secret).to_string();
    let url_encoded: String = url::form_urlencoded::byte_serialize(bytes).collect();
    // As JavaScript's encodeURIComponent writes a space.
    let uri_component = url_encoded.replace('+', "%20");
    let b64_url_padded = b64.replace('+', "-").replace('/', "_");
    let mut forms = vec![secret.to_string(), json_inner, url_encoded, uri_component, b64, b64_nopad, b64_url, b64_url_padded];
    forms.sort_by(|a, b| b.len().cmp(&a.len()));
    forms.dedup();
    forms
}

/// `bytes` with every form of `secrets` blotted out, whatever they are: a site chooses its content type.
fn blot(bytes: &[u8], secrets: &[String]) -> Vec<u8> {
    let mut forms: Vec<String> = secrets.iter().flat_map(|s| secret_forms(s)).collect();
    forms.sort_by(|a, b| b.len().cmp(&a.len()));
    forms.dedup();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        match forms.iter().find(|form| bytes[at..].starts_with(form.as_bytes())) {
            Some(form) => {
                out.extend_from_slice(b"[secret]");
                at += form.len();
            }
            None => {
                out.push(bytes[at]);
                at += 1;
            }
        }
    }
    out
}

fn blot_text(text: &str, secrets: &[String]) -> String {
    String::from_utf8_lossy(&blot(text.as_bytes(), secrets)).into_owned()
}

/// The `env.FETCH` runtime binding, choosing automatically between Direct, DeviceLocal, and Edge paths.
pub struct FetchBinding {
    pub location: RuntimeLocation,
    pub resolver: Arc<dyn VaultResolver>,
    pub edge: Option<EdgeSigner>,
    pub transport: Arc<dyn HttpTransport>,
}

impl FetchBinding {
    pub fn fetch(&self, req: &FetchRequest, ctx: &FetchContext) -> Result<FetchResponse, String> {
        let method = req.method.to_uppercase();
        if !ALLOWED_METHODS.contains(&method.as_str()) {
            return Err("Method must be GET, POST, PUT, PATCH, DELETE or HEAD.".to_string());
        }

        let Some(vault_name) = req.vault.as_deref() else {
            return self.fetch_direct(req, &method);
        };

        let resolved = self.resolver.resolve(vault_name, req.account.as_deref(), ctx.subject.as_deref())?;
        match choose_path(&self.location, Some(resolved.owner())) {
            FetchPath::Direct => self.fetch_direct(req, &method),
            FetchPath::DeviceLocal => match resolved {
                ResolvedItem::Local(item) => self.fetch_device_local(req, &method, &item, ctx),
                // Fallback if the device doesn't have the local key yet: route through edge with device signature.
                ResolvedItem::Edge(item) => self.fetch_edge(req, &method, &item, ctx),
            },
            FetchPath::Edge => match resolved {
                ResolvedItem::Edge(item) => self.fetch_edge(req, &method, &item, ctx),
                ResolvedItem::Local(_) => Err("Server or non-owner runtime cannot open a local Vault item directly.".to_string()),
            },
        }
    }

    fn fetch_direct(&self, req: &FetchRequest, method: &str) -> Result<FetchResponse, String> {
        let mut url = Url::parse(&req.url).map_err(|e| format!("invalid url: {e}"))?;
        append_query(&mut url, &req.query);
        let body = if method == "GET" || method == "HEAD" {
            None
        } else if let Some(b64) = &req.body_base64 {
            Some(B64.decode(b64).map_err(|e| e.to_string())?)
        } else {
            req.body.as_ref().map(|s| s.as_bytes().to_vec())
        };
        let headers: Vec<(String, String)> = req.headers.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let raw = self.transport.send(RawHttpRequest {
            url: url.to_string(),
            method: method.to_string(),
            headers,
            body,
            timeout_secs: req.timeout.unwrap_or(30),
        })?;
        Ok(raw_to_response(raw, &[]))
    }

    /// Device path: opens the person's own item with their key on their device and makes the request directly (no edge hop).
    fn fetch_device_local(
        &self,
        req: &FetchRequest,
        method: &str,
        item: &LocalVaultItem,
        ctx: &FetchContext,
    ) -> Result<FetchResponse, String> {
        let RuntimeLocation::Device { user } = &self.location else {
            return Err("DeviceLocal path requires a device runtime.".to_string());
        };
        if &item.owner != user {
            return Err(format!("Device of {user} cannot open {}'s Vault item locally.", item.owner));
        }
        // Holding the key proves the device is theirs; the call must be theirs too, not another subject's it runs.
        if ctx.subject.as_deref() != Some(user.as_str()) {
            return Err(format!("A call of {} cannot use {user}'s Vault item.", ctx.subject.as_deref().unwrap_or("nobody")));
        }

        let mut url = Url::parse(&req.url).map_err(|e| format!("invalid url: {e}"))?;
        append_query(&mut url, &req.query);

        let mut headers: BTreeMap<String, String> = req
            .headers
            .iter()
            .filter(|(k, _)| !k.eq_ignore_ascii_case("accept-encoding"))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        headers.insert("accept-encoding".to_string(), "identity".to_string());

        let body = if method == "GET" || method == "HEAD" {
            None
        } else if let Some(b64) = &req.body_base64 {
            Some(B64.decode(b64).map_err(|e| e.to_string())?)
        } else {
            req.body.as_ref().map(|s| s.as_bytes().to_vec())
        };

        let mut secrets = Vec::new();
        let mut refreshed_already = false;

        match &item.auth {
            VaultAuth::Header { name, prefix, field } => {
                let lf = item.fields.get(field).ok_or_else(|| format!("missing field {field}"))?;
                let val = open_field(&item.key, lf)?;
                check_allowed_host(&url, &item.hosts, field)?;
                secrets.push(val.clone());
                headers.insert(name.clone(), format!("{}{}", prefix.as_deref().unwrap_or(""), val));
            }
            VaultAuth::Query { param, field } => {
                let lf = item.fields.get(field).ok_or_else(|| format!("missing field {field}"))?;
                let val = open_field(&item.key, lf)?;
                check_allowed_host(&url, &item.hosts, field)?;
                secrets.push(val.clone());
                url.query_pairs_mut().append_pair(param, &val);
            }
            VaultAuth::OauthBearer { field, oauth } => {
                let f = field.as_deref().unwrap_or("access_token");
                check_allowed_host(&url, &item.hosts, f)?;
                let existing = item.fields.get(f);
                let should_refresh = oauth.as_ref().is_some_and(|o| {
                    existing.is_none()
                        || o.expires_at.is_some_and(|exp| exp <= ctx.now_ms.saturating_add(REFRESH_SKEW_MS))
                        || needs_scope_refresh(&o.scopes, o.granted_scopes.as_deref())
                });

                let token = if should_refresh && item.local_oauth_refresh_token.is_some() {
                    refreshed_already = true;
                    self.refresh_local_oauth(item, oauth.as_ref().unwrap(), ctx.now_ms)?
                } else if let Some(lf) = existing {
                    open_field(&item.key, lf)?
                } else {
                    return Err("OAuth item has no access token or refresh token. Sign in again.".to_string());
                };
                secrets.push(token.clone());
                headers.insert("authorization".to_string(), format!("Bearer {token}"));
            }
        }

        let send = |hdrs: &BTreeMap<String, String>| {
            self.transport.send(RawHttpRequest {
                url: url.to_string(),
                method: method.to_string(),
                headers: hdrs.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
                body: body.clone(),
                timeout_secs: req.timeout.unwrap_or(30),
            })
        };

        let mut raw = send(&headers)?;

        // Reactive OAuth refresh on 401 for device-local OAuth items.
        if raw.status == 401 && !refreshed_already {
            if let VaultAuth::OauthBearer { oauth: Some(oauth), .. } = &item.auth {
                if item.local_oauth_refresh_token.is_some() {
                    let fresh = self.refresh_local_oauth(item, oauth, ctx.now_ms)?;
                    secrets.push(fresh.clone());
                    headers.insert("authorization".to_string(), format!("Bearer {fresh}"));
                    raw = send(&headers)?;
                }
            }
        }

        Ok(raw_to_response(raw, &secrets))
    }

    fn refresh_local_oauth(&self, item: &LocalVaultItem, oauth: &OAuthConfig, now_ms: u64) -> Result<String, String> {
        let rt_field = item
            .local_oauth_refresh_token
            .as_ref()
            .ok_or("OAuth item has no refresh token. Sign in again.")?;
        let refresh_token = open_field(&item.key, rt_field)?;
        let token_url = Url::parse(&oauth.token_url).map_err(|e| format!("invalid token url: {e}"))?;
        check_allowed_host(&token_url, &item.hosts, "refresh_token")?;

        let mut form = url::form_urlencoded::Serializer::new(String::new());
        form.append_pair("grant_type", "refresh_token");
        form.append_pair("client_id", &oauth.client_id);
        form.append_pair("refresh_token", &refresh_token);
        if let Some(cs_field) = &item.local_oauth_client_secret {
            let cs = open_field(&item.key, cs_field)?;
            form.append_pair("client_secret", &cs);
        }
        let scopes = merge_scopes(&oauth.scopes);
        if !scopes.is_empty() {
            form.append_pair("scope", &scopes.join(" "));
        }
        let body = form.finish().into_bytes();

        let raw = self.transport.send(RawHttpRequest {
            url: token_url.to_string(),
            method: "POST".to_string(),
            headers: vec![
                ("accept".to_string(), "application/json".to_string()),
                ("content-type".to_string(), "application/x-www-form-urlencoded".to_string()),
            ],
            body: Some(body),
            timeout_secs: 15,
        })?;

        let parsed: Value = serde_json::from_slice(&raw.body).unwrap_or(Value::Null);
        let Some(access_token) = parsed.get("access_token").and_then(Value::as_str) else {
            let code = parsed.get("error").and_then(Value::as_str).unwrap_or("refresh_failed");
            return Err(format!("OAuth token refresh failed ({}: {code}).", raw.status));
        };
        let new_refresh = parsed.get("refresh_token").and_then(Value::as_str);
        let expires_at = parsed
            .get("expires_in")
            .and_then(Value::as_u64)
            .map(|s| now_ms.saturating_add(s.saturating_mul(1000)));
        let scope = parsed.get("scope").and_then(Value::as_str);

        self.resolver
            .save_local_tokens(&item.artifact, access_token, new_refresh, expires_at, scope)?;
        Ok(access_token.to_string())
    }

    /// Edge path: signed `POST <edge>/vault/fetch` from any runtime (server or device).
    fn fetch_edge(
        &self,
        req: &FetchRequest,
        method: &str,
        item: &EdgeVaultItem,
        ctx: &FetchContext,
    ) -> Result<FetchResponse, String> {
        let signer = self
            .edge
            .as_ref()
            .ok_or("No edge signer configured for Vault edge fetch.")?;

        let mut url = Url::parse(&req.url).map_err(|e| format!("invalid url: {e}"))?;
        append_query(&mut url, &req.query);

        // On its person's own device, the runtime signs what it asks for this request alone, as a bound call
        // (`apps/vault/edge/fetch.ts`'s `Use`), so nobody who sees it can use it for anything else.
        let signed = match &self.location {
            RuntimeLocation::Device { .. } if !ctx.background => Some(bound_call(
                &signer.signing_key,
                ctx,
                &item.artifact,
                &url,
                method,
                &request_body(req, method)?,
            )?),
            _ => ctx.signed.clone(),
        };
        let mut payload = json!({
            "artifact": item.artifact,
            "subject": ctx.subject,
            "background": ctx.background,
            "signed": signed,
            "nonce": random_nonce()?,
            "fields": item.fields,
            "auth": item.auth,
            "request": {
                "url": url.to_string(),
                "method": method,
                "headers": req.headers,
                "body": req.body,
                "body_base64": req.body_base64,
                "timeout": req.timeout,
            }
        });
        if let Some(outside) = &signer.outside {
            payload["outside"] = json!(outside);
        }

        let body_bytes = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
        let path = "/vault/fetch";
        let (one_key, one_at, one_sig) = signer.sign(path, ctx.now_ms, &body_bytes);
        let edge_endpoint = format!("{}{path}", signer.edge_url.trim_end_matches('/'));

        let raw = self.transport.send(RawHttpRequest {
            url: edge_endpoint,
            method: "POST".to_string(),
            headers: vec![
                ("content-type".to_string(), "application/json".to_string()),
                ("one-key".to_string(), one_key),
                ("one-at".to_string(), one_at),
                ("one-signature".to_string(), one_sig),
            ],
            body: Some(body_bytes),
            timeout_secs: req.timeout.unwrap_or(30).saturating_add(15),
        })?;

        if let Some(hdr) = raw.headers.get("x-one-vault-refreshed") {
            if let Ok(decoded) = B64.decode(hdr) {
                if let Ok(refreshed) = serde_json::from_slice::<RefreshedTokens>(&decoded) {
                    self.resolver.save_edge_tokens(&item.artifact, &refreshed)?;
                }
            }
        }

        // The edge's own refusal, which says so, is an error: a site's 403 is the site's.
        if raw.headers.contains_key("x-one-vault-refused") {
            let said: Value = serde_json::from_slice(&raw.body).unwrap_or(Value::Null);
            let why = said.get("error").and_then(Value::as_str).unwrap_or("The network's edge refused it.");
            return Err(format!("The Vault refused that ({}): {why}", raw.status));
        }

        let mut headers = raw.headers;
        headers.retain(|k, _| !k.starts_with("x-one-vault-"));
        let raw_clean = RawHttpResponse { status: raw.status, headers, body: raw.body };
        Ok(raw_to_response(raw_clean, &[]))
    }
}

/// What a call signs before itself (`core/client/src/signed.rs`'s `SIGNED`).
const SIGNED: &str = "one/signed/1\n";

/// 16 random bytes, in hex: a nonce that's its own.
fn random_nonce() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(hex::encode(bytes))
}

/// A request's body as it's sent: none for GET and HEAD, as the edge sends none.
fn request_body(req: &FetchRequest, method: &str) -> Result<Vec<u8>, String> {
    if method == "GET" || method == "HEAD" {
        return Ok(Vec::new());
    }
    match (&req.body_base64, &req.body) {
        (Some(b64), _) => B64.decode(b64).map_err(|e| e.to_string()),
        (None, Some(body)) => Ok(body.as_bytes().to_vec()),
        (None, None) => Ok(Vec::new()),
    }
}

/// A site as the edge names it (`site` in `apps/vault/edge/fetch.ts`): its host, with its port if that isn't https's.
fn site(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) if port != 443 => format!("{host}:{port}"),
        _ => host.to_string(),
    }
}

/// The call this device signs for one request with the item `artifact`: the call its person made (`ctx.signed`'s
/// name and arguments), made now with a nonce of its own, naming that use alone, as `client::signed` signs one.
pub fn bound_call(
    key: &SigningKey,
    ctx: &FetchContext,
    artifact: &str,
    url: &Url,
    method: &str,
    body: &[u8],
) -> Result<Value, String> {
    use sha2::Digest as _;
    let made: Value = ctx
        .signed
        .as_ref()
        .and_then(|signed| signed.get("payload")?.as_str().map(serde_json::from_str::<Value>))
        .and_then(Result::ok)
        .unwrap_or(Value::Null);
    let payload = json!({
        "name": made.get("name").cloned().unwrap_or(json!("fetch")),
        "arguments": made.get("arguments").cloned().unwrap_or(json!({})),
        "at": ctx.now_ms,
        "nonce": random_nonce()?,
        "uses": [{
            "artifact": artifact,
            "host": site(url),
            "method": method,
            "body": hex::encode(sha2::Sha256::digest(body)),
        }],
    })
    .to_string();
    let signature = key.sign(format!("{SIGNED}{payload}").as_bytes());
    Ok(json!({
        "by": hex::encode(key.verifying_key().to_bytes()),
        "payload": payload,
        "signature": hex::encode(signature.to_bytes()),
    }))
}

fn raw_to_response(raw: RawHttpResponse, secrets: &[String]) -> FetchResponse {
    let headers: BTreeMap<String, String> = raw
        .headers
        .into_iter()
        .map(|(k, v)| (k, if secrets.is_empty() { v } else { blot_text(&v, secrets) }))
        .collect();
    let body = if secrets.is_empty() { raw.body } else { blot(&raw.body, secrets) };
    match String::from_utf8(body) {
        Ok(text) => FetchResponse { status: raw.status, headers, body: Some(text), body_base64: None },
        Err(err) => FetchResponse {
            status: raw.status,
            headers,
            body: None,
            body_base64: Some(B64.encode(err.into_bytes())),
        },
    }
}
