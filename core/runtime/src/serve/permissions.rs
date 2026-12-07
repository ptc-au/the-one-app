//! Permissions: the network's relation tuples (`artifact`, `relation`, `who`), which answer who reaches what, group
//! membership, ownership transfers, sharing links and all `permissions_*` tools, run on Workers
//! (`core/edge/permissions/`, a Durable Object whose SQLite is the old `network/own/permissions/` Actor). This server
//! decides who may call what, and asks it (`/network/service`); what it can't do there (the apps, the hooks, the
//! edge's owners) it's asked back (`one/platform`).
use super::{Principal, Server};
use serde_json::{Value, json};

fn housekeeping() -> Principal {
    Principal { actor: None, subject: Some("network".into()), caller: json!({ "kind": "housekeeping", "permissions": [] }) }
}

impl Server {
    /// A call of the network's permissions on Workers: what it changed, if anything, is no longer what this server kept
    /// of who reaches what.
    async fn permissions_service(&self, tool: &str, args: Value, who: &Principal) -> Result<Value, String> {
        let answer = self.edge_service("permissions", tool, &args, who.subject.as_deref().unwrap_or("network"), Some(&who.caller)).await;
        if !matches!(tool, "reach" | "groups_of") {
            self.forget_reach();
        }
        answer
    }

    /// Ensures the network's first owner has their `('network', 'owner', who)` tuple (`network.rs::set_up`).
    pub(super) async fn permissions_ensure_owner(&self, who: &str) -> Result<(), String> {
        self.permissions_service("ensure_owner", json!({ "who": who }), &housekeeping()).await.map(|_| ())
    }

    /// Rewrites `old` → `to` across all permissions tables (`renames.rs::rename`).
    pub(super) async fn permissions_renamed(&self, old: &str, to: &str) -> Result<(), String> {
        self.permissions_service("renamed", json!({ "old": old, "to": to }), &housekeeping()).await.map(|_| ())
    }

    /// Groups `who` is a member of (`visible.rs::groups_of`).
    pub(super) async fn permissions_groups_of(&self, who: &str) -> Vec<String> {
        let groups = self.permissions_service("groups_of", json!({ "who": who }), &housekeeping()).await;
        groups.ok().and_then(|g| serde_json::from_value(g).ok()).unwrap_or_default()
    }

    /// Whether `who` is `relation` of `artifact`, as the tuples say: `Err` says why not (`reach.rs::reaches`).
    pub(super) async fn permissions_reach(&self, who: &str, relation: &str, artifact: &str) -> Result<(), String> {
        let args = json!({ "who": who, "relation": relation, "artifact": artifact });
        let answer = self.permissions_service("reach", args, &housekeeping()).await?;
        answer["refused"].as_str().map_or(Ok(()), |why| Err(why.to_string()))
    }

    /// A `permissions_*` core tool (`tool` without the `permissions_` prefix).
    pub(super) async fn permissions_tool(&self, tool: &str, args: &Value, who: &Principal) -> Result<Value, String> {
        self.permissions_service(tool, args.clone(), who).await
    }

    /// Whether `app`, running for `owner`, says that what it made can move to someone else: it hooks `permissions.transferred`.
    pub(super) async fn transfer_hooked(&self, app: &str, owner: &str) -> bool {
        let seen = self.seen(Some(owner)).await;
        self.served(app).is_some_and(|served| {
            seen.contains_key(app)
                && served.described["triggers"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|t| t["kind"] == "hook" && t["hook"] == "permissions.transferred")
        })
    }
}
