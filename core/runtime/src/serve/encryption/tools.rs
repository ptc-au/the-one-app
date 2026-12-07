//! One Core's Encryption tools (`encryption_*`). Their bookkeeping, who holds which key and who asks for one, is the edge's
//! (`core/edge/encryption/tools.ts`, a Durable Object for each owner), which a server asks (`Server::edge_service`). What opens
//! keys and encrypts with them stays here: `reencrypt`, and `open_encrypted` in `mod.rs`.
use super::owner_of;
use crate::serve::{Principal, Server};
use serde_json::{Value, json};

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

fn subject_of(who: &Principal) -> Result<String, String> {
    match who.subject.as_deref() {
        Some(s) if !s.starts_with("links/") => Ok(s.to_string()),
        _ => Err(refused("A key is a person's, a group's or the network's.")),
    }
}

impl Server {
    /// Asks the edge's Encryption for its `tool`, for `subject`, as `caller` makes the call (none: housekeeping).
    pub(super) async fn encryption_service(
        &self,
        tool: &str,
        args: &Value,
        subject: &str,
        caller: Option<&Value>,
    ) -> Result<Value, String> {
        self.edge_service("encryption", tool, args, subject, caller).await
    }

    /// `encryption_reencrypt`: encrypts again each of the caller's encrypted artifacts that's behind.
    async fn encryption_reencrypt(&self, who: &Principal) -> Result<Value, String> {
        let subject = subject_of(who)?;
        let mut artifacts = Vec::new();
        for name in self.encryption_listed(&subject).await? {
            if owner_of(&name) != Some(subject.as_str()) {
                return Err(refused(format!("{name} isn't {subject}'s")));
            }
            let allowed = if subject.starts_with("users/") {
                who.caller["kind"] == "person" && who.caller["user"].as_str() == Some(subject.as_str())
            } else {
                self.owns(who, &subject).await
            };
            if !allowed {
                return Err(refused(format!("What's encrypted for {subject} is theirs alone to hand the keys of.")));
            }
            if self.read_chosen(&name).await.is_none() {
                continue;
            }
            let res = self.reencrypt_artifact(&name, who).await?;
            artifacts.push(json!({ "artifact": name, "epoch": res["epoch"], "blobs": res["blobs"] }));
        }
        Ok(json!({ "artifacts": artifacts }))
    }

    /// `encryption_check` and its 10-minute scheduled check, for `subject`.
    pub(crate) async fn encryption_checking(&self, subject: &str, caller: Option<&Value>) -> Result<Value, String> {
        self.encryption_service("check", &json!({}), subject, caller).await
    }

    /// Updates Encryption's tables when `who` is renamed to `to` (run for `to`, `network`, and each group).
    pub(crate) async fn encryption_on_renamed(&self, scope: &str, who: &str, to: &str) -> Result<(), String> {
        let args = json!({ "scope": scope, "who": who, "to": to });
        self.encryption_service("renamed", &args, scope, None).await.map(|_| ())
    }

    /// Dispatches one of Encryption's tools (public or internal `unlocked_on`).
    pub(crate) async fn encryption_tool(
        &self,
        tool: &str,
        args: &Value,
        who: &Principal,
    ) -> Option<Result<Value, String>> {
        Some(match tool {
            "reencrypt" => self.encryption_reencrypt(who).await,
            "key" | "unlocked_on" | "store" | "hand_over" | "ask" | "revoke" | "check" => match subject_of(who) {
                Ok(subject) => self.encryption_service(tool, args, &subject, Some(&who.caller)).await,
                Err(why) => Err(why),
            },
            _ => return None,
        })
    }
}
