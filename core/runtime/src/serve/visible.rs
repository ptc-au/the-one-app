//! What runs for whom, as `OneCore.Apps.Visible` has it. An app is its owner's, as its listing says (`network`, a
//! group or a user), and runs for:
//!
//! - everyone, where it's the network's;
//! - its owner, a group's for its members (each for the group) and a person's own for them;
//! - whoever else may see its repo, where it's from a repo of this network's Git Repos: someone else's app is theirs
//!   as sharing the repo publishes it (the `reach` hook, asked of the apps that decide).
//!
//! A request is for a subject (`users/<name>`, `groups/<name>` or `network`, or a sharing link's holder, which is for
//! whoever the link leads to), and reaches only the apps that run for it. The network's apps are for everyone, so a
//! call of one asks nothing.
use super::{Principal, Served, Server, deploy::network_repo, tools::owner};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

/// The apps that run for a subject, by name, each with who it runs `for`: `network`, a group, or the subject's owner.
pub type Seen = BTreeMap<String, String>;

/// Whoever a request is for, asked which apps run for them.
pub struct Viewer<'a> {
    server: &'a Server,
    own: Option<String>,
    link: bool,
    groups: Option<Vec<String>>,
}

impl Server {
    pub fn viewer(&self, subject: Option<&str>) -> Viewer<'_> {
        Viewer {
            server: self,
            own: subject.and_then(owner),
            link: subject.is_some_and(super::is_link),
            groups: None,
        }
    }

    /// The apps that run for `subject`, by name.
    pub async fn seen(&self, subject: Option<&str>) -> Seen {
        let mut viewer = self.viewer(subject);
        let apps: Vec<Arc<Served>> = self.apps.read().unwrap().values().cloned().collect();
        let mut seen = Seen::new();
        for app in apps {
            if let Some(whose) = viewer.sees(&app).await {
                seen.insert(app.name.clone(), whose);
            }
        }
        seen
    }

    /// The groups the user `who` is a member of, as the apps that run for the network and collect `groups` say, asked by
    /// them. An app that couldn't answer adds none.
    async fn groups_of(&self, who: &str) -> Vec<String> {
        let asked = Principal {
            actor: Some(who.to_string()),
            subject: Some("network".into()),
            caller: json!({ "kind": "person", "user": who }),
        };
        let Ok((parts, _failed)) = self.heard("collect", "groups", json!({ "who": who }), &asked).await else {
            return vec![];
        };
        let mut groups: Vec<String> = parts
            .as_object()
            .into_iter()
            .flatten()
            .flat_map(|(_, a)| a["groups"].as_array().into_iter().flatten())
            .filter_map(|g| g.as_str().filter(|g| g.starts_with("groups/")).map(String::from))
            .collect();
        groups.sort();
        groups.dedup();
        groups
    }
}

impl Viewer<'_> {
    /// Who `app` runs for here, or none where it doesn't run for them.
    pub async fn sees(&mut self, app: &Served) -> Option<String> {
        if app.owner == "network" {
            return Some("network".into());
        }
        let own = self.own.clone()?;
        if app.owner == own {
            return Some(own);
        }
        if own.starts_with("users/") && !self.link && app.owner.starts_with("groups/") {
            if self.groups.is_none() {
                self.groups = Some(self.server.groups_of(&own).await);
            }
            return self.groups.iter().flatten().any(|g| *g == app.owner).then(|| app.owner.clone());
        }
        // Someone else's app is seen where its repo is one of this network's that the network's apps say they may see.
        if app.owner.starts_with("users/") && own != "network" && self.repo_viewed(&own, &app.from).await {
            return Some(own);
        }
        None
    }

    async fn repo_viewed(&self, who: &str, from: &Value) -> bool {
        let Some(repo) = from["source"].as_str().and_then(network_repo) else { return false };
        let (bucket, key) = (self.server.config.bucket.clone(), format!("{repo}/repo.json"));
        let there = tokio::task::spawn_blocking(move || {
            use crate::database::bucket::BucketStore;
            bucket.read(&key).map(|r| r.is_some())
        })
        .await;
        matches!(there, Ok(Ok(true))) && self.server.reaches(who, "viewer", &repo).await.is_ok()
    }
}
