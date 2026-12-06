//! OAuth 2 (RFC 6749) with PKCE (RFC 7636) sign-ins to outside services, callback state machine, and single-claimer
//! refresh-token renewal.
use super::items::{
    Caller, Changes, Field, Item, OAuth, Renewing, Status, StatusAction, accounts_section, artifact_of, by_id,
    dedup_strings, field, find, kept_by, may, now_secs, random_id, sha256_hex, site_of, sites, sites_of, write_item,
};
use super::refused;
use crate::database::storage::SqlTx;
use crate::serve::{Principal, Server};
use base64::Engine as _;
use psl::Psl;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

/// How long a sign-in waits for its browser, and how long one is kept after, in seconds.
pub const WAITS: i64 = 600;
const KEPT: i64 = 86_400;
/// How long another call's claim on a refresh-token renewal holds, in seconds.
const RENEWS: i64 = 120;

const ELSEWHERE: &str = "Finish signing in in the browser you began in, or start it again.";
const WAITED: &str = "This sign-in waited too long. Start it again.";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Service {
    pub name: String,
    pub authorize: String,
    pub token: String,
    pub scopes: Vec<String>,
    pub hosts: Vec<String>,
    pub client: String,
    #[serde(default)]
    pub params: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ending {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

#[derive(Clone, Debug)]
pub struct SignInRow {
    pub state: String,
    pub verifier: String,
    pub service: String,
    pub app: String,
    pub item: String,
    pub at: i64,
    pub began: String,
    pub apps: String,
    pub ended: Option<String>,
    pub ending: Option<String>,
    pub browser: Option<String>,
    pub finishing: Option<i64>,
    pub kept: Option<String>,
}

struct OAuthClient {
    client_id: String,
    authorize: String,
    secret: Option<(String, String, String)>, // (item_artifact, field, sealed)
    client_secret: Option<String>,
}

pub fn parse_service(given: &Value) -> Result<Service, String> {
    let mut s: Service = serde_json::from_value(given.clone()).map_err(|e| refused(format!("Invalid service: {e}")))?;
    s.hosts = sites_of(&s.hosts)?;
    Ok(s)
}

fn read_sign_in_row(row: &Map<String, Value>) -> SignInRow {
    SignInRow {
        state: row["state"].as_str().unwrap_or_default().to_string(),
        verifier: row["verifier"].as_str().unwrap_or_default().to_string(),
        service: row["service"].as_str().unwrap_or_default().to_string(),
        app: row["app"].as_str().unwrap_or_default().to_string(),
        item: row["item"].as_str().unwrap_or_default().to_string(),
        at: row["at"].as_i64().unwrap_or(0),
        began: row["began"].as_str().unwrap_or_default().to_string(),
        apps: row["apps"].as_str().unwrap_or_default().to_string(),
        ended: row["ended"].as_str().map(String::from),
        ending: row["ending"].as_str().map(String::from),
        browser: row["browser"].as_str().map(String::from),
        finishing: row["finishing"].as_i64(),
        kept: row["kept"].as_str().map(String::from),
    }
}

pub fn find_row(tx: &mut SqlTx<'_>, state: &str) -> Result<Option<SignInRow>, String> {
    let rows = tx
        .exec("select * from sign_ins where state = ?1", &[json!(state)], true)
        .map_err(|e| e.to_string())?;
    Ok(rows.first().map(read_sign_in_row))
}

fn ours(there: Option<&Item>, app: &str, service_name: &str) -> Result<(), String> {
    if let Some(item) = there {
        let ok = item.oauth.as_ref().is_some_and(|o| o.name == service_name)
            && (item.app.as_deref() == Some(app) || item.access.iter().any(|a| a == app));
        if !ok {
            return Err(refused(format!(
                "{} is in the Vault already, and no sign-in to {service_name} for this app made it.",
                item.name
            )));
        }
    }
    Ok(())
}

/// Registrable domain under the Public Suffix List's ICANN section (matching JS `tldts` `getDomain` with private
/// suffixes excluded, so `gmail.googleapis.com` and `oauth2.googleapis.com` both resolve to `googleapis.com`).
pub fn icann_domain(host: &str) -> Option<String> {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    let mut probe = host.as_str();
    let icann_suffix = loop {
        let s = psl::List.suffix(probe.as_bytes())?;
        let suffix_str = std::str::from_utf8(s.as_bytes()).ok()?;
        match s.typ() {
            Some(psl::Type::Icann) => break suffix_str,
            Some(psl::Type::Private) => {
                // Step past the private suffix's leftmost label to reach its enclosing ICANN suffix.
                probe = suffix_str.split_once('.')?.1;
            }
            None => return None,
        }
    };
    let prefix = host.strip_suffix(icann_suffix)?.strip_suffix('.')?;
    let label = prefix.rsplit('.').next().filter(|l| !l.is_empty())?;
    Some(format!("{label}.{icann_suffix}"))
}

/// A sign-in's tokens go only to the service's own sites: its token address's, a site under the same ICANN
/// registrable domain, or its client's sites.
pub fn check_own_sites(s: &Service, client_hosts: &[String]) -> Result<(), String> {
    let token_url = url::Url::parse(&s.token).map_err(|_| refused("That isn't a web address."))?;
    let token_site = site_of(&s.token)?;
    let domain = token_url.host_str().and_then(icann_domain);
    for site in &s.hosts {
        if client_hosts.iter().any(|h| h == site) || site == &token_site {
            continue;
        }
        let host = site.split(':').next().unwrap_or("");
        if domain.is_none() || icann_domain(host) != domain {
            return Err(refused(format!(
                "{}'s tokens go only to its own sites, or {}'s, and {site} isn't one.",
                s.name, s.client
            )));
        }
    }
    Ok(())
}

fn claimed_name(template: &str, s: &Service, claims: &Value) -> Result<String, String> {
    let re = regex::Regex::new(r"\{\{([A-Za-z0-9_]+)\}\}").expect("valid regex");
    let mut out = String::with_capacity(template.len());
    let mut last = 0;
    for cap in re.captures_iter(template) {
        let m = cap.get(0).unwrap();
        out.push_str(&template[last..m.start()]);
        let claim = &cap[1];
        match claims.get(claim).and_then(Value::as_str).filter(|v| !v.is_empty()) {
            Some(v) => out.push_str(v),
            None => return Err(refused(format!("{} didn't say who signed in. Sign in again.", s.name))),
        }
        last = m.end();
    }
    out.push_str(&template[last..]);
    Ok(out)
}

fn token_fields(kept: &Map<String, Value>) -> Vec<Field> {
    ["access_token", "refresh_token"]
        .into_iter()
        .filter_map(|name| {
            let k = kept.get(name)?;
            Some(Field {
                name: name.into(),
                secret: true,
                value: None,
                sealed: k["sealed"].as_str().map(String::from),
                length: k["length"].as_i64(),
                sha256: k["sha256"].as_str().map(String::from),
            })
        })
        .collect()
}

/// A sign-in's ending without writing: one whose tokens its item kept ended `ok`, even if the server stopped before
/// recording it.
pub fn settled_ending_in_tx(tx: &mut SqlTx<'_>, sign_in: &SignInRow) -> Result<Option<Ending>, String> {
    if let Some(ref e) = sign_in.ending
        && let Ok(parsed) = serde_json::from_str::<Ending>(e)
    {
        return Ok(Some(parsed));
    }
    if sign_in.ended.is_none()
        && let Some(ref kept_str) = sign_in.kept
        && let Ok(ended) = serde_json::from_str::<Ending>(kept_str)
        && let Some(ref item_name) = ended.item
        && let Some(item) = find(tx, item_name)?
        && item.oauth.as_ref().and_then(|o| o.sign_in.as_deref()) == Some(sign_in.state.as_str())
    {
        return Ok(Some(ended));
    }
    Ok(None)
}

fn format_ending(sign_in: &SignInRow, ended: &Ending) -> Value {
    let svc: Value = serde_json::from_str(&sign_in.service).unwrap_or_default();
    let began: Value = serde_json::from_str(&sign_in.began).unwrap_or_default();
    let apps: Value = serde_json::from_str(&sign_in.apps).unwrap_or_default();
    let mut out = json!({
        "service": svc["name"],
        "began": began,
        "apps": apps,
        "status": ended.status,
    });
    if let Some(ref item) = ended.item {
        out["item"] = json!(item);
    }
    if let Some(ref account) = ended.account {
        out["account"] = json!(account);
    }
    if let Some(ref problem) = ended.problem {
        out["problem"] = json!(problem);
    }
    out
}

pub fn move_in_tx(tx: &mut SqlTx<'_>, sign_in: &SignInRow, ended: &Ending) -> Result<Value, String> {
    let ended_json = serde_json::to_string(ended).unwrap();
    let written = tx
        .exec(
            "update sign_ins set ended = ?1, ending = ?2 where state = ?3 and ended is null returning ending",
            &[json!(ended.status), json!(ended_json), json!(sign_in.state)],
            false,
        )
        .map_err(|e| e.to_string())?
        .first()
        .and_then(|r| r["ending"].as_str().map(String::from));
    let final_str = match written {
        Some(s) => s,
        None => find_row(tx, &sign_in.state)?.and_then(|r| r.ending).unwrap_or(ended_json),
    };
    let final_ending: Ending = serde_json::from_str(&final_str).unwrap_or_else(|_| ended.clone());
    Ok(format_ending(sign_in, &final_ending))
}

pub fn settled_in_tx(tx: &mut SqlTx<'_>, sign_in: SignInRow) -> Result<SignInRow, String> {
    if sign_in.ended.is_some() || sign_in.kept.is_none() {
        return Ok(sign_in);
    }
    if let Some(ended) = settled_ending_in_tx(tx, &sign_in)? {
        let _ = move_in_tx(tx, &sign_in, &ended)?;
        if let Some(updated) = find_row(tx, &sign_in.state)? {
            return Ok(updated);
        }
    }
    Ok(sign_in)
}

fn stale(sign_in: &SignInRow) -> bool {
    sign_in.ended.is_none() && sign_in.at <= now_secs() - WAITS
}

fn unfinished(sign_in: &SignInRow, problem: &str) -> Value {
    format_ending(
        sign_in,
        &Ending { status: "failed".into(), item: None, account: None, problem: Some(problem.into()) },
    )
}

fn given_fields(item: &Item) -> Value {
    let mut map = Map::new();
    for f in &item.fields {
        if let Some(ref s) = f.sealed {
            map.insert(f.name.clone(), json!({ "sealed": s }));
        } else if let Some(ref v) = f.value {
            map.insert(f.name.clone(), json!({ "value": v }));
        }
    }
    Value::Object(map)
}

impl Server {
    fn network_address(&self) -> Result<String, String> {
        self.config.address.clone().ok_or_else(|| {
            refused("A sign-in to an outside service finishes at the network's address, and this network has none.")
        })
    }

    pub(super) async fn sign_in_began(&self, who: &Principal) -> Result<Value, String> {
        if who.caller["kind"] == "person" && who.caller["agent"] == true {
            let name = who.caller["client"]["name"].as_str().unwrap_or("your assistant");
            return Ok(json!({ "agent": name }));
        }
        if self.vault_cli(who).await? {
            return Ok(json!({ "cli": true }));
        }
        Ok(json!({ "screen": "settings#section&app=settings&section=accounts" }))
    }

    async fn sign_in_client(
        &self,
        subject: &str,
        who: &Principal,
        s: &Service,
        app: &str,
    ) -> Result<OAuthClient, String> {
        let client_name = s.client.clone();
        let kept = self.vault_db(subject, who, move |tx| find(tx, &client_name)).await?;
        let Some(kept) = kept else {
            let mut call_who = who.clone();
            call_who.subject = Some(subject.to_string());
            call_who.caller["app"] = json!("vault");
            let network = self.apps_call(app, "oauth_client", json!({}), &call_who).await?;
            return Ok(OAuthClient {
                client_id: network["client_id"].as_str().unwrap_or_default().to_string(),
                authorize: network["authorize"].as_str().unwrap_or(&s.authorize).to_string(),
                secret: None,
                client_secret: network["client_secret"].as_str().filter(|v| !v.is_empty()).map(String::from),
            });
        };
        may(&kept, Caller::App(app))?;
        let id = field(&kept, "client_id")
            .and_then(|f| f.value.clone())
            .ok_or_else(|| refused(format!("{} has no client_id. Keep the one {} gave you there.", s.client, s.name)))?;
        if !kept.hosts.contains(&site_of(&s.token)?) {
            return Err(refused(format!(
                "{}'s sign-ins go only to its sites, and {}'s token address isn't one. Its person adds it, in the Vault.",
                s.client, s.name
            )));
        }
        check_own_sites(s, &kept.hosts)?;
        let authorize = field(&kept, "authorize")
            .and_then(|f| f.value.clone())
            .unwrap_or_else(|| s.authorize.clone());
        let page = url::Url::parse(&authorize).ok();
        if !page
            .as_ref()
            .is_some_and(|p| p.scheme() == "https" && p.username().is_empty() && p.password().is_none())
        {
            return Err(refused(format!("{}'s sign-in page is an https address.", s.client)));
        }
        if field(&kept, "authorize").is_none() {
            let (kid, kname, auth_c) = (kept.id.clone(), kept.name.clone(), authorize.clone());
            self.vault_db(subject, who, move |tx| {
                write_item(
                    tx,
                    &kid,
                    &kname,
                    None,
                    Changes {
                        fields: vec![Field {
                            name: "authorize".into(),
                            secret: false,
                            value: Some(auth_c.clone()),
                            sealed: None,
                            length: None,
                            sha256: None,
                        }],
                        ..Default::default()
                    },
                )?;
                Ok(())
            })
            .await?;
        }
        let secret = field(&kept, "client_secret")
            .and_then(|f| f.sealed.as_ref())
            .map(|sealed| (artifact_of(subject, &kept.id), "client_secret".to_string(), sealed.clone()));
        Ok(OAuthClient { client_id: id, authorize, secret, client_secret: None })
    }

    pub(super) async fn sign_in_start(
        &self,
        subject: &str,
        who: &Principal,
        given: Service,
        app: &str,
        item: &str,
        from: Value,
        apps: Vec<String>,
    ) -> Result<String, String> {
        let back = self.network_address()?;
        let state = format!(
            "{}.{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(subject.as_bytes()),
            random_id(24)
        );
        let authorize = self.sign_in_client(subject, who, &given, app).await?.authorize;
        let mut stored_svc = given;
        stored_svc.authorize = authorize;
        let verifier = random_id(48);
        let svc_json = serde_json::to_string(&stored_svc).unwrap();
        let (state_c, app_c, item_c, from_s, apps_s, svc_name) = (
            state.clone(),
            app.to_string(),
            item.to_string(),
            from.to_string(),
            serde_json::to_string(&apps).unwrap(),
            stored_svc.name.clone(),
        );
        self.vault_db(subject, who, move |tx| {
            if !item_c.contains("{{") {
                ours(find(tx, &item_c)?.as_ref(), &app_c, &svc_name)?;
            }
            tx.exec("delete from sign_ins where at < ?1", &[json!(now_secs() - KEPT)], false)
                .map_err(|e| e.to_string())?;
            tx.exec(
                "insert into sign_ins (state, verifier, service, app, item, at, began, apps) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                &[
                    json!(state_c),
                    json!(verifier),
                    json!(svc_json),
                    json!(app_c),
                    json!(item_c),
                    json!(now_secs()),
                    json!(from_s),
                    json!(apps_s),
                ],
                false,
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .await?;
        let mut url = url::Url::parse(&format!("{back}/vault/start")).map_err(|e| e.to_string())?;
        url.query_pairs_mut().append_pair("state", &state);
        Ok(url.to_string())
    }

    pub(super) async fn sign_in_state_query(&self, subject: &str, who: &Principal, state: &str) -> Result<Value, String> {
        let state_s = state.to_string();
        self.vault_db(subject, who, move |tx| {
            let sign_in = find_row(tx, &state_s)?
                .ok_or_else(|| refused("This sign-in isn't waiting any more. Start it again."))?;
            let svc: Value = serde_json::from_str(&sign_in.service).unwrap_or_default();
            let name = svc["name"].as_str().unwrap_or_default().to_string();
            let ended = settled_ending_in_tx(tx, &sign_in)?;
            let Some(ended) = ended else {
                return Ok(if stale(&sign_in) {
                    json!({ "service": name, "status": "failed", "problem": WAITED })
                } else {
                    json!({ "service": name, "status": "started" })
                });
            };
            let full = format_ending(&sign_in, &ended);
            let mut out = json!({ "service": full["service"], "status": full["status"] });
            if full["account"].is_string() {
                out["account"] = full["account"].clone();
            }
            if full["problem"].is_string() {
                out["problem"] = full["problem"].clone();
            }
            Ok(out)
        })
        .await
    }

    pub(super) async fn sign_in_callback(&self, args: &Value, who: &Principal) -> Result<Value, String> {
        let state = args["state"].as_str().unwrap_or_default();
        let whose_b64 = state.split('.').next().unwrap_or_default();
        let owner = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(whose_b64)
            .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(whose_b64))
            .ok()
            .and_then(|b| String::from_utf8(b).ok());
        let by_link = owner.as_ref().is_some_and(|o| {
            who.caller["kind"] == "link"
                && who.caller["link"].as_str() == Some(format!("{o}/links/{}", sha256_hex(&format!("{o}/{state}"))).as_str())
        });
        let who = if by_link && owner.as_deref() != who.subject.as_deref() {
            self.for_subject(who, owner.as_deref()).await?
        } else {
            who.clone()
        };
        let Some(owner) = owner else {
            return Err(refused("This sign-in isn't one this network began."));
        };
        let person_ok = who.caller["kind"] == "person" && who.caller["user"].as_str() == Some(owner.as_str());
        if who.subject.as_deref() != Some(owner.as_str()) || !(by_link || person_ok) {
            return Err(refused("This sign-in isn't one this network began."));
        }
        let state_c = state.to_string();
        let sign_in = self
            .vault_db(&owner, &who, move |tx| {
                let row = find_row(tx, &state_c)?
                    .ok_or_else(|| refused("This sign-in isn't waiting any more. Start it again."))?;
                settled_in_tx(tx, row)
            })
            .await?;
        if args["again"] == true {
            if sign_in.ended.as_deref() == Some("ok") {
                return Err(refused("Only a sign-in that didn't sign you in starts again."));
            }
            let s = parse_service(&serde_json::from_str::<Value>(&sign_in.service).unwrap_or_default())?;
            let from: Value = serde_json::from_str(&sign_in.began).unwrap_or_default();
            let apps: Vec<String> = serde_json::from_str(&sign_in.apps).unwrap_or_default();
            let url = self
                .sign_in_start(&owner, &who, s.clone(), &sign_in.app, &sign_in.item, from.clone(), apps.clone())
                .await?;
            return Ok(json!({ "service": s.name, "status": "started", "began": from, "apps": apps, "url": url }));
        }
        if stale(&sign_in) {
            return Ok(unfinished(&sign_in, WAITED));
        }
        if let Some(browser) = args["open"].as_str() {
            return self.sign_in_opened(&owner, &who, &sign_in, browser).await;
        }
        let from_browser = sign_in.browser.as_deref().is_some_and(|b| {
            args["browser"].as_str().is_some_and(|given| sha256_hex(given) == b)
        });
        if !from_browser {
            return Ok(unfinished(&sign_in, ELSEWHERE));
        }
        if let Some(ref e) = sign_in.ending
            && let Ok(parsed) = serde_json::from_str::<Ending>(e)
        {
            return Ok(format_ending(&sign_in, &parsed));
        }
        self.sign_in_returned(&owner, &who, &sign_in, args["code"].as_str(), args["error"].as_str())
            .await
    }

    async fn sign_in_opened(
        &self,
        owner: &str,
        who: &Principal,
        sign_in: &SignInRow,
        browser: &str,
    ) -> Result<Value, String> {
        if browser.len() < 32 {
            return Err(refused(ELSEWHERE));
        }
        let hash = sha256_hex(browser);
        let state_c = sign_in.state.clone();
        let claimed = self
            .vault_db(owner, who, move |tx| {
                let rows = tx
                    .exec(
                        "update sign_ins set browser = ?1 where state = ?2 and browser is null and ended is null returning state",
                        &[json!(hash), json!(state_c)],
                        false,
                    )
                    .map_err(|e| e.to_string())?;
                Ok(!rows.is_empty())
            })
            .await?;
        if let Some(ref e) = sign_in.ending
            && let Ok(parsed) = serde_json::from_str::<Ending>(e)
        {
            return Ok(format_ending(sign_in, &parsed));
        }
        if !claimed {
            return Ok(unfinished(sign_in, "This sign-in was opened already, in another browser. Start it again."));
        }
        let s = parse_service(&serde_json::from_str::<Value>(&sign_in.service).unwrap_or_default())?;
        let c = self.sign_in_client(owner, who, &s, &sign_in.app).await?;
        let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(Sha256::digest(sign_in.verifier.as_bytes()));
        let back = self.network_address()?;
        let mut url = url::Url::parse(&s.authorize).map_err(|e| e.to_string())?;
        {
            let mut q = url.query_pairs_mut();
            for (k, v) in &s.params {
                q.append_pair(k, v);
            }
            q.append_pair("response_type", "code")
                .append_pair("client_id", &c.client_id)
                .append_pair("redirect_uri", &format!("{back}/vault/callback"))
                .append_pair("scope", &s.scopes.join(" "))
                .append_pair("state", &sign_in.state)
                .append_pair("code_challenge", &challenge)
                .append_pair("code_challenge_method", "S256");
        }
        let mut out = format_ending(
            sign_in,
            &Ending { status: "started".into(), item: None, account: None, problem: None },
        );
        out["url"] = json!(url.to_string());
        Ok(out)
    }

    async fn sign_in_returned(
        &self,
        owner: &str,
        who: &Principal,
        sign_in: &SignInRow,
        code: Option<&str>,
        error: Option<&str>,
    ) -> Result<Value, String> {
        let state_c = sign_in.state.clone();
        let claimed = self
            .vault_db(owner, who, move |tx| {
                let rows = tx
                    .exec(
                        "update sign_ins set finishing = ?1 where state = ?2 and finishing is null and ended is null returning state",
                        &[json!(now_secs()), json!(state_c)],
                        false,
                    )
                    .map_err(|e| e.to_string())?;
                if !rows.is_empty() {
                    return Ok(None);
                }
                Ok(Some(find_row(tx, &state_c)?.and_then(|r| r.ending)))
            })
            .await?;
        if let Some(existing) = claimed {
            return Ok(match existing.and_then(|e| serde_json::from_str::<Ending>(&e).ok()) {
                Some(ended) => format_ending(sign_in, &ended),
                None => unfinished(sign_in, "This sign-in is being finished already. See how it ends in Vault, under Accounts."),
            });
        }
        let s: Service = serde_json::from_str(&sign_in.service).map_err(|e| e.to_string())?;
        let attempt: Result<Ending, String> = if error == Some("access_denied") {
            Ok(Ending { status: "cancelled".into(), item: None, account: None, problem: None })
        } else if let Some(err) = error {
            Err(refused(format!("{} didn't sign you in: {err}.", s.name)))
        } else {
            match code {
                Some(code) => self.sign_in_complete(owner, who, sign_in, &s, code).await,
                None => Err(refused(format!("{} sent no code back.", s.name))),
            }
        };
        let ended = match attempt {
            Ok(e) => e,
            Err(why) => {
                let state_c = sign_in.state.clone();
                let si_clone = sign_in.clone();
                let recovered = self
                    .vault_db(owner, who, move |tx| {
                        let r = find_row(tx, &state_c)?.unwrap_or_else(|| si_clone.clone());
                        settled_ending_in_tx(tx, &r)
                    })
                    .await
                    .ok()
                    .flatten();
                recovered.unwrap_or_else(|| {
                    let msg = serde_json::from_str::<Value>(&why)
                        .ok()
                        .and_then(|v| v["message"].as_str().map(String::from))
                        .unwrap_or(why);
                    Ending { status: "failed".into(), item: None, account: None, problem: Some(msg) }
                })
            }
        };
        let si_clone = sign_in.clone();
        self.vault_db(owner, who, move |tx| move_in_tx(tx, &si_clone, &ended)).await
    }

    async fn sign_in_complete(
        &self,
        owner: &str,
        who: &Principal,
        sign_in: &SignInRow,
        s: &Service,
        code: &str,
    ) -> Result<Ending, String> {
        let item_tmpl = sign_in.item.clone();
        let named = if item_tmpl.contains("{{") {
            None
        } else {
            self.vault_db(owner, who, move |tx| find(tx, &item_tmpl)).await?
        };
        let id = named.as_ref().map(|i| i.id.clone()).unwrap_or_else(|| random_id(9));
        let hosts = dedup_strings(
            named
                .as_ref()
                .map(|i| i.hosts.clone())
                .unwrap_or_default()
                .into_iter()
                .chain(s.hosts.iter().cloned())
                .chain([site_of(&s.token)?]),
        );
        let back = self.network_address()?;
        let form = json!({
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": format!("{back}/vault/callback"),
            "code_verifier": sign_in.verifier,
        });
        let kinds = self.vault_types(who).await?;
        let tokens = self
            .sign_in_requested(owner, who, s, &sign_in.app, &artifact_of(owner, &id), form, &hosts)
            .await?;
        let name = claimed_name(&sign_in.item, s, &tokens["claims"])?;
        let (name_c, app_c, svc_name) = (name.clone(), sign_in.app.clone(), s.name.clone());
        let there = self
            .vault_db(owner, who, move |tx| {
                let t = find(tx, &name_c)?;
                ours(t.as_ref(), &app_c, &svc_name)?;
                Ok(t)
            })
            .await?;
        let into = there.filter(|t| t.id != id);
        let raw_sealed = tokens["sealed"].as_object().cloned().unwrap_or_default();
        let kept = if let Some(ref target_item) = into {
            let fields_map: Map<String, Value> = raw_sealed
                .iter()
                .map(|(f, k)| (f.clone(), json!({ "sealed": k["sealed"], "artifact": artifact_of(owner, &id) })))
                .collect();
            let all_hosts = dedup_strings(target_item.hosts.iter().cloned().chain(hosts.iter().cloned()));
            self.secrets_seal(&artifact_of(owner, &target_item.id), fields_map, &all_hosts, who)
                .await?
        } else {
            raw_sealed
        };
        let account = tokens["claims"]["email"].as_str().map(String::from);
        let ended = Ending { status: "ok".into(), item: Some(name.clone()), account, problem: None };
        let target = into.map(|t| t.id).unwrap_or(id);
        let made = kept_by(&kinds, &sign_in.app, &name, &s.hosts)?;
        let expires = now_secs() + tokens["expiresIn"].as_i64().unwrap_or(3600);
        let oauth = OAuth {
            sign_in: Some(sign_in.state.clone()),
            name: s.name.clone(),
            token: s.token.clone(),
            client: s.client.clone(),
            expires,
            renewing: None,
        };
        let (state_c, target_c, name_c, app_c, hosts_c, ended_json) = (
            sign_in.state.clone(),
            target.clone(),
            name.clone(),
            sign_in.app.clone(),
            s.hosts.clone(),
            serde_json::to_string(&ended).unwrap(),
        );
        let tfields = token_fields(&kept);
        self.vault_db(owner, who, move |tx| {
            tx.exec("update sign_ins set kept = ?1 where state = ?2", &[json!(ended_json), json!(state_c)], false)
                .map_err(|e| e.to_string())?;
            let had = by_id(tx, &target_c)?;
            let access = dedup_strings(
                had.map(|h| h.access).unwrap_or_default().into_iter().chain([app_c.clone()]),
            );
            write_item(
                tx,
                &target_c,
                &name_c,
                Some(&made),
                Changes {
                    fields: tfields.clone(),
                    hosts: Some(hosts_c.clone()),
                    set: vec![
                        ("oauth", serde_json::to_value(&oauth).unwrap()),
                        ("status", Value::Null),
                        ("access", json!(access)),
                    ],
                },
            )?;
            Ok(())
        })
        .await?;
        self.vault_made_artifact(owner, &target, who).await?;
        self.changed_by("vault", &json!({ "kind": "mutation" }), who);
        Ok(ended)
    }

    async fn sign_in_requested(
        &self,
        owner: &str,
        who: &Principal,
        s: &Service,
        app: &str,
        item_artifact: &str,
        mut form: Value,
        hosts: &[String],
    ) -> Result<Value, String> {
        site_of(&s.token)?;
        let c = self.sign_in_client(owner, who, s, app).await?;
        form["client_id"] = json!(c.client_id);
        if let Some(cs) = c.client_secret {
            form["client_secret"] = json!(cs);
        }
        let mut secret = Map::new();
        if let Some((art, field_name, sealed)) = c.secret {
            secret.insert("client_secret".into(), json!({ "artifact": art, "field": field_name, "sealed": sealed }));
        }
        let answer = self.secrets_token(item_artifact, &s.token, form, secret, hosts, who).await?;
        if answer["status"].as_u64() != Some(200) {
            let status = answer["status"].as_u64().unwrap_or(0);
            let err = answer["error"].as_str().map(|e| format!(": {e}")).unwrap_or_default();
            return Err(refused(format!("{} gave no tokens ({status}{err}). Sign in again.", s.name)));
        }
        Ok(answer)
    }

    async fn sign_in_ended(&self, subject: &str, who: &Principal, item: &Item) -> Result<(), String> {
        if item.status.as_ref().is_some_and(|s| {
            s.state == "needs_action" && s.action.as_ref().is_none_or(|a| a.tool != "grant")
        }) {
            return Ok(());
        }
        let action = if let Some(ref t) = item.r#type {
            let kinds = self.vault_types(who).await?;
            kinds
                .iter()
                .find(|k| k.app == t.app && k.name == t.name)
                .and_then(|k| k.create.as_ref())
                .and_then(|c| {
                    let tool = c["tool"].as_str()?.to_string();
                    let inputs = c["inputs"].as_object().cloned().unwrap_or_default();
                    Some(StatusAction { label: "Sign In".into(), tool, inputs: Some(inputs) })
                })
        } else {
            None
        };
        let status = Status { state: "needs_action".into(), message: "Sign in again".into(), action, by: item.app.clone() };
        let (id_c, name_c) = (item.id.clone(), item.name.clone());
        self.vault_db(subject, who, move |tx| {
            write_item(
                tx,
                &id_c,
                &name_c,
                None,
                Changes { set: vec![("status", serde_json::to_value(&status).unwrap())], ..Default::default() },
            )?;
            Ok(())
        })
        .await?;
        self.changed_by("vault", &json!({ "kind": "mutation" }), who);
        let svc_name = item.oauth.as_ref().map_or("Its service", |o| o.name.as_str());
        let section = accounts_section(subject, &item.name);
        self.vault_notify(
            subject,
            who,
            &format!("{} needs signing in again", item.name),
            &format!("{svc_name} ended its sign-in. Open it in Vault to sign in again."),
            Some(&section),
            "settings",
        )
        .await
    }

    /// Makes a web request with `item`'s fields, renewing its OAuth access token if expired or on 401.
    pub(super) async fn sign_in_used(
        &self,
        subject: &str,
        who: &Principal,
        item: &Item,
        request: &Value,
    ) -> Result<(u16, Map<String, Value>, Vec<u8>, Option<String>), String> {
        let ending = item.oauth.as_ref().is_some_and(|o| o.expires <= now_secs() + 60);
        let there = if ending { self.sign_in_renewed(subject, who, item).await? } else { item.clone() };
        let got = self
            .secrets_fetch(&artifact_of(subject, &there.id), given_fields(&there), request.clone(), who)
            .await?;
        if item.oauth.is_none() || got.0 != 401 || ending {
            return Ok(got);
        }
        let again = self.sign_in_renewed(subject, who, &there).await?;
        if field(&again, "access_token").and_then(|f| f.sealed.as_deref())
            == field(&there, "access_token").and_then(|f| f.sealed.as_deref())
        {
            return Err(refused(format!("{}'s sign-in is being renewed. Try again in a moment.", item.name)));
        }
        self.secrets_fetch(&artifact_of(subject, &there.id), given_fields(&again), request.clone(), who)
            .await
    }

    async fn sign_in_renewed(&self, subject: &str, who: &Principal, had: &Item) -> Result<Item, String> {
        if field(had, "refresh_token").is_none() {
            return Err(refused(format!("{} has no way to renew its sign-in. Sign in again.", had.name)));
        }
        let mine = random_id(9);
        let had_token = field(had, "access_token").and_then(|f| f.sealed.clone());
        let (id_c, name_c, mine_c, had_tok_c) = (had.id.clone(), had.name.clone(), mine.clone(), had_token.clone());
        let claimed = self
            .vault_db(subject, who, move |tx| {
                let there = by_id(tx, &id_c)?
                    .ok_or_else(|| refused(format!("There's no item named {name_c} in the Vault.")))?;
                let curr_token = field(&there, "access_token").and_then(|f| f.sealed.clone());
                let claim_active = there
                    .oauth
                    .as_ref()
                    .and_then(|o| o.renewing.as_ref())
                    .is_some_and(|c| c.at > now_secs() - RENEWS);
                if curr_token == had_tok_c && there.oauth.is_some() && !claim_active {
                    let mut oauth = there.oauth.clone().unwrap();
                    oauth.renewing = Some(Renewing { id: mine_c.clone(), at: now_secs() });
                    write_item(
                        tx,
                        &id_c,
                        &name_c,
                        None,
                        Changes { set: vec![("oauth", serde_json::to_value(oauth).unwrap())], ..Default::default() },
                    )?;
                }
                Ok(by_id(tx, &id_c)?.unwrap_or(there))
            })
            .await?;
        if field(&claimed, "access_token").and_then(|f| f.sealed.clone()) != had_token {
            return Ok(claimed);
        }
        if claimed.oauth.as_ref().and_then(|o| o.renewing.as_ref()).is_some_and(|r| r.id == mine) {
            return self.sign_in_renew(subject, who, &claimed, &mine).await;
        }
        if claimed.oauth.as_ref().is_some_and(|o| o.expires > now_secs()) {
            return Ok(claimed);
        }
        Err(refused(format!("{}'s sign-in is being renewed. Try again in a moment.", had.name)))
    }

    async fn sign_in_renew(
        &self,
        subject: &str,
        who: &Principal,
        item: &Item,
        mine: &str,
    ) -> Result<Item, String> {
        let oauth = item.oauth.as_ref().unwrap().clone();
        let refresh_sealed = field(item, "refresh_token").and_then(|f| f.sealed.clone()).unwrap_or_default();
        let let_go = || {
            let (id_c, name_c, mine_c, fallback) =
                (item.id.clone(), item.name.clone(), mine.to_string(), item.clone());
            async move {
                self.vault_db(subject, who, move |tx| {
                    let Some(there) = by_id(tx, &id_c)? else { return Ok(fallback.clone()) };
                    if there.oauth.as_ref().and_then(|o| o.renewing.as_ref()).is_some_and(|r| r.id == mine_c) {
                        let mut o = there.oauth.clone().unwrap();
                        o.renewing = None;
                        return write_item(
                            tx,
                            &id_c,
                            &name_c,
                            None,
                            Changes { set: vec![("oauth", serde_json::to_value(o).unwrap())], ..Default::default() },
                        );
                    }
                    Ok(there)
                })
                .await
            }
        };
        let answer = match self.sign_in_renewing_client(subject, who, item, &oauth).await {
            Ok((client_id, client_secret, secret_opt)) => {
                let mut form = json!({ "grant_type": "refresh_token", "client_id": client_id });
                if let Some(cs) = client_secret {
                    form["client_secret"] = json!(cs);
                }
                let mut secret = Map::new();
                secret.insert(
                    "refresh_token".into(),
                    json!({ "artifact": artifact_of(subject, &item.id), "field": "refresh_token", "sealed": refresh_sealed }),
                );
                if let Some((art, f, s)) = secret_opt {
                    secret.insert("client_secret".into(), json!({ "artifact": art, "field": f, "sealed": s }));
                }
                self.secrets_token(&artifact_of(subject, &item.id), &oauth.token, form, secret, &sites(item)?, who)
                    .await
            }
            Err(why) => Err(why),
        };
        let answer = match answer {
            Ok(a) => a,
            Err(why) => {
                let _ = let_go().await;
                return Err(why);
            }
        };
        if answer["status"].as_u64() != Some(200) && answer["error"].as_str() == Some("invalid_grant") {
            let there = let_go().await?;
            if field(&there, "refresh_token").and_then(|f| f.sealed.as_deref()) != Some(refresh_sealed.as_str()) {
                return Ok(there);
            }
            self.sign_in_ended(subject, who, &there).await?;
            return Err(refused(format!(
                "{} needs signing in again. Its person does that in Vault, under Accounts.",
                item.name
            )));
        }
        if answer["status"].as_u64() != Some(200) {
            let _ = let_go().await;
            let status = answer["status"].as_u64().unwrap_or(0);
            let err = answer["error"].as_str().map(|e| format!(": {e}")).unwrap_or_default();
            return Err(refused(format!("{} gave no tokens ({status}{err}). Sign in again.", oauth.name)));
        }
        let (id_c, name_c, mine_c, refresh_c, fallback) = (
            item.id.clone(),
            item.name.clone(),
            mine.to_string(),
            refresh_sealed.clone(),
            item.clone(),
        );
        let tfields = token_fields(&answer["sealed"].as_object().cloned().unwrap_or_default());
        let expires_in = answer["expiresIn"].as_i64().unwrap_or(3600);
        self.vault_db(subject, who, move |tx| {
            let there = by_id(tx, &id_c)?.unwrap_or(fallback.clone());
            if field(&there, "refresh_token").and_then(|f| f.sealed.as_deref()) != Some(refresh_c.as_str()) {
                if there.oauth.as_ref().and_then(|o| o.renewing.as_ref()).is_some_and(|r| r.id == mine_c) {
                    let mut o = there.oauth.clone().unwrap();
                    o.renewing = None;
                    return write_item(
                        tx,
                        &id_c,
                        &name_c,
                        None,
                        Changes { set: vec![("oauth", serde_json::to_value(o).unwrap())], ..Default::default() },
                    );
                }
                return Ok(there);
            }
            let renewal = OAuth {
                name: oauth.name.clone(),
                token: oauth.token.clone(),
                client: oauth.client.clone(),
                expires: now_secs() + expires_in,
                sign_in: there.oauth.as_ref().and_then(|o| o.sign_in.clone()),
                renewing: None,
            };
            let signing_in = there
                .status
                .as_ref()
                .is_some_and(|s| s.state == "needs_action" && s.action.as_ref().is_none_or(|a| a.tool != "grant"));
            let mut set = vec![("oauth", serde_json::to_value(renewal).unwrap())];
            if signing_in {
                set.push(("status", Value::Null));
            }
            write_item(tx, &id_c, &name_c, None, Changes { fields: tfields.clone(), hosts: None, set })
        })
        .await
    }

    async fn sign_in_renewing_client(
        &self,
        subject: &str,
        who: &Principal,
        item: &Item,
        oauth: &OAuth,
    ) -> Result<(String, Option<String>, Option<(String, String, String)>), String> {
        let client_name = oauth.client.clone();
        let kept = self.vault_db(subject, who, move |tx| find(tx, &client_name)).await?;
        let Some(kept) = kept else {
            let Some(ref app) = item.app else {
                return Err(refused(format!("{} has no way to renew its sign-in. Sign in again.", item.name)));
            };
            let mut call_who = who.clone();
            call_who.subject = Some(subject.to_string());
            call_who.caller["app"] = json!("vault");
            let network = self.apps_call(app, "oauth_client", json!({}), &call_who).await?;
            return Ok((
                network["client_id"].as_str().unwrap_or_default().to_string(),
                network["client_secret"].as_str().filter(|v| !v.is_empty()).map(String::from),
                None,
            ));
        };
        let id = field(&kept, "client_id")
            .and_then(|f| f.value.clone())
            .ok_or_else(|| refused(format!("{} has no client_id. Keep the one {} gave you there.", kept.name, oauth.name)))?;
        let secret = field(&kept, "client_secret")
            .and_then(|f| f.sealed.as_ref())
            .map(|sealed| (artifact_of(subject, &kept.id), "client_secret".to_string(), sealed.clone()));
        Ok((id, None, secret))
    }
}
