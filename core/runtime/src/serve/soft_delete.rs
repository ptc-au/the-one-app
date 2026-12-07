//! Soft Delete (Recently Deleted): keeps deleted artifacts and deployed apps aside for 30 days so they can be
//! restored, then purges them for good. It runs on Workers (`core/edge/soft-delete/`, a Durable Object whose SQLite is
//! the old `network/own/soft-delete/` Actor). This server decides who may call what, and asks it (`/network/service`);
//! what it can't do there (the apps, the hooks) it's asked back (`one/platform`).
use super::{Principal, Server};
use serde_json::{Value, json};

/// Daily cron schedule for expiring deleted items and finishing cut-short moves.
pub const DAILY_CRON: &str = "17 3 * * *";

fn housekeeping() -> Principal {
    Principal { actor: None, subject: Some("network".into()), caller: json!({ "kind": "housekeeping", "permissions": [] }) }
}

impl Server {
    /// A call of the network's Soft Delete on Workers.
    async fn soft_delete_service(&self, tool: &str, args: Value, who: &Principal) -> Result<Value, String> {
        self.edge_service("soft-delete", tool, &args, who.subject.as_deref().unwrap_or("network"), Some(&who.caller)).await
    }

    /// What prefixes Backups should skip because Soft Delete is moving or erasing them (`backups.changing`).
    pub(super) async fn soft_delete_changing(&self) -> Result<Vec<String>, String> {
        let prefixes = self.soft_delete_service("changing", json!({}), &housekeeping()).await?;
        serde_json::from_value(prefixes).map_err(|e| e.to_string())
    }

    /// Rewrites `old` → `to` across all soft-delete records (`renames.rs::rename`).
    pub(super) async fn soft_delete_renamed(&self, old: &str, to: &str) -> Result<(), String> {
        self.soft_delete_service("renamed", json!({ "old": old, "to": to }), &housekeeping()).await.map(|_| ())
    }

    /// Expires items past 30 days and finishes cut-short moves (the daily schedule).
    pub(super) async fn soft_delete_expire_all(&self) -> Result<(), String> {
        self.soft_delete_service("expire_all", json!({}), &housekeeping()).await.map(|_| ())
    }

    /// A `soft-delete_*` core tool (`tool` without the `soft-delete_` prefix). An app that was deleted or brought back
    /// changes which apps this server runs, so it reads them again.
    pub(super) async fn soft_delete_tool(&self, tool: &str, args: &Value, who: &Principal) -> Result<Value, String> {
        let answer = self.soft_delete_service(tool, args.clone(), who).await?;
        if matches!(tool, "delete" | "restore" | "expire")
            && let Some(me) = self.me.get().and_then(std::sync::Weak::upgrade)
        {
            let _ = me.listings().await;
        }
        Ok(answer)
    }
}
