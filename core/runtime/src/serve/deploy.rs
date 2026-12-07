//! Deploying an app, as One Core's `deploy` and `apps_update` tools do (and an app's `env.APPS.deploy`, as Git Repos
//! does on a push). This decides the call, as every tool's call is decided here: whose app it is, whether it runs
//! trusted, whether the person may. The network's edge does the rest (`core/edge/deploy/deploy.ts`): it reads the repo,
//! builds the app in a sandbox, keeps `source.zip` and `build.zip` in the bucket
//! (`<owner>/apps/<name>/commits/<commit>/<generation>/`) and lists the app over the listing it read
//! (`network/deployed/<owner>/<name>`), which this server then loads (`listings`). An app that doesn't build says why
//! before it's listed, so the version already running stays.
use super::{Principal, Server};
use crate::database::bucket::BucketStore;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

/// The repo of this network's Git Repos a source names, `<owner>/made/git-repos/<name>`, as `<transport>::<address>`.
pub(super) fn network_repo(source: &str) -> Option<String> {
    let pattern =
        regex::Regex::new(r"^[a-z][a-z0-9+.-]*::((?:users/[^/]+|groups/[^/]+|network)/made/git-repos/[^/]+)$")
            .expect("a pattern");
    pattern.captures(source).map(|c| c[1].to_string())
}

impl Server {
    /// The app `name` for `subject`, as its listing says it: the listing's key, its blob's tag and what it says.
    fn listed_app(&self, subject: &str, name: &str) -> Result<Option<(String, String, Value)>, String> {
        let key = format!("network/deployed/{subject}/{name}");
        let read = self.config.bucket.read(&key).map_err(|e| e.to_string())?;
        Ok(read.map(|(blob, tag)| (key, tag, serde_json::from_slice(&blob).unwrap_or(Value::Null))))
    }

    /// `deploy`: the app `name` from `inputs` (`from`, and `new`): over the one of that name the person finds here,
    /// whoever's it is, or else a new one for whoever they ask for; the repo's owner's where it's one of this
    /// network's. Whoever deploys stays the person, allowed as its owner or its editor.
    pub(super) async fn deploy_tool(
        self: &Arc<Self>,
        name: &str,
        inputs: &Value,
        who: &Principal,
    ) -> Result<Value, String> {
        if !name.starts_with(|c: char| c.is_ascii_lowercase())
            || !name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(refused("An app's name is lowercase letters, digits and hyphens, starting with a letter"));
        }
        if super::tools::owns_namespace(name) {
            return Err(refused(format!("{name} is part of One Core, not an app to deploy.")));
        }
        let from = &inputs["from"];
        if from["dirty"] == true {
            return Err(refused(format!(
                "{name} wasn't deployed: its files have changes not committed. Commit them, push, then deploy."
            )));
        }
        if inputs.get("files").is_some_and(|f| !f.is_null()) {
            return Err(refused(format!(
                "{name} wasn't deployed: what's live is a commit. Commit its files, push, then deploy from the repo."
            )));
        }
        let actor = who.actor.clone().ok_or_else(|| refused("A deploy is for a person"))?;
        // An app from a repo of the network's is its repo's owner's, whoever deploys it.
        let repo = match from["source"].as_str().and_then(network_repo) {
            Some(repo) => {
                let (bucket, key) = (self.config.bucket.clone(), format!("{repo}/repo.json"));
                let there = tokio::task::spawn_blocking(move || bucket.read(&key).map(|r| r.is_some()))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                there.then_some(repo)
            }
            None => None,
        };
        // One added to the App Store from outside the network is built once, for the network, by anyone, and runs
        // untrusted only for whoever adds it to an App Library (`library`): it's new, so no one's app is replaced by it.
        let store = inputs["store"] == true;
        if store && (repo.is_some() || from["source"].is_null()) {
            return Err(refused(format!(
                "{name} wasn't added: the App Store takes an app from a git URL outside the network. One from a repo here is in it already."
            )));
        }
        let asked = who.subject.clone().unwrap_or_else(|| "network".into());
        let subject = match &repo {
            Some(repo) => repo.split("/made/").next().unwrap_or_default().to_string(),
            None if store => "network".into(),
            None if inputs["new"] == true => asked,
            None => self.found(&actor, &asked, name).await?.unwrap_or(asked),
        };
        let app = self.listed_app(&subject, name)?;
        if store && (app.is_some() || self.served(name).is_some()) {
            return Err(refused(format!("There's an app named {name} here already. Add it from the App Store, or give this one another name.")));
        }
        let trusted = match from["source"].as_str() {
            _ if store => false,
            Some(source) => self.trusted(source, &subject).await?,
            None => app.as_ref().is_none_or(|(_, _, listed)| listed["trusted"] != false),
        };
        match (&repo, &app) {
            _ if store => {}
            (Some(repo), _) => self.reaches(&actor, "editor", repo).await.map_err(refused)?,
            (None, None) => self.reaches(&actor, "owner", &subject).await.map_err(refused)?,
            (None, Some(_)) => {
                self.reaches(&actor, "editor", &format!("{subject}/apps/{name}")).await.map_err(refused)?
            }
        }
        let Some(source) = from["source"].as_str() else {
            return Err(refused(format!(
                "{name} wasn't deployed: give the git repo and commit it's at (from)."
            )));
        };
        self.ship(&subject, name, from.clone(), source, trusted, false, who).await?;
        Ok(self.deployed_answer(name, trusted))
    }

    /// `apps_update`: the app `name` the person finds here, to the latest commit of the repo it was deployed from.
    pub(super) async fn update_tool(self: &Arc<Self>, name: &str, who: &Principal) -> Result<Value, String> {
        let actor = who.actor.clone().ok_or_else(|| refused("An update is for a person"))?;
        let asked = who.subject.clone().unwrap_or_else(|| "network".into());
        let subject = self.found(&actor, &asked, name).await?.unwrap_or(asked);
        let Some((_, _, listed)) = self.listed_app(&subject, name)?.filter(|(_, _, l)| l["generation"].is_u64()) else {
            return Err(refused(format!("There's no app named {name} here.")));
        };
        if self.reaches(&actor, "owner", &subject).await.is_err() {
            self.reaches(&actor, "editor", &format!("{subject}/apps/{name}")).await.map_err(refused)?;
        }
        let mut from = listed["from"].clone();
        let Some(source) = from["source"].as_str().map(String::from) else {
            return Err(refused(format!("{name} wasn't deployed from a git repo, so it has nothing to update from.")));
        };
        let trusted = listed["trusted"] != false;
        // The commit it was at is what the latest is compared to, so a repo with nothing newer is no deploy.
        from["commit"] = Value::Null;
        self.ship(&subject, name, from, &source, trusted, true, who).await?;
        // The app as `apps` lists it, where `deploy` answers with its listing.
        let app = self.served(name).ok_or_else(|| refused(format!("{name} isn't running")))?;
        let commit = app.commit.rsplit_once('.').map_or(app.commit.as_str(), |(c, _)| c);
        Ok(json!({
            "name": name, "for": subject, "app": format!("{}/apps/{name}", app.owner), "commit": commit, "trusted": trusted,
            "requires": app.described["app"]["requires"].as_object().cloned().unwrap_or_default(),
            "platform": { "state": "runs", "why": null },
        }))
    }

    /// Whose app `name` is, of those `actor` finds here: the one for `subject` where there's one, else the network's,
    /// a group's they're in or their own, as a call by name finds it. None where they find none.
    async fn found(&self, actor: &str, subject: &str, name: &str) -> Result<Option<String>, String> {
        let bucket = self.config.bucket.clone();
        let keys = tokio::task::spawn_blocking(move || bucket.list("network/deployed/"))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        let owners: Vec<&str> = keys
            .iter()
            .filter_map(|k| k.strip_prefix("network/deployed/")?.rsplit_once('/'))
            .filter(|(_, other)| *other == name)
            .map(|(owner, _)| owner)
            // A listing with no version (`Listing::read`) is no app here: where it's a person's own, it must not hide
            // the network's of the name, whose update or deploy it would send down the path of an untrusted app.
            .filter(|owner| self.listed_app(owner, name).ok().flatten().is_some_and(|(_, _, l)| l["generation"].is_u64()))
            .collect();
        if owners.contains(&subject) {
            return Ok(Some(subject.to_string()));
        }
        for owner in owners {
            if owner == "network"
                || owner == actor
                || (owner.starts_with("groups/") && self.reaches(actor, "member", owner).await.is_ok())
            {
                return Ok(Some(owner.to_string()));
            }
        }
        Ok(None)
    }

    /// Has the edge build the app `name` for `subject` from the repo `source` at `from` (`source`, a `commit` or the `ref`
    /// whose commit it is, the default branch's where neither is given, and the app's folder `path`), as an app that's
    /// `trusted` or not is, and list it; with `newer`, only where the repo's latest commit isn't the one `from` names.
    /// Then loads it, so it answers at once.
    #[allow(clippy::too_many_arguments)]
    async fn ship(
        self: &Arc<Self>,
        subject: &str,
        name: &str,
        from: Value,
        source: &str,
        trusted: bool,
        newer: bool,
        who: &Principal,
    ) -> Result<(), String> {
        // The runtime serves one app of a name, whoever it's for: a second one would replace the first for everyone.
        if let Some(other) = self.served(name).filter(|s| s.owner != subject) {
            return Err(refused(format!(
                "{name} wasn't deployed: this server already serves a {name} of {}'s, and doesn't serve two of a name yet.",
                other.owner
            )));
        }
        // What a repo of this network's Git Repos holds is given as its Artifacts remote + short-lived read token.
        let (remote, token) = if source.contains("::") && !source.starts_with("::") {
            let given = self
                .hook("collect", "source", json!({ "source": source }), who)
                .await
                .map_err(|why| refused(format!("{name} wasn't deployed: {why}")))?;
            let found = given
                .as_object()
                .into_iter()
                .flatten()
                .find_map(|(_, a)| Some((a["remote"].as_str()?.to_string(), a["token"].as_str()?.to_string())));
            let (remote, token) = found.ok_or_else(|| refused(format!("{name} wasn't deployed: Nothing here gives {source}")))?;
            (Some(remote), Some(token))
        } else {
            (None, None)
        };
        let body = json!({
            "name": name, "subject": subject, "from": from, "trusted": trusted, "newer": newer, "remote": remote, "token": token,
        });
        self.at_edge("/network/deploy", body).await?;
        self.listings().await.map_err(|e| refused(format!("{name} was deployed, but this server couldn't load it: {e:#}")))?;
        Ok(())
    }

    /// What `deploy` and `apps_update` answer: the app as it's loaded now.
    fn deployed_answer(&self, name: &str, trusted: bool) -> Value {
        let Some(app) = self.served(name) else { return Value::Null };
        let m = &app.described["app"];
        // What a person reads of it where it's listed: its icon as a `data:` address, as One Core's listing has it, so
        // it needs nothing else to be drawn.
        let icon = m["icon"].as_str().and_then(|path| icon_data(&app.folder, path)).map_or(Value::Null, Value::String);
        let entrypoints: Vec<Value> = self
            .entrypoints(&app)
            .iter()
            .map(|e| json!({ "name": e["name"], "icon": icon, "category": e["category"] }))
            .collect();
        let widgets: Vec<Value> =
            m["widgets"].as_array().into_iter().flatten().map(|w| json!({ "name": w.get("name").unwrap_or(&m["title"]), "sizes": w["sizes"] })).collect();
        json!({
            "name": name,
            "commit": app.commit.rsplit_once('.').map_or(app.commit.as_str(), |(c, _)| c),
            "trusted": trusted,
            "requires": m["requires"].as_object().cloned().unwrap_or_default(),
            "warnings": null,
            "listing": {
                "title": m["title"], "icon": icon.clone(), "subtitle": m["subtitle"], "about": m["about"],
                "category": m["category"], "entrypoints": entrypoints, "widgets": widgets,
            },
        })
    }
}

/// An icon, the file `path` of an app's folder, as a `data:` address.
fn icon_data(folder: &Path, path: &str) -> Option<String> {
    if path.contains("..") {
        return None;
    }
    let bytes = std::fs::read(folder.join(path)).ok()?;
    let kind = mime_guess::from_path(path).first_or_octet_stream();
    Some(format!("data:{kind};base64,{}", base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes)))
}
