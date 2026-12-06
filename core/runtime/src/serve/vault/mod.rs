//! One Core's Vault: encrypted database (`<owner>/made/vault/items`), edge secrets client (`/vault/secrets/*`),
//! alarm handler (expiring waiting requests and handles), `soft-delete.moved` hook, and tool dispatch.
pub mod items;
pub mod sign_in;
pub mod tools;

use crate::actor::ActorId;
use crate::database::lease::Seen;
use crate::database::storage::{SqlTx, StorageError};
use crate::serve::{Principal, Server};
use base64::Engine as _;
use serde_json::{Map, Value, json};

/// Exact 7-statement schema matching existing live Vault databases (`pragma user_version = 7`).
pub const SCHEMA: [&str; 7] = [
    r#"create table items (
      id text primary key, name text not null, kind text not null, type text, app text, hosts text not null, access text not null,
      oauth text, status text, added text, asked_away text, changed integer not null, deleted integer
    ) without rowid"#,
    "create unique index items_name on items (name collate nocase) where deleted is null",
    r#"create table fields (
      item text not null, name text not null, secret integer not null, value text, sealed text, length integer, sha256 text,
      position integer not null, primary key (item, name)
    ) without rowid"#,
    "create table contents (item text not null, name text not null, key text not null, size integer not null, at integer not null, primary key (item, name)) without rowid",
    r#"create table requests (
      id text primary key, title text not null, fields text not null, hosts text not null, app text, type text, by text, why text,
      state text not null, at integer not null, item text
    ) without rowid"#,
    r#"create table sign_ins (
      state text primary key, verifier text not null, service text not null, app text not null, item text not null, at integer not null,
      began text not null, apps text not null, ended text, ending text, browser text, finishing integer, kept text
    ) without rowid"#,
    r#"create table handles (
      id text primary key, item text, field text, site text, value text, by text, at integer not null, expires integer not null,
      used integer, used_by text
    ) without rowid"#,
];

pub(super) fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

pub(super) fn status_err(code: &str, reason: &str, why: impl Into<String>) -> String {
    json!({ "name": "StatusError", "code": code, "reason": reason, "message": why.into() }).to_string()
}

fn signed(who: &Principal) -> Value {
    who.caller["client"]["signed"].clone()
}

impl Server {
    /// Runs `work` on `subject`'s encrypted Vault database in one transaction (`<subject>/made/vault/items`).
    pub(super) async fn vault_db<T: Send + 'static>(
        &self,
        subject: &str,
        who: &Principal,
        mut work: impl FnMut(&mut SqlTx<'_>) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let artifact = format!("{subject}/made/vault/items");
        let (codec, _) = self.open_encrypted(&artifact, who).await?;
        let actors = self.actors.clone();
        let subject = subject.to_string();
        tokio::task::spawn_blocking(move || {
            let id = ActorId::new("vault", subject);
            let mut inner_err: Option<String> = None;
            let res = actors.call(&id, &codec, &SCHEMA, Seen::Any, |tx| match work(tx) {
                Ok(v) => Ok(Some(v)),
                Err(e) => {
                    inner_err = Some(e);
                    Err(anyhow::anyhow!("refused"))
                }
            });
            if let Some(err) = inner_err {
                return Err(err);
            }
            match res {
                Ok((Some(v), _)) => Ok(v),
                Ok((None, _)) => Err("vault database returned nothing".into()),
                Err(StorageError::HeldBy(server)) => {
                    Err(format!("vault's database is held by {}", server.as_deref().unwrap_or("another server")))
                }
                Err(e) => Err(format!("{e:?}")),
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }

    /// Asks the Vault's edge (`/vault/secrets/{what}`) to operate on sealed secrets, signed as this server with a
    /// one-time nonce. HTTP 422 with `unproven` maps to `StatusError` `VAULT_AWAY`.
    pub(super) async fn vault_edge(&self, what: &str, mut body: Value) -> Result<Value, String> {
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
        body["nonce"] = json!(hex::encode(nonce));
        if !self.config.outside.is_empty() {
            body["outside"] = json!(self.config.outside);
        }
        match self.ask_edge(&format!("/vault/secrets/{what}"), body.to_string()).await? {
            (200, answer) => Ok(answer),
            (422, answer) => Err(match answer["unproven"].as_str() {
                Some(why) => status_err("permission_denied", "VAULT_AWAY", why),
                None => refused(answer["error"].as_str().unwrap_or("The network's edge refused that")),
            }),
            (status, _) => Err(format!("The network's edge couldn't do that with the Vault's secrets ({status}).")),
        }
    }

    pub(super) async fn secrets_seal(
        &self,
        item_artifact: &str,
        fields: Map<String, Value>,
        hosts: &[String],
        who: &Principal,
    ) -> Result<Map<String, Value>, String> {
        if fields.is_empty() {
            return Ok(Map::new());
        }
        let body = json!({ "artifact": item_artifact, "fields": fields, "hosts": hosts, "signed": signed(who) });
        Ok(self.vault_edge("seal", body).await?["sealed"].as_object().cloned().unwrap_or_default())
    }

    pub(super) async fn secrets_hand_over(
        &self,
        item_artifact: &str,
        field: &str,
        sealed: &str,
        to_device: &str,
        to_x_wing: &str,
        handle: &str,
        who: &Principal,
    ) -> Result<String, String> {
        let body = json!({
            "artifact": item_artifact,
            "field": field,
            "sealed": sealed,
            "to": { "device": to_device, "x_wing": to_x_wing, "about": handle },
            "signed": signed(who),
        });
        Ok(self.vault_edge("open", body).await?["sealed"].as_str().unwrap_or_default().to_string())
    }

    pub(super) async fn secrets_jwt(
        &self,
        item_artifact: &str,
        field: &str,
        sealed: &str,
        claims: &Value,
        who: &Principal,
    ) -> Result<String, String> {
        let body = json!({
            "artifact": item_artifact,
            "field": field,
            "sealed": sealed,
            "claims": claims,
            "signed": signed(who),
        });
        Ok(self.vault_edge("jwt", body).await?["jwt"].as_str().unwrap_or_default().to_string())
    }

    pub(super) async fn secrets_crypt(
        &self,
        op: &str,
        item_artifact: &str,
        field: &str,
        sealed: &str,
        data_b64: &str,
        aad: &str,
        who: &Principal,
    ) -> Result<String, String> {
        let body = json!({
            "artifact": item_artifact,
            "field": field,
            "key": { "sealed": sealed },
            "data": data_b64,
            "aad": aad,
            "signed": signed(who),
        });
        Ok(self.vault_edge(op, body).await?["data"].as_str().unwrap_or_default().to_string())
    }

    pub(super) async fn secrets_fetch(
        &self,
        item_artifact: &str,
        fields: Value,
        request: Value,
        who: &Principal,
    ) -> Result<(u16, Map<String, Value>, Vec<u8>, Option<String>), String> {
        let body = json!({ "artifact": item_artifact, "fields": fields, "request": request, "signed": signed(who) });
        let answer = self.vault_edge("fetch", body).await?;
        let bytes = match answer["body_base64"].as_str() {
            Some(b64) => base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?,
            None => answer["body"].as_str().unwrap_or_default().as_bytes().to_vec(),
        };
        let status = answer["status"].as_u64().unwrap_or(0) as u16;
        let headers = answer["headers"].as_object().cloned().unwrap_or_default();
        let unproven = answer["unproven"].as_str().map(String::from);
        Ok((status, headers, bytes, unproven))
    }

    pub(super) async fn secrets_token(
        &self,
        item_artifact: &str,
        url: &str,
        form: Value,
        secret: Map<String, Value>,
        hosts: &[String],
        who: &Principal,
    ) -> Result<Value, String> {
        let body = json!({
            "artifact": item_artifact,
            "url": url,
            "form": form,
            "secret": secret,
            "hosts": hosts,
            "signed": signed(who),
        });
        let answer = self.vault_edge("token", body).await?;
        let mut given = json!({ "status": answer["status"] });
        for (from, to) in [
            ("error", "error"),
            ("sealed", "sealed"),
            ("expires_in", "expiresIn"),
            ("claims", "claims"),
            ("unproven", "unproven"),
        ] {
            if !answer[from].is_null() {
                given[to] = answer[from].clone();
            }
        }
        Ok(given)
    }

    /// Dispatches any Vault tool (public or internal) by short tool name (without `vault_`).
    pub(crate) async fn vault_tool(
        &self,
        tool: &str,
        args: &Value,
        who: &Principal,
    ) -> Option<Result<Value, String>> {
        Some(match tool {
            "list" => self.vault_list(who).await,
            "badge" => self.vault_badge(who).await,
            "set" => self.vault_set(args, who).await,
            "save_from_browser" => self.vault_save_from_browser(args, who).await,
            "handle" => self.vault_handle(args, who).await,
            "redeem" => self.vault_redeem(args, who).await,
            "request" => self.vault_request(args, who).await,
            "answer" => self.vault_answer(args, who).await,
            "fetch" => self.vault_fetch_tool(args, who).await,
            "items" => self.vault_items(who).await,
            "sign_in" => self.vault_sign_in(args, who).await,
            "state" => self.vault_state(args, who).await,
            "names" => self.vault_names(args, who).await,
            "access" => self.vault_access(args, who).await,
            "remove_field" => self.vault_remove_field(args, who).await,
            "expire" => self.vault_expire(who).await,
            "sign_in_state" => self.vault_sign_in_state(args, who).await,
            "security" => self.vault_security(args, who).await,
            "oauth_callback" => self.vault_oauth_callback(args, who).await,
            // Internal tools for apps' server code (`env.APPS.call("vault", ...)`):
            "value" => self.vault_value(args, who).await,
            "jwt" => self.vault_jwt(args, who).await,
            "encrypt" => self.vault_crypt("encrypt", args, who).await,
            "decrypt" => self.vault_crypt("decrypt", args, who).await,
            "keep" => self.vault_keep(args, who).await,
            "remove" => self.vault_remove(args, who).await,
            "rename" => self.vault_rename(args, who).await,
            "contents_write" => self.vault_contents_write(args, who).await,
            "contents_keep" => self.vault_contents_keep(args, who).await,
            "contents_read" => self.vault_contents_read(args, who).await,
            _ => return None,
        })
    }
}
