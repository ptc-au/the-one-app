//! The views in the window, and the files each open app's page has loaded.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use ::client::{Changed, Client, Subscription};
use serde_json::{Value, json};
use url::Url;

use crate::{app, spawn, views};

/// In-flight reads of an app's file keyed by `<subject>|<uri>`, so concurrent reads share one network call.
type InFlightReads = HashMap<String, tokio::sync::watch::Receiver<Option<Result<(String, Vec<u8>), String>>>>;

/// The views in the window, by name: the window's own page (`client`) and each app that's open.
pub(crate) struct Views {
    pub(crate) client: Arc<Client>,
    pub(crate) subscriptions: Mutex<HashMap<String, Arc<Subscription>>>,
    /// The files each open app's page has loaded, by the app's name.
    pub(crate) loaded: Mutex<HashMap<String, HashSet<String>>>,
    /// Deduplicates concurrent uncached reads of an app's file (e.g. parallel prefetch + QuickJS module import).
    pub(crate) reading: Mutex<InFlightReads>,
    /// In-memory display names keyed by `<subject>|<entrypoint>`, populated whenever `listed()` returns.
    pub(crate) titles: Mutex<HashMap<String, String>>,
    pub(crate) started: Instant,
    /// The windows that are on screen, the Home Screen's (`main`) and on a computer each app's (`hosts`), so its
    /// views ask again when something changed.
    pub(crate) on_screen: Mutex<HashSet<String>>,
    /// Whether a server said something changed while the window wasn't on screen, so its views ask again once it is.
    pub(crate) missed: AtomicBool,
    /// The views each window has asked for, by its label (`asked`), and the windows that are put away, a computer's
    /// launcher summoned and gone again (`shown`): a view only windows that are put away ask for isn't on screen.
    pub(crate) windows: Mutex<Windows>,
    /// Whether this device hears its notifications yet: from when the window first shows its person's home.
    pub(crate) hearing: AtomicBool,
    /// When each app a server said was just deployed began deploying, by its name, in milliseconds since the Unix
    /// epoch, until its window is next drawn (`deployed`).
    pub(crate) deploys: Mutex<HashMap<String, u64>>,
}

impl Views {
    /// What `view` has been answered. A view that hears `changed` asks again.
    pub(crate) fn subscription(&self, view: &str) -> Arc<Subscription> {
        let mut shown = self.subscriptions.lock().expect("no view panics");
        let new = || {
            let view = view.to_owned();
            Subscription::new(self.client.clone(), move || {
                app().shell.emit("changed", json!(view));
                // The open apps the client's list no longer names load again, on it, and what it lists is kept in the
                // background, so the apps open with no server up.
                if view == "client" {
                    spawn(async {
                        let Ok(views) = views() else { return };
                        let Ok(listed) = views.listed(None).await else { return };
                        // What was kept is listed first and asked again behind it, so a menu bar extra it lacked is told here.
                        #[cfg(not(mobile))]
                        crate::computer::listed(&listed);
                        views.prefetch(&listed, None, None);
                        let outdated = views.outdated(None, &listed);
                        if !outdated.is_empty() {
                            eprintln!("{outdated:?} were loaded against a version this client no longer lists");
                            app().shell.emit("stale", json!(outdated));
                        }
                    });
                }
            })
        };
        shown.entry(view.to_owned()).or_insert_with(new).clone()
    }

    /// Says whether the window `label` is on screen. A phone's app is suspended while none is, so it hears nothing a
    /// server says then and takes it that something changed (`missed`): on 21 Nov an iPhone's Sign In & Security still
    /// said servers were waiting for a key its passkey had just handed them, in Safari, as the app was away.
    /// A view a server said something changed for while it wasn't on screen asks again as a window showing it is.
    pub(crate) fn shown(&self, label: &str, on_screen: bool) {
        let mut shown = self.on_screen.lock().expect("no view panics");
        if on_screen {
            shown.insert(label.to_owned());
        } else {
            shown.remove(label);
            if cfg!(mobile) && shown.is_empty() {
                self.missed.store(true, Ordering::Relaxed);
            }
        }
        // A phone's person is using the app while a window is on screen (`Client::away`); a computer's is told as its
        // windows take the keyboard (`computer::tell_in_use`).
        #[cfg(mobile)]
        self.client.away(shown.is_empty());
        drop(shown);
        let mut windows = self.windows.lock().expect("no view panics");
        if on_screen {
            windows.away.remove(label);
            let back: Vec<String> = windows.asks.get(label).into_iter().flatten().filter(|view| windows.missed.contains(*view)).cloned().collect();
            for view in &back {
                windows.missed.remove(view);
            }
            drop(windows);
            for view in back {
                spawn(async move {
                    let Ok(views) = views() else { return };
                    views.subscription(&view).refresh(&Changed::Anything).await;
                });
            }
        } else {
            windows.away.insert(label.to_owned());
        }
    }

    /// Keeps that the window `label` shows `view`, as it asks for it.
    pub(crate) fn asked(&self, label: &str, view: &str) {
        let mut windows = self.windows.lock().expect("no view panics");
        if !windows.asks.get(label).is_some_and(|views| views.contains(view)) {
            windows.asks.entry(label.to_owned()).or_default().insert(view.to_owned());
        }
    }

    /// Forgets the window `label`: it's closed, and drops subscriptions no remaining window uses.
    pub(crate) fn gone(&self, label: &str) {
        self.shown(label, false);
        let unused: Vec<String> = {
            let mut windows = self.windows.lock().expect("no view panics");
            windows.away.remove(label);
            let Some(removed) = windows.asks.remove(label) else { return };
            let unused: Vec<String> = removed
                .into_iter()
                .filter(|view| view != "client" && !windows.asks.values().any(|views| views.contains(view)))
                .collect();
            for view in &unused {
                windows.missed.remove(view);
            }
            unused
        };
        if !unused.is_empty() {
            let dropped: Vec<Arc<Subscription>> = {
                let mut shown = self.subscriptions.lock().expect("no view panics");
                unused.iter().filter_map(|view| shown.remove(view)).collect()
            };
            drop(dropped);
        }
    }

    /// Whether any window is on screen.
    pub(crate) fn on_screen(&self) -> bool {
        !self.on_screen.lock().expect("no view panics").is_empty()
    }

    /// Asks again, as a window is back on screen, if something changed while none was.
    pub(crate) async fn caught_up(&self) {
        if self.on_screen() && self.missed.swap(false, Ordering::Relaxed) {
            self.refresh(Changed::Anything).await
        }
    }

    /// Asks again for what every view on screen was answered that `changed` says may have changed. A view that isn't
    /// on screen asks again once it is (`shown`), and while no window is, every view does (`caught_up`).
    pub(crate) async fn refresh(&self, changed: Changed) {
        if !self.on_screen() {
            self.missed.store(true, Ordering::Relaxed);
            return;
        }
        let views: Vec<_> = self.subscriptions.lock().expect("no view panics").iter().map(|(view, shown)| (view.clone(), shown.clone())).collect();
        let mut asks = tokio::task::JoinSet::new();
        let mut held = Vec::new();
        for (view, shown) in views {
            {
                let mut windows = self.windows.lock().expect("no view panics");
                if !windows.on_screen(&view) {
                    held.push(view.clone());
                    windows.missed.insert(view);
                    continue;
                }
            }
            let changed = changed.clone();
            asks.spawn(async move { (view, shown.refresh(&changed).await) });
        }
        // Said in the app's log, beside what the servers said (`session`): the views that read what changed.
        let mut asked = Vec::new();
        while let Some(Ok((view, reads))) = asks.join_next().await {
            if reads > 0 {
                asked.push(view);
            }
        }
        eprintln!("{changed:?} asked again of {asked:?}; not on screen: {held:?}");
    }

    /// The files of every app a server lists for `subject`, a group or the network, or for this client's user, as MCP
    /// lists resources.
    pub(crate) async fn listed(&self, subject: Option<&str>) -> anyhow::Result<Value> {
        let listed = self.subscription("client").request("resources/list", listing(subject)).await?;
        let prefix = subject.unwrap_or_default();
        let mut titles = self.titles.lock().expect("no view panics");
        for resource in listed["resources"].as_array().into_iter().flatten() {
            let (Some(uri), Some(name)) = (resource["uri"].as_str(), resource["name"].as_str()) else { continue };
            if name.is_empty() || resource["mimeType"] != "text/html;profile=mcp-app" {
                continue;
            }
            if let Some((app, _, path)) = parts(uri) {
                titles.insert(format!("{prefix}|{app}/{path}"), name.to_owned());
            }
        }
        Ok(listed)
    }

    /// Asks a server for the apps' files again now, as Try Again does, and forgets the list the views were answered.
    /// A view answers what it had at once and asks again behind it, so an app that didn't open would open again from
    /// the list it failed on, and only the press after would see the fix.
    pub(crate) async fn relist(&self, subject: Option<&str>) -> anyhow::Result<()> {
        self.client.fresh("resources/list", &listing(subject), false).await?;
        self.subscriptions.lock().expect("no view panics").remove("client");
        Ok(())
    }

    /// Returns the last-known display title for `entrypoint`/`subject` from memory in O(1), with no disk or network I/O.
    pub(crate) fn title(&self, entrypoint: &str, subject: Option<&str>) -> Option<String> {
        self.titles.lock().expect("no view panics").get(&format!("{}|{entrypoint}", subject.unwrap_or_default())).cloned()
    }

    /// Reads an app's file from what this client keeps of it, or over HTTP once across concurrent callers (`Client::resource`).
    pub(crate) async fn read(&self, resource: &str, subject: Option<&str>) -> anyhow::Result<(String, Vec<u8>)> {
        let key = format!("{}|{resource}", subject.unwrap_or_default());
        let asker = {
            let mut reading = self.reading.lock().expect("no view panics");
            match reading.get(&key).filter(|rx| rx.has_changed().is_ok()) {
                Some(rx) => Err(rx.clone()),
                None => {
                    let (tx, rx) = tokio::sync::watch::channel(None);
                    reading.insert(key.clone(), rx);
                    Ok(tx)
                }
            }
        };
        match asker {
            Ok(tx) => {
                let fetched = self.client.resource(resource, subject).await;
                self.reading.lock().expect("no view panics").remove(&key);
                let _ = tx.send(Some(fetched.as_ref().map(Clone::clone).map_err(|error| format!("{error:#}"))));
                fetched
            }
            Err(mut rx) => {
                match rx.wait_for(Option::is_some).await.ok().and_then(|value| value.clone()) {
                    Some(Ok(file)) => Ok(file),
                    Some(Err(error)) => Err(anyhow::anyhow!("{error}")),
                    None => self.client.resource(resource, subject).await,
                }
            }
        }
    }

    /// Reads the files listed in `listed` of `app` and the shared `ui` library, or of every app where there's none,
    /// concurrently, so module imports and style tables hit what's kept or join a read in flight instead of
    /// serializing network calls. A file a client has kept is read from disk, and nothing is asked of the network.
    pub(crate) fn prefetch(&self, listed: &Value, app: Option<&str>, subject: Option<&str>) {
        let app_prefix = app.map(|app| format!("ui://{app}/"));
        let wanted = |uri: &str| app_prefix.as_ref().is_none_or(|prefix| uri.starts_with(prefix) || uri.starts_with("ui://ui/")) && uri.starts_with("ui://");
        let mut uris: Vec<String> = Vec::new();
        for resource in listed["resources"].as_array().into_iter().flatten() {
            let Some(uri) = resource["uri"].as_str().filter(|uri| wanted(uri)) else { continue };
            uris.push(uri.to_owned());
            if let Some(icon) = resource["icons"][0]["src"].as_str().filter(|src| src.starts_with("ui://")) {
                uris.push(icon.to_owned());
            }
        }
        if uris.is_empty() {
            return;
        }
        let subject = subject.map(str::to_owned);
        spawn(async move {
            let Ok(views) = views() else { return };
            let mut tasks = tokio::task::JoinSet::new();
            for uri in uris {
                while tasks.len() >= 16 {
                    let _ = tasks.join_next().await;
                }
                let subject = subject.clone();
                tasks.spawn(async move {
                    let _ = views.read(&uri, subject.as_deref()).await;
                });
            }
            while tasks.join_next().await.is_some() {}
        });
    }

    /// One file for an app's page: `oneapp://<app>.localhost/<app>/<path>` is `path` among the latest files of
    /// `app` this client knows of. An app opened for a group or the network says so after its name, last part
    /// first (`notes.family.groups.localhost`), and its files are the ones listed for them. One a server didn't
    /// list, as a page loads none of them (a sourcemap), is read by name from the same version.
    pub(crate) async fn file(&self, address: &str) -> anyhow::Result<(String, Vec<u8>)> {
        let address = Url::parse(address)?;
        // A large file a tool answered with, which the client keeps, at the address the answer gave an app for it.
        if let Some(path) = address.path().trim_start_matches('/').strip_prefix(".file/") {
            return self.client.file(path).ok_or_else(|| anyhow::anyhow!("this client keeps no such file"));
        }
        let (resource, subject) = self.resource(&address).await?;
        self.read(&resource, subject.as_deref()).await
    }

    /// The file an app's page names at `address` (`file`), as the server lists it, `ui://<app>/<code>/<path>`, which
    /// never changes, and whoever it's listed for, as what it loaded (`stale`).
    pub(crate) async fn resource(&self, address: &Url) -> anyhow::Result<(String, Option<String>)> {
        let file = address.path().trim_start_matches('/');
        let none = || anyhow::anyhow!("no app here has {file}");
        let (name, path) = file.split_once('/').ok_or_else(none)?;
        let app = address.host_str().and_then(|host| host.strip_suffix(".localhost")).unwrap_or_default();
        // Android's and Windows' web views name the app after the scheme, in a host's name.
        let app = app.strip_prefix("oneapp.").unwrap_or(app);
        let subject: Vec<&str> = app.split('.').skip(1).collect();
        let subject = (!subject.is_empty()).then(|| subject.into_iter().rev().collect::<Vec<_>>().join("/"));
        // `<app>@<version>` is that version's file, as the edge has it for a browser: an app's page loads all its files
        // from the version it began on, and an icon a page shows is by what's in it (`ui://icons/<sha256>/…`), which
        // never changes. Whatever version it is, it's one of what the app loaded, as it's told when it's gone (`stale`).
        if let Some((name, code)) = name.split_once('@') {
            let resource = format!("ui://{name}/{code}/{path}");
            self.loaded.lock().expect("no view panics").entry(app.to_owned()).or_default().insert(resource.clone());
            return Ok((resource, subject));
        }
        let listed = self.listed(subject.as_deref()).await?;
        let mut versions = resources(&listed).filter_map(parts).filter(|(of, ..)| *of == name);
        let (_, code, _) = versions.next().ok_or_else(none)?;
        let resource = format!("ui://{name}/{code}/{path}");
        if resources(&listed).any(|listed| listed == resource) {
            self.loaded.lock().expect("no view panics").entry(app.to_owned()).or_default().insert(resource.clone());
        }
        Ok((resource, subject))
    }

    /// The open apps loaded against a version of their app, or a build of the UI library, that `changed` says
    /// isn't the one there is now, each as its address names it: a server says the UI library's build (`library`),
    /// and the version each app of the owners whose apps moved runs at (`apps`, by owner). A version that's
    /// still one of them is current, as an app opened for another owner may be on its own, and so is one this client's
    /// list (`listed`) still names, as its new version's files aren't all kept yet: it loads again once they are, as
    /// the list that names them is taken (`subscription`), not before, onto the same version again. Another app's
    /// files an app shows, as the launcher shows every app's icon, aren't what it runs. They have loaded nothing once
    /// this has named them.
    pub(crate) fn stale(&self, changed: &Value, listed: &Value) -> Vec<String> {
        let listed: HashSet<&str> = resources(listed).collect();
        let gone = |name: &str, code: &str| {
            if name == "ui" {
                return changed["library"].as_str().is_some_and(|library| library != code);
            }
            let owners = changed["apps"].as_object().into_iter().flat_map(|owners| owners.values());
            let now: Vec<&str> = owners.filter_map(|apps| apps[name].as_str()).collect();
            !now.is_empty() && !now.contains(&code)
        };
        let mut loaded = self.loaded.lock().expect("no view panics");
        let stale: Vec<String> = loaded
            .iter()
            .filter(|(app, files)| runs(app, files).any(|(file, name, code)| gone(name, code) && !listed.contains(file)))
            .map(|(app, _)| app.clone())
            .collect();
        loaded.retain(|app, _| !stale.contains(app));
        stale
    }

    /// The open apps for `subject` that run a file a server no longer lists (`runs`): their app or the UI library has
    /// a new version. They have loaded nothing once this has named them.
    pub(crate) fn outdated(&self, subject: Option<&str>, listed: &Value) -> Vec<String> {
        let listed: HashSet<&str> = resources(listed).collect();
        let whose = subject.map(|subject| subject.split('/').rev().collect::<Vec<_>>().join("."));
        let mut loaded = self.loaded.lock().expect("no view panics");
        let outdated: Vec<String> = loaded
            .iter()
            .filter(|(app, _)| app.split_once('.').map(|(_, whose)| whose) == whose.as_deref())
            .filter(|(app, files)| runs(app, files).any(|(file, ..)| !listed.contains(file)))
            .map(|(app, _)| app.clone())
            .collect();
        loaded.retain(|app, _| !outdated.contains(app));
        outdated
    }
}

/// Which views each window shows, and which windows are put away (`Views::windows`).
#[derive(Default)]
pub(crate) struct Windows {
    /// The views each window has asked for, by its label.
    asks: HashMap<String, HashSet<String>>,
    /// The windows that are put away.
    away: HashSet<String>,
    /// The views a server said something changed for while they weren't on screen.
    missed: HashSet<String>,
}

impl Windows {
    /// Whether `view` may be on screen: some window that asked for it isn't put away, or no window it knows of did, as
    /// the web view's own page asks for every app it frames.
    fn on_screen(&self, view: &str) -> bool {
        let mut showing = self.asks.iter().filter(|(_, views)| views.contains(view)).map(|(label, _)| label).peekable();
        showing.peek().is_none() || showing.any(|label| !self.away.contains(label))
    }
}

/// What asks a server for the files of `subject`'s apps, or this client's user's.
pub(crate) fn listing(subject: Option<&str>) -> Value {
    subject.map_or(json!({}), |subject| json!({"_meta": {"subject": subject}}))
}

/// The address of each file in a list of them.
fn resources(listed: &Value) -> impl Iterator<Item = &str> {
    listed["resources"].as_array().into_iter().flatten().filter_map(|resource| resource["uri"].as_str())
}

/// What an open app, by its address's name, runs of the `files` it loaded: its own app's and the UI library's, each
/// as its address, app and version's code. Another app's file it shows, as the launcher shows every app's
/// icon, isn't what it runs.
fn runs<'a>(app: &'a str, files: &'a HashSet<String>) -> impl Iterator<Item = (&'a str, &'a str, &'a str)> {
    let own = app.split('.').next().unwrap_or(app);
    files.iter().filter_map(|file| Some((file.as_str(), parts(file)?))).filter(move |(_, (name, ..))| [own, "ui"].contains(name)).map(|(file, (name, code, _))| (file, name, code))
}

/// An app's file by its address, `ui://<app>/<code>/<path>`: its app, the version's code, and its path.
pub(crate) fn parts(resource: &str) -> Option<(&str, &str, &str)> {
    let mut parts = resource.strip_prefix("ui://")?.splitn(3, '/');
    Some((parts.next()?, parts.next()?, parts.next()?))
}
