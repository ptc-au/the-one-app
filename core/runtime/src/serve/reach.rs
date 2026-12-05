//! Who may do what, as the apps that validate the hook `reach` say (Permissions), asked as One Core asks it: whether
//! whoever asked may ask for whoever else a request is for (`OneCore.Mcp.Principal.acts/3`), a member running an app's
//! tool for a group or the network (`OneCore.Apps.Calls`), and deploying for someone. An answer that lets it is kept, until an app that validates `reach` changes what it knows
//! (any mutation of it); one that refuses is asked again each time. Where no app validates `reach`, only the network's
//! first owner may do anything, but in a network being built.
use super::{Principal, Served, Server, led};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::Mutex;

/// The answers that let someone reach something: `(who, relation, artifact)`.
#[derive(Default)]
pub struct Kept(Mutex<HashSet<(String, String, String)>>);

fn housekeeping() -> Principal {
    Principal {
        actor: None,
        subject: Some("network".into()),
        caller: json!({ "kind": "housekeeping", "permissions": [] }),
    }
}

impl Server {
    /// Whether any app of the network's validates `reach`, which is asked for the network: one a person deployed for
    /// themselves has no say in it.
    fn decides(&self) -> bool {
        self.apps.read().unwrap().values().any(|a| a.owner == "network" && a.untrusted.is_none() && hooks(a, "reach"))
    }

    /// Whether `who` is `relation` of `artifact`, as the apps that validate `reach` say: `Err` says why not.
    pub async fn reaches(&self, who: &str, relation: &str, artifact: &str) -> Result<(), String> {
        let key = (who.to_string(), relation.to_string(), artifact.to_string());
        if self.held.reach.0.lock().unwrap().contains(&key) {
            return Ok(());
        }
        if !self.decides() {
            return match self.config.development || self.config.owners.first().is_some_and(|o| o == who) {
                true => Ok(()),
                false => {
                    Err("Nothing here decides who may do what, so only the network's first owner may do anything"
                        .into())
                }
            };
        }
        let about = json!({ "who": who, "relation": relation, "artifact": artifact });
        let answer = self.hook("validate", "reach", about, &housekeeping()).await?;
        if answer["ok"] == false {
            return Err(answer["reason"].as_str().unwrap_or("It isn't allowed").to_string());
        }
        self.held.reach.0.lock().unwrap().insert(key);
        Ok(())
    }

    /// What's kept of who reaches what is let go, as an app that validates `reach` changed what it knows.
    pub fn changed(&self, app: &Served, tool: &Value) {
        if tool["kind"] == "mutation" && hooks(app, "reach") {
            self.forget_reach();
        }
    }

    /// Lets go of every answer kept of who reaches what.
    pub(super) fn forget_reach(&self) {
        self.held.reach.0.lock().unwrap().clear();
    }

    /// Whether whoever asked may ask for whoever else the request is for: a member of the group or the network.
    pub async fn acts(&self, who: &Principal) -> Result<(), String> {
        match (&who.actor, &who.subject) {
            (Some(actor), Some(subject)) if actor != subject && led(actor) != Some(subject) => {
                self.reaches(actor, "member", subject).await
            }
            _ => Ok(()),
        }
    }

    /// A member asking for a group or the network runs an app's tool only as far as they may themselves: a query as a
    /// viewer of what the app made for them (`<subject>/made/<app>`), a mutation as an editor.
    pub async fn may_run(&self, app: &Served, tool: &Value, who: &Principal) -> Result<(), String> {
        let (Some(actor), Some(subject)) = (&who.actor, &who.subject) else { return Ok(()) };
        if actor == subject || led(actor) == Some(subject) {
            return Ok(());
        }
        let relation = if tool["kind"] == "query" { "viewer" } else { "editor" };
        self.reaches(actor, relation, &format!("{subject}/made/{}", app.name)).await
    }
}

/// Whether `app` hooks into `hook`.
fn hooks(app: &Served, hook: &str) -> bool {
    app.described["triggers"].as_array().into_iter().flatten().any(|t| t["kind"] == "hook" && t["hook"] == hook)
}
