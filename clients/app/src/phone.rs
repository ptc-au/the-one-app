//! The app on a phone (iOS and Android): boots straight into the native wgpu shell (`native`), with the Home Screen
//! (or Sign In, Update Required, or Unopened) as the root window under every app's window, and no Tauri or WebView.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

/// The folder an iPhone's app keeps its client in: its App Group, the `group` iOS gives it if it's signed with one,
/// which it shares with its notification extension, and otherwise its `own` folder. A client kept in its own folder
/// moves to the group the first time there is one, so its person stays signed in. Nothing moves once the group holds
/// a key. The key moves last, so a move that's cut short is done again whole at the next start.
pub fn home(own: &Path, group: Option<&Path>) -> Result<PathBuf> {
    let Some(home) = group else { return Ok(own.into()) };
    if home.join("key").exists() || !own.join("key").exists() {
        return Ok(home.into());
    }
    fs::create_dir_all(home)?;
    let mut names: Vec<_> = fs::read_dir(own)?.map(|entry| Ok(entry?.file_name())).collect::<Result<_>>()?;
    names.sort_by_key(|name| name == "key");
    for name in names {
        let to = home.join(&name);
        // What a move that was cut short left there goes first: it's moved again whole.
        match fs::metadata(&to) {
            Ok(there) if there.is_dir() => fs::remove_dir_all(&to)?,
            Ok(_) => fs::remove_file(&to)?,
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        fs::rename(own.join(&name), &to)
            .with_context(|| format!("couldn't move {} to {}", name.display(), home.display()))?;
    }
    Ok(home.into())
}

#[cfg(all(mobile, target_os = "android"))]
#[path = "phone/android.rs"]
mod android;
#[cfg(all(mobile, target_os = "ios"))]
#[path = "phone/ios.rs"]
mod ios;

#[cfg(mobile)]
mod shell {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::Instant;

    use renderer::platform::{Native, WindowId};
    use serde_json::{Value, json};
    use url::Url;

    use crate::native::Instead;
    use crate::{Theme, hosts, notifications};

    #[cfg(target_os = "android")]
    use super::android as platform;
    #[cfg(target_os = "ios")]
    use super::ios as platform;

    /// Placeholder dimensions matching `computer`'s constants for shared code in `native`.
    pub(crate) struct Size {
        pub width: f64,
        pub height: f64,
    }
    pub(crate) const SIZE: Size = Size { width: 0.0, height: 0.0 };
    pub(crate) const MENU_BAR_EXTRA: Size = Size { width: 0.0, height: 0.0 };
    pub(crate) const CORNER: f64 = 0.0;

    /// What the root window is showing: the Home Screen, Sign In, Update Required, or Unopened.
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Shows {
        Home,
        SignIn,
        Behind,
        Unopened,
    }

    static HOME: OnceLock<PathBuf> = OnceLock::new();
    static ROOT: Mutex<Option<(WindowId, Shows)>> = Mutex::new(None);
    static PREPARED: AtomicU64 = AtomicU64::new(0);
    static LAUNCHER: Mutex<Option<String>> = Mutex::new(None);
    static OPENED: Mutex<Option<String>> = Mutex::new(None);
    static IN_BACKGROUND: AtomicBool = AtomicBool::new(false);

    /// The Tokio runtime the mobile client, channels, and native pages run on.
    pub(crate) fn runtime() -> &'static tokio::runtime::Runtime {
        static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
        RUNTIME.get_or_init(|| tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("a runtime starts"))
    }

    /// Whether `page` is the Home Screen's launcher page.
    pub(crate) fn is_launcher(page: &str) -> bool {
        LAUNCHER.lock().expect("nothing panics holding it").as_deref() == Some(page)
    }

    /// Home: closes every open app window so the root Home Screen is back in front.
    pub(crate) fn summon() {
        let launcher = crate::native::launcher_window().map(|(_, entrypoint)| format!("|{entrypoint}"));
        hosts::close_all_but(launcher.as_deref());
        if let Some((id, _)) = *ROOT.lock().expect("nothing panics holding it")
            && let Ok(native) = Native::get()
        {
            native.run(move |windows| windows.hide(id, false));
        }
    }

    /// Opens an incoming `one:` / `one://` link or network Universal/App Link.
    pub(crate) fn again(link: Option<String>) {
        let Some(link) = link.and_then(|url| incoming_url(&url)) else { return };
        open_link(link);
    }

    /// Opens `link` (`<app>[/<page>][#<fragment>]` or `/<path>`) now if Home Screen is up, or queues it until Home opens.
    pub(crate) fn open_link(link: String) {
        if link.is_empty() {
            return;
        }
        if link == crate::demo::PATH {
            return crate::demo::enter();
        }
        let home_open = ROOT.lock().expect("nothing panics holding it").is_some_and(|(_, shows)| shows == Shows::Home);
        if home_open {
            crate::spawn(crate::native::go(link, None, None));
        } else {
            *OPENED.lock().expect("nothing panics holding it") = Some(link);
        }
    }

    /// Turns a `one:` / `one://` deep link or network Universal/App Link URL into the link `native::go` opens.
    pub(crate) fn incoming_url(url: &str) -> Option<String> {
        if let Some(link) = crate::link(url) {
            return (!link.is_empty()).then_some(link);
        }
        let parsed = Url::parse(url).ok()?;
        if parsed.scheme() != "https" && parsed.scheme() != "http" {
            return None;
        }
        let network = crate::opened_views()
            .and_then(|views| views.client.address())
            .or_else(::client::bundled_address);
        let expected = network.as_deref().and_then(|addr| Url::parse(addr).ok());
        if let Some(expected) = expected
            && parsed.host_str() != expected.host_str()
        {
            return None;
        }
        let mut path = parsed.path().to_owned();
        if let Some(query) = parsed.query() {
            path.push('?');
            path.push_str(query);
        }
        if let Some(fragment) = parsed.fragment() {
            path.push('#');
            path.push_str(fragment);
        }
        (path != "/").then_some(path)
    }

    pub(crate) fn hide(_: bool) {}
    pub(crate) fn resize(_: Option<f64>, _: Option<f64>) {}

    pub(crate) fn unnative(why: String) {
        eprintln!("native windows didn't start: {why}");
    }

    /// Shows Update Required in the root window when servers say this build is behind them.
    pub(crate) fn behind() {
        let already = ROOT.lock().expect("nothing panics holding it").is_some_and(|(_, shows)| shows == Shows::Behind);
        if !already {
            crate::spawn(prepare());
        }
    }

    /// Returns to Home Screen once servers accept this build again after `behind`.
    pub(crate) fn talks() {
        let was_behind = ROOT.lock().expect("nothing panics holding it").is_some_and(|(_, shows)| shows == Shows::Behind);
        if was_behind {
            crate::spawn(prepare());
        }
    }

    /// Reloads the root window (session change, Home Screen update, or recovery).
    pub(crate) fn reload_native() {
        crate::spawn(prepare());
    }

    /// Records a replacement root window opened by `native::replace_launcher`.
    pub(crate) fn native(id: Option<WindowId>) {
        show_root(id, Shows::Unopened, PREPARED.load(Ordering::Relaxed));
    }

    /// Installs `new_id` as the root window and closes the previous root window AFTER `new_id` is open so
    /// iOS's `UIWindowScene` always has at least one window and never destroys its scene.
    fn show_root(new_id: Option<WindowId>, shows: Shows, prepared: u64) {
        let Ok(native) = Native::get() else { return };
        native.run(move |windows| {
            if prepared != PREPARED.load(Ordering::Relaxed) {
                if let Some(id) = new_id {
                    crate::native::close_window(windows, id);
                }
                return;
            }
            let old = {
                let mut root = ROOT.lock().expect("nothing panics holding it");
                let prev = root.take();
                *root = new_id.map(|id| (id, shows));
                prev
            };
            if let Some(id) = new_id {
                windows.hide(id, false);
            }
            if let Some((old_id, _)) = old
                && Some(old_id) != new_id
            {
                crate::native::close_window(windows, old_id);
            }
        });
    }

    /// Opens the root window for the current session state (SignIn, Behind, Home Screen, or Unopened),
    /// then opens any queued deep link / notification tap once Home Screen is up.
    pub(crate) async fn prepare() {
        static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let prepared = PREPARED.fetch_add(1, Ordering::Relaxed) + 1;
        let _one = ONE.lock().await;
        if prepared != PREPARED.load(Ordering::Relaxed) {
            return;
        }
        let instead = |instead| crate::native::launcher_instead(instead);
        let unopened = |why| Instead::Unopened(crate::native::Unopened::launcher(why));
        crate::settled().await;
        let started = match crate::start().await {
            Ok(started) => started,
            Err(why) => {
                let id = instead(unopened(format!("the One App didn't start: {why}"))).await;
                return show_root(id, Shows::Unopened, prepared);
            }
        };
        if let Some(link) = started["open"].as_str() {
            *OPENED.lock().expect("nothing panics holding it") = Some(link.to_owned());
        }
        if started["state"]["session"]["state"] == "signIn" {
            let id = instead(Instead::SignIn).await;
            return show_root(id, Shows::SignIn, prepared);
        }
        if started["state"]["connection"] == "behind" {
            let id = instead(Instead::Behind).await;
            return show_root(id, Shows::Behind, prepared);
        }
        let listed = match crate::apps(None).await {
            Ok(listed) => listed,
            Err(why) => {
                let id = instead(unopened(format!("its apps weren't listed: {why}"))).await;
                return show_root(id, Shows::Unopened, prepared);
            }
        };
        let Some((page, _)) = crate::native::pages(&listed).find(|(_, meta)| meta["category"] == "launcher") else {
            let id = instead(unopened("no app on your network is a Home Screen".to_owned())).await;
            return show_root(id, Shows::Unopened, prepared);
        };
        *LAUNCHER.lock().expect("nothing panics holding it") = Some(page.clone());
        let id = crate::native::launcher(&page).await;
        let shows = if id.is_some() { Shows::Home } else { Shows::Unopened };
        show_root(id, shows, prepared);
        if id.is_some()
            && let Some(link) = OPENED.lock().expect("nothing panics holding it").take()
        {
            crate::spawn(crate::native::go(link, None, None));
        }
    }

    /// Handles the mobile app moving to the background (`now = true`) or back to the foreground (`now = false`).
    pub(crate) fn background(now: bool) {
        if IN_BACKGROUND.swap(now, Ordering::Relaxed) == now {
            return;
        }
        crate::spawn(async move {
            let Ok(views) = crate::views() else { return };
            views.shown("main", !now);
            if !now {
                views.client.reconnect();
                crate::updater::looked();
                notifications::look_again();
                views.caught_up().await;
            }
            crate::updater::ready().await;
        });
    }

    /// Opens the device's Settings page (`"app"`).
    pub(crate) fn open_settings(which: &str) -> Result<(), String> {
        platform::open_settings(which)
    }

    fn load_theme(home: &Path) -> Option<Theme> {
        match fs::read_to_string(home.join("theme")).ok()?.trim() {
            "light" => Some(Theme::Light),
            "dark" => Some(Theme::Dark),
            _ => None,
        }
    }

    fn save_theme(home: &Path, theme: Option<Theme>) {
        let path = home.join("theme");
        match theme {
            Some(Theme::Light) => { let _ = fs::write(path, "light"); }
            Some(Theme::Dark) => { let _ = fs::write(path, "dark"); }
            None => { let _ = fs::remove_file(path); }
        }
    }

    fn rail_tipped(home: &Path) -> bool {
        home.join("rail-tipped").exists()
    }

    fn mark_rail_tipped(home: &Path) {
        let _ = fs::write(home.join("rail-tipped"), b"1");
    }

    /// Starts the mobile shell once the platform host is attached (`ios::start_app` / `android::MainActivity_start`).
    pub(super) fn boot(home: PathBuf, initial_link: Option<String>, started: Instant) {
        ::client::set_build(env!("ONE_BUILD"));
        let _ = HOME.set(home.clone());
        // A link to the demo opens the app in it, before its client asks its network anything.
        if initial_link.as_deref() == Some(crate::demo::PATH) {
            crate::demo::enter();
        } else if let Some(link) = initial_link.filter(|link| !link.is_empty()) {
            *OPENED.lock().expect("nothing panics holding it") = Some(link);
        }
        let saved_theme = load_theme(&home);
        let show_tip = !rail_tipped(&home);
        crate::begin(Phone, started);
        *crate::app().chosen.lock().expect("nothing panics holding it") = Some(saved_theme);
        crate::app().shell.theme(saved_theme);
        crate::native::tip(show_tip);
        crate::native::preload_tokens();
        crate::spawn(crate::opens());
        crate::spawn(prepare());
    }

    struct Phone;

    impl crate::Shell for Phone {
        fn home(&self) -> anyhow::Result<PathBuf> {
            HOME.get().cloned().ok_or_else(|| anyhow::anyhow!("the phone home folder isn't set"))
        }

        fn emit(&self, event: &str, payload: Value) {
            if event == "open" {
                open_link(payload.as_str().unwrap_or_default().to_owned());
                return;
            }
            if event == "tipped" {
                if let Ok(home) = self.home() {
                    mark_rail_tipped(&home);
                }
                crate::native::tip(false);
                return;
            }
            if hosts::EVENTS.contains(&event) {
                hosts::tell_all(json!({"event": event, "payload": payload}));
            }
        }

        fn reload(&self) {
            hosts::close_all();
            reload_native();
        }

        fn open_url(&self, url: &str) -> Result<(), String> {
            platform::open_url(url)
        }

        fn open_file(&self, path: &Path) -> Result<(), String> {
            platform::open_file(path)
        }

        fn restart(&self) {}

        fn opened_at(&self) -> Option<String> {
            OPENED.lock().expect("nothing panics holding it").take()
        }

        fn listen(&self, client: Arc<::client::Client>) {
            notifications::on_tap(|app| crate::app().shell.emit("open", json!(app)));
            #[cfg(target_os = "ios")]
            if let Some(app) = super::ios::take_pending_tap() {
                crate::app().shell.emit("open", json!(app));
            }
            crate::spawn(notifications::listen(client));
        }

        fn theme(&self, theme: Option<Theme>) {
            if let Ok(home) = self.home() {
                save_theme(&home, theme);
            }
            platform::theme(theme);
        }
    }
}

#[cfg(mobile)]
pub(crate) use shell::*;
