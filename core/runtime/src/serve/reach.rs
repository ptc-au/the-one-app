//! Who may do what, answered directly by One Core's own `permissions` relation tuples (`permissions.rs`) with no hook
//! round-trip to an app: whether whoever asked may ask for whoever else a request is for, a member running an app's
//! tool for a group or the network, `BLOBS.open`, and deploying for someone. An answer that lets it is kept until
//! permissions change; one that refuses is checked again each time.
use super::{Principal, Served, Server};
use std::collections::HashSet;
use std::sync::Mutex;

/// The answers that let someone reach something: `(who, relation, artifact)`.
#[derive(Default)]
pub struct Kept(Mutex<HashSet<(String, String, String)>>);

impl Server {
    /// Whether `who` is `relation` of `artifact`, as One Core's permissions tuples say: `Err` says why not.
    pub async fn reaches(&self, who: &str, relation: &str, artifact: &str) -> Result<(), String> {
        let key = (who.to_string(), relation.to_string(), artifact.to_string());
        if self.held.reach.0.lock().unwrap().contains(&key) {
            return Ok(());
        }
        self.permissions_reach(who, relation, artifact).await?;
        self.held.reach.0.lock().unwrap().insert(key);
        Ok(())
    }

    /// Lets go of every answer kept of who reaches what.
    pub(super) fn forget_reach(&self) {
        self.held.reach.0.lock().unwrap().clear();
    }

    /// Whether whoever asked may ask for whoever else the request is for: a member of the group or the network.
    pub async fn acts(&self, who: &Principal) -> Result<(), String> {
        match (&who.actor, &who.subject) {
            (Some(actor), Some(subject)) if actor != subject => self.reaches(actor, "member", subject).await,
            _ => Ok(()),
        }
    }

    /// A member asking for a group or the network runs an app's tool only as far as they may themselves: a query as a
    /// viewer of what the app made for them (`<subject>/made/<app>`), a mutation as an editor.
    pub async fn may_run(&self, app: &Served, tool: &Value, who: &Principal) -> Result<(), String> {
        let (Some(actor), Some(subject)) = (&who.actor, &who.subject) else { return Ok(()) };
        if actor == subject {
            return Ok(());
        }
        let relation = if tool["kind"] == "query" { "viewer" } else { "editor" };
        self.reaches(actor, relation, &format!("{subject}/made/{}", app.name)).await
    }
}

use serde_json::Value;
