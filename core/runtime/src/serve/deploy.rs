//! Deploying an app, as One Core's `deploy` and `apps_update` tools do (and an app's `env.APPS.deploy`, as Git Repos
//! does on a push): its files are the zip of a commit of a git repo, fetched here (`fetch`), or what the call sends
//! to a network being built. The app is built and loaded first, so one that doesn't build says why and the version
//! already running stays. Then its source and its build are kept in the bucket, where every server loads it from
//! (`<owner>/apps/<name>/commits/<commit>/<generation>/`: `source.zip` and `build.zip`), and its listing is written
//! over the one this read, which is what makes it live for the network's other servers (`listed`).
//! Why Bun + Vite builds stay on the server: enables 0.4–1.3 s `git push` deploys and pasting any GitHub URL from a
//! phone in the App Store with zero CI setup.
use super::listed::Seen;
use super::{Principal, Server, core_apps};
use crate::database::bucket::{BucketStore, WriteStatus};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

/// The repo the core's apps are deployed from (`Server::update_core_apps`).
const CORE: &str = "https://github.com/ptc-au/the-one-app";

/// Git's own, as a deploy reads a repo: a file is its committed bytes whatever machine reads it.
const BYTES: [&str; 4] = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"];

/// How git is run for an untrusted app: over https alone, signed in as nobody.
const UNTRUSTED: [&str; 6] =
    ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "credential.helper="];

/// The repo of this network's Git Repos a source names, `<owner>/made/git-repos/<name>`, as `<transport>::<address>`.
pub(super) fn network_repo(source: &str) -> Option<String> {
    let pattern =
        regex::Regex::new(r"^[a-z][a-z0-9+.-]*::((?:users/[^/]+|groups/[^/]+|network)/made/git-repos/[^/]+)$")
            .expect("a pattern");
    pattern.captures(source).map(|c| c[1].to_string())
}

fn git(folder: &Path, trusted_args: &[&str], args: &[&str]) -> Result<Vec<u8>, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(folder)
        .args(BYTES)
        .args(trusted_args)
        .args(args)
        .output()
        .map_err(|e| format!("couldn't run git: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(out.stdout)
}

fn trimmed(out: Vec<u8>) -> String {
    String::from_utf8_lossy(&out).trim().to_string()
}

/// What a deploy is: the zip of the app's files, where they're from, and the name of its commit.
struct Source {
    zip: Vec<u8>,
    from: Value,
    commit: String,
}

impl Server {
    /// The app `name` for `subject`, as its listing says it: the listing's key, its blob's tag and what it says.
    fn listed_app(&self, subject: &str, name: &str) -> Result<Option<(String, String, Value)>, String> {
        let key = format!("network/deployed/{subject}/{name}");
        let read = self.config.bucket.read(&key).map_err(|e| e.to_string())?;
        Ok(read.map(|(blob, tag)| (key, tag, serde_json::from_slice(&blob).unwrap_or(Value::Null))))
    }

    /// `deploy`: the app `name` from `inputs` (`files` or `from`, and `new`): over the one of that name the person
    /// finds here, whoever's it is, or else a new one for whoever they ask for; the repo's owner's where it's one of
    /// this network's. Whoever deploys stays the person, allowed as its owner or its editor.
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
        if from["dirty"] == true && !self.config.development {
            return Err(refused(format!(
                "{name} wasn't deployed: its files have changes not committed. Commit them, push, then deploy."
            )));
        }
        if inputs.get("files").is_some_and(|f| !f.is_null()) && from["source"].is_null() && !self.config.development {
            return Err(refused(format!(
                "{name} wasn't deployed: what's live is a commit. Commit its files, push, then deploy from the repo (`one deploy --files-from <folder>`)."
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
        let source = match (inputs.get("files").filter(|f| !f.is_null()), from["source"].as_str()) {
            (Some(files), _) => files_zip(files, from).map_err(refused)?,
            (None, Some(source)) => self
                .fetch(name, from, source, trusted, who)
                .await
                .map_err(|why| refused(format!("{name} wasn't deployed: {why}")))?,
            _ => {
                return Err(refused(format!(
                    "{name} wasn't deployed: give its files, or the git repo and commit they're at (from)."
                )));
            }
        };
        self.go_live(&subject, name, source, trusted, app).await?;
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
        let was = from["commit"].take();
        let trusted = listed["trusted"] != false;
        let latest = self.fetch(name, &from, &source, trusted, who).await.map_err(refused)?;
        if Some(latest.commit.as_str()) == was.as_str() {
            return Err(refused(format!("{name} is up to date: {source} has nothing newer.")));
        }
        let app = self.listed_app(&subject, name)?;
        self.go_live(&subject, name, latest, trusted, app).await?;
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

    /// Fetches the app `name` at `from` (`source`, a `commit` or the `ref` whose commit it is, the default branch's
    /// where neither is given, and the app's folder `path`: the repo itself where it has a `SKILL.md` and `apps/<name>`
    /// otherwise) from the repo `source` names, as an app that's `trusted` or not is.
    async fn fetch(
        &self,
        name: &str,
        from: &Value,
        source: &str,
        trusted: bool,
        who: &Principal,
    ) -> Result<Source, String> {
        // What a repo of this network's Git Repos holds is given as a git bundle by the app that keeps it.
        let bundle = if source.contains("::") && !source.starts_with("::") {
            let given =
                self.hook("collect", "source", json!({ "source": source }), who).await.map_err(|e| e.to_string())?;
            let found = given.as_object().into_iter().flatten().find_map(|(_, a)| a["bundle"].as_str());
            let found = found.ok_or_else(|| format!("Nothing here gives {source}"))?;
            Some(base64::Engine::decode(&base64::engine::general_purpose::STANDARD, found).map_err(|e| e.to_string())?)
        } else {
            None
        };
        let (work, from, name, source) = (self.config.work.clone(), from.clone(), name.to_string(), source.to_string());
        let bucket = self.config.bucket.clone();
        tokio::task::spawn_blocking(move || read_repo(&work, &bucket, &name, &from, &source, trusted, bundle))
            .await
            .map_err(|e| e.to_string())?
    }

    /// Builds and loads what `source` is, then keeps it in the bucket and lists it over `was` (the listing as read).
    async fn go_live(
        self: &Arc<Self>,
        subject: &str,
        name: &str,
        source: Source,
        trusted: bool,
        was: Option<(String, String, Value)>,
    ) -> Result<(), String> {
        let mut seen = self.listed.lock().await;
        // The runtime serves one app of a name, whoever it's for: a second one would replace the first for everyone.
        if let Some(other) = self.served(name).filter(|s| s.owner != subject) {
            return Err(refused(format!(
                "{name} wasn't deployed: this server already serves a {name} of {}'s, and doesn't serve two of a name yet.",
                other.owner
            )));
        }
        let generation = was.as_ref().and_then(|(_, _, l)| l["generation"].as_u64()).unwrap_or(0) + 1;
        let code = format!("{}.{generation}", source.commit);
        self.unpack_listed_apps(name).await;
        let (work, tools, builds) =
            (self.config.work.clone(), self.code().tools.clone(), self.config.work.join("builds"));
        let (app, built_code, zip) = (name.to_string(), code.clone(), source.zip.clone());
        let built = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            let root = crate::apps::unpack(&work, &app, &built_code, || Ok(zip))?;
            crate::apps::build_unpacked(&tools, &root, &built_code, &app, &builds)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| refused(format!("{name} wasn't deployed: {e:#}")))?;
        let Some(built) = built else {
            return Err(refused(format!(
                "{name} wasn't deployed: it has no server/index.ts, which is what this server runs."
            )));
        };
        self.keep_images(&built.folder).await.map_err(|e| refused(format!("{name} wasn't deployed: {e}")))?;
        let archive = built.archive().map_err(|e| refused(format!("{name} wasn't deployed: {e:#}")))?;
        self.load(built, source.from.clone(), trusted, subject)
            .await
            .map_err(|e| refused(format!("{name} wasn't deployed: {e:#}")))?;
        let earlier = was.as_ref().and_then(|(_, _, l)| l["code"].as_str()).map(String::from);
        let listing = json!({
            "generation": generation, "code": code, "trusted": trusted, "from": source.from,
            "before": was.as_ref().and_then(|(_, _, l)| l["code"].as_str()),
        });
        let (bucket, kept) =
            (self.config.bucket.clone(), super::listed::kept(subject, name, &code).map_err(|e| e.to_string())?);
        let key = format!("network/deployed/{subject}/{name}");
        let (tag, body, zip) = (was.as_ref().map(|(_, tag, _)| tag.clone()), listing.to_string(), source.zip);
        let written = tokio::task::spawn_blocking(move || -> Result<WriteStatus, String> {
            bucket.write(&format!("{kept}source.zip"), &zip).map_err(|e| e.to_string())?;
            bucket.write(&format!("{kept}build.zip"), &archive).map_err(|e| e.to_string())?;
            match tag {
                Some(tag) => bucket.write_if_match(&key, body.as_bytes(), Some(&tag)),
                None => bucket.write_if_absent(&key, body.as_bytes()),
            }
            .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?;
        match written {
            Ok(WriteStatus::Ok) => {
                seen.insert(
                    name.to_string(),
                    Seen { key: format!("network/deployed/{subject}/{name}"), code, from: source.from.clone(), why: None },
                );
                self.told_apps();
                // Its earlier code's images are no one's now. A sweep that fails leaves them in the bucket.
                if let Some(earlier) = earlier {
                    if let Err(e) = self.sweep_images(subject, name, &earlier).await {
                        eprintln!("{name}'s earlier container images weren't removed from the bucket: {e}");
                    }
                }
                Ok(())
            }
            other => {
                // What was loaded isn't what's listed: unload or reload what's listed now.
                drop(seen);
                if was.is_none() {
                    self.unload(name);
                } else if let Err(e) = self.listings().await {
                    eprintln!("the listings of the apps deployed: {e:#}");
                }
                Err(refused(match other {
                    Ok(_) => format!("{name} was deployed by someone else while this was building. Deploy it again."),
                    Err(e) => e,
                }))
            }
        }
    }

    /// Takes the network's core apps to this server's build, as the network's active server does once it runs one
    /// (`Lifecycle::heard`), as One Core's `update_core_apps` did: each app of the core's repo at the build's commit
    /// that's behind it (`core_apps::behind`) is deployed for the network from git, so a release of the core is a
    /// release of its apps to every network, with nothing told which networks there are. Each is decided on the
    /// listing it's then written over, so one deployed meanwhile, by a person or another server, isn't written over.
    pub async fn update_core_apps(self: &Arc<Self>) -> Result<(), String> {
        let _updating = self.updating.lock().await;
        let build = self.build_name();
        // A network being built runs a build with no commit.
        let Some(short) = build.split_once('+').and_then(|(_, m)| m.split('.').nth(1)).map(String::from) else {
            return Ok(());
        };
        let fetches = self.config.work.join("fetches");
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).map_err(|e| e.to_string())?;
        let copy = fetches.join(hex::encode(random));
        let cloned = {
            let (fetches, copy, short) = (fetches.clone(), copy.clone(), short.clone());
            tokio::task::spawn_blocking(move || -> Result<(String, Vec<String>), String> {
                std::fs::create_dir_all(&fetches).map_err(|e| e.to_string())?;
                let copy = copy.to_string_lossy();
                git(&fetches, &[], &["clone", "--quiet", "--bare", "--filter=blob:none", "--", CORE, &copy])?;
                let copy = Path::new(&*copy);
                let commit = trimmed(git(copy, &[], &["rev-parse", "--verify", "--quiet", "--end-of-options", &format!("{short}^{{commit}}")])?);
                let names = trimmed(git(copy, &[], &["ls-tree", "-d", "--name-only", "--end-of-options", &commit, "apps/"])?);
                Ok((commit, names.lines().filter_map(|l| l.strip_prefix("apps/")).map(String::from).collect()))
            })
            .await
            .map_err(|e| e.to_string())?
        };
        let result = match cloned {
            Ok((commit, names)) => {
                for name in names {
                    match self.update_core_app(&copy, &name, &commit).await {
                        Ok(true) => eprintln!("{name} is deployed for the network at the core's {short}"),
                        Ok(false) => {}
                        Err(why) => eprintln!("{name} wasn't deployed for the network at the core's {short}: {why}"),
                    }
                }
                Ok(())
            }
            Err(why) => Err(format!("The core's apps weren't taken to {short}: {why}")),
        };
        let _ = std::fs::remove_dir_all(&copy);
        result
    }

    /// Deploys each app of a network being built's checkout, every folder of `apps`, for the network as its files are
    /// there, as their author publishes them with `one deploy --files-from`.
    pub(super) async fn deploy_folders(self: &Arc<Self>, apps: &Path) -> anyhow::Result<()> {
        let mut names: Vec<String> = std::fs::read_dir(apps)?
            .filter_map(|entry| entry.ok().filter(|e| e.path().is_dir())?.file_name().into_string().ok())
            .collect();
        names.sort();
        for name in names {
            let folder = apps.join(&name);
            let source = tokio::task::spawn_blocking(move || folder_zip(&folder)).await?.map_err(anyhow::Error::msg)?;
            let app = self.listed_app("network", &name).map_err(anyhow::Error::msg)?;
            match self.go_live("network", &name, source, true, app).await {
                Ok(()) => eprintln!("{name} is deployed for the network"),
                Err(why) => eprintln!("{name} wasn't deployed for the network: {why}"),
            }
        }
        Ok(())
    }

    /// Deploys the core's app `name` for the network at `commit` of the core's repo cloned at `copy`, where it's behind
    /// it: whether it was deployed.
    async fn update_core_app(self: &Arc<Self>, copy: &Path, name: &str, commit: &str) -> Result<bool, String> {
        let app = self.listed_app("network", name)?;
        let core = repo_of(&json!({ "source": CORE }));
        let listed = match &app {
            None => core_apps::Listed::Absent,
            Some((_, _, listed)) => match (repo_of(&listed["from"]), listed["from"]["commit"].as_str()) {
                (repo @ Some(_), Some(was)) if repo == core => core_apps::Listed::Core(was.to_string()),
                (Some(_), Some(_)) => core_apps::Listed::Other,
                _ => core_apps::Listed::NoCommit,
            },
        };
        let (copy, path, commit) = (copy.to_path_buf(), format!("apps/{name}"), commit.to_string());
        let source = tokio::task::spawn_blocking(move || -> Result<Option<Source>, String> {
            let behind = core_apps::behind(&listed, &commit, |was| {
                let newer = git(&copy, &[], &["merge-base", "--is-ancestor", &commit, was]).is_ok();
                let tree = |at: &str| git(&copy, &[], &["rev-parse", "--verify", "--quiet", "--end-of-options", &format!("{at}:{path}")]).ok();
                (newer, tree(was) == tree(&commit))
            });
            if !behind {
                return Ok(None);
            }
            let zip = git(&copy, &[], &["archive", "--format=zip", "--end-of-options", &format!("{commit}:{path}")])?;
            let root = trimmed(git(&copy, &[], &["rev-list", "--max-parents=0", "--reverse", "--end-of-options", &commit])?);
            let from = json!({ "source": CORE, "ref": null, "commit": commit, "path": path, "root": root.lines().next() });
            Ok(Some(Source { zip, from, commit }))
        })
        .await
        .map_err(|e| e.to_string())??;
        let Some(source) = source else { return Ok(false) };
        self.go_live("network", name, source, true, app).await?;
        Ok(true)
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

/// The git repo a deploy's `from` names, written one way however it was given: `owner/repo` for GitHub's, as
/// `one deploy` takes it.
fn repo_of(from: &Value) -> Option<String> {
    let source = from["source"].as_str()?.to_lowercase();
    let source = source.trim_end_matches('/').trim_end_matches(".git");
    let github = regex::Regex::new(r"^(https?://|ssh://git@|git@)github\.com[/:]").expect("a pattern");
    Some(github.replace(source, "").into_owned())
}

/// An app's folder in a repo at `commit`: the repo itself where it has a `SKILL.md`, `apps/<name>` otherwise.
fn folder(copy: &Path, commit: &str, name: &str) -> String {
    let skill = format!("{commit}:SKILL.md");
    if git(copy, &[], &["rev-parse", "--verify", "--quiet", "--end-of-options", &skill]).is_ok() {
        String::new()
    } else {
        format!("apps/{name}")
    }
}

/// The app that the app deployed from `from` at `path` is a fork of, as GitHub has a fork:
/// an app of another repo, itself no fork, at the same folder of a repo whose history this one's shares, by their first
/// commit, or for one deployed before that was kept, by its commit being in this one's history, which git is asked of
/// all at once. Its artifact, or none.
fn fork(
    bucket: &crate::database::bucket::S3Bucket,
    copy: &Path,
    roots: &[&str],
    from: &Value,
    path: &str,
) -> Result<Option<String>, String> {
    let repo = repo_of(from);
    let mut apps: Vec<(String, Value)> = vec![];
    for key in bucket.list("network/deployed/").map_err(|e| e.to_string())? {
        let Some((owner, name)) = key.strip_prefix("network/deployed/").and_then(|k| k.rsplit_once('/')) else {
            continue;
        };
        let Some((blob, _)) = bucket.read(&key).map_err(|e| e.to_string())? else { continue };
        let Ok(listing) = serde_json::from_slice::<Value>(&blob) else { continue };
        let theirs = &listing["from"];
        let shared = theirs["path"].is_null() || theirs["path"] == path;
        if theirs["commit"].is_string() && theirs["fork"].is_null() && repo_of(theirs).is_some_and(|t| Some(&t) != repo.as_ref()) && shared {
            apps.push((format!("{owner}/apps/{name}"), theirs.clone()));
        }
    }
    let commits: Vec<&str> =
        apps.iter().filter(|(_, f)| f["root"].is_null()).filter_map(|(_, f)| f["commit"].as_str()).collect();
    let present = present(copy, &commits)?;
    Ok(apps.into_iter().find_map(|(artifact, theirs)| {
        let commit = theirs["commit"].as_str()?;
        let shares = match theirs["root"].as_str() {
            Some(root) => roots.contains(&root),
            None => present.contains(commit),
        };
        let name = artifact.rsplit('/').next().unwrap_or_default();
        let folder = match theirs["path"].as_str() {
            Some(path) => path.to_string(),
            None => folder(copy, commit, name),
        };
        (shares && folder == path).then_some(artifact)
    }))
}

/// Which of `commits` a copy has in its history, in one run of git: a run for each takes 0.3 s where it hasn't the
/// commit, and one a blob-less clone hasn't it fetches from the remote first, which has none of it either.
fn present(copy: &Path, commits: &[&str]) -> Result<std::collections::HashSet<String>, String> {
    use std::io::Write;
    use std::process::Stdio;
    if commits.is_empty() {
        return Ok(Default::default());
    }
    let mut run = Command::new("git")
        .arg("-C")
        .arg(copy)
        .args(BYTES)
        .args(["cat-file", "--batch-check=%(objectname) %(objecttype)"])
        .env("GIT_NO_LAZY_FETCH", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("couldn't run git: {e}"))?;
    let mut wants = run.stdin.take().ok_or("git has no input")?;
    let list: String = commits.iter().map(|c| format!("{c}\n")).collect();
    let writer = std::thread::spawn(move || wants.write_all(list.as_bytes()));
    let out = run.wait_with_output().map_err(|e| e.to_string())?;
    let _ = writer.join();
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| line.strip_suffix(" commit").map(String::from))
        .collect())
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

/// A network being built is sent an app's files: each one's text, or `{base64}` for one that isn't, as a zip.
fn files_zip(files: &Value, from: &Value) -> Result<Source, String> {
    if files.as_object().is_none_or(|f| f.is_empty()) {
        return Err("An app's files are text by their paths".into());
    }
    let mut each = vec![];
    for (path, data) in files.as_object().into_iter().flatten() {
        let bytes = match data["base64"].as_str() {
            Some(b64) => {
                base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64).map_err(|e| e.to_string())?
            }
            None => data.as_str().unwrap_or_default().as_bytes().to_vec(),
        };
        each.push((path.clone(), bytes));
    }
    zipped(each, from)
}

/// An app's folder in a checkout, as `one deploy --files-from` sends it: the files git has or would have there.
fn folder_zip(folder: &Path) -> Result<Source, String> {
    let listed = git(folder, &[], &["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."])?;
    let mut each = vec![];
    for path in listed.split(|b| *b == 0).filter(|p| !p.is_empty()) {
        let path = String::from_utf8_lossy(path).into_owned();
        // One git has that was deleted since.
        if let Ok(bytes) = std::fs::read(folder.join(&path)) {
            each.push((path, bytes));
        }
    }
    zipped(each, &Value::Null)
}

/// The files `each`, by their paths, as a zip, from `from`: its commit, where it names one, and a hash of them.
fn zipped(each: Vec<(String, Vec<u8>)>, from: &Value) -> Result<Source, String> {
    use std::io::Write;
    let mut out = std::io::Cursor::new(Vec::new());
    let mut zip = zip::ZipWriter::new(&mut out);
    let mut hash = Sha256::new();
    for (path, bytes) in each {
        hash.update(path.as_bytes());
        hash.update(&bytes);
        zip.start_file(path, zip::write::SimpleFileOptions::default()).map_err(|e| e.to_string())?;
        zip.write_all(&bytes).map_err(|e| e.to_string())?;
    }
    zip.finish().map_err(|e| e.to_string())?;
    let dirty = format!("dirty.{}", &hex::encode(hash.finalize())[..12]);
    let commit = match from["commit"].as_str() {
        Some(commit) => format!("{commit}.{dirty}"),
        None => dirty,
    };
    Ok(Source { zip: out.into_inner(), from: from.clone(), commit })
}

/// Clones the repo, reads the commit and the app's folder at it as a zip.
fn read_repo(
    work: &Path,
    bucket: &crate::database::bucket::S3Bucket,
    name: &str,
    from: &Value,
    source: &str,
    trusted: bool,
    bundle: Option<Vec<u8>>,
) -> Result<Source, String> {
    let mut random = [0u8; 8];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let fetches = work.join("fetches");
    std::fs::create_dir_all(&fetches).map_err(|e| e.to_string())?;
    let copy = fetches.join(hex::encode(random));
    let bundled = fetches.join(format!("{}.bundle", hex::encode(random)));
    let read = (|| {
        let url = match &bundle {
            Some(bundle) => {
                std::fs::write(&bundled, bundle).map_err(|e| e.to_string())?;
                bundled.to_string_lossy().into_owned()
            }
            None if regex::Regex::new(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$").expect("a pattern").is_match(source)
                && !(trusted && Path::new(source).exists()) =>
            {
                format!("https://github.com/{source}.git")
            }
            None => source.to_string(),
        };
        let limit: &[&str] = if trusted || bundle.is_some() { &[] } else { &UNTRUSTED };
        // Git 2.43 ignores `--filter` on local clones (`uploadpack.allowFilter` is off by default), yet still marks
        // origin as a promisor remote; cloning a local shallow repo then loops spawning `promisor-remote` fetches
        // (`git-upload-pack` -> `pack-objects`) until the machine runs out of memory or tasks.
        let local = url.starts_with("file://") || Path::new(&url).exists();
        let copy_path = copy.to_string_lossy();
        let mut clone = vec!["clone", "--quiet", "--bare"];
        if !local {
            clone.push("--filter=blob:none");
        }
        clone.extend(["--", &url, &copy_path]);
        git(&fetches, limit, &clone).map_err(|e| format!("git clone said: {e}"))?;
        let rev = from["commit"].as_str().or(from["ref"].as_str()).unwrap_or("HEAD");
        let commit = trimmed(
            git(&copy, &[], &["rev-parse", "--verify", "--quiet", "--end-of-options", &format!("{rev}^{{commit}}")])
                .map_err(|e| format!("git rev-parse said: {e}"))?,
        );
        let path = match from["path"].as_str() {
            Some(path) => path.to_string(),
            None if git(
                &copy,
                &[],
                &["rev-parse", "--verify", "--quiet", "--end-of-options", &format!("{commit}:SKILL.md")],
            )
            .is_ok() =>
            {
                String::new()
            }
            None => format!("apps/{name}"),
        };
        let tree = if path.is_empty() { commit.clone() } else { format!("{commit}:{path}") };
        let zip = git(&copy, &[], &["archive", "--format=zip", "--end-of-options", &tree]).map_err(|_| {
            format!("{source} has no app at {} in {rev}", if path.is_empty() { "its root" } else { &path })
        })?;
        let roots =
            trimmed(git(&copy, &[], &["rev-list", "--max-parents=0", "--reverse", "--end-of-options", &commit])?);
        // A ref that's the commit itself, as a deploy that goes back to one names it, is no branch to update along.
        let mut kept = from.clone();
        if kept["ref"] == commit.as_str() {
            kept.as_object_mut().map(|o| o.remove("ref"));
        }
        let kept_from = json!({ "commit": commit, "path": path, "root": roots.lines().next() });
        for (k, v) in kept_from.as_object().into_iter().flatten() {
            kept[k] = v.clone();
        }
        let roots: Vec<&str> = roots.lines().collect();
        if let Some(fork) = fork(bucket, &copy, &roots, &kept, &path)? {
            kept["fork"] = json!(fork);
        }
        Ok(Source { zip, from: kept, commit })
    })();
    let _ = std::fs::remove_dir_all(&copy);
    let _ = std::fs::remove_file(&bundled);
    read
}
