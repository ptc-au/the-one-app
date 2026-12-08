//! The app as it runs: its window (`Shell`), where the device is with its network, and its views.

use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use ::client::{Client, State};
use serde_json::Value;

use crate::Views;

/// What's the window's own, which differs by device: `phone` on iOS/Android, and `computer` on macOS/Windows/Linux.
/// What's here tells it and asks it only this.
pub(crate) trait Shell: Send + Sync + 'static {
    /// The folder the client is kept in.
    fn home(&self) -> anyhow::Result<std::path::PathBuf>;
    /// Tells the window's pages `event`, as Tauri's events: on a computer the launcher's, and each app's own window's
    /// those it hears too (`hosts`).
    fn emit(&self, event: &str, payload: Value);
    /// Opens the window again at its own page (`home`), and on a computer closes each app's own window.
    fn reload(&self);
    /// Opens `url` in the device's own browser.
    fn open_url(&self, url: &str) -> Result<(), String>;
    /// Opens the file at `path` in the app the device has for its kind of file.
    fn open_file(&self, path: &std::path::Path) -> Result<(), String>;
    /// Starts the app again, on the build it was just updated to.
    #[cfg_attr(mobile, allow(dead_code))]
    fn restart(&self);
    /// The `one:` link the window opens once its page asks where it is (`start`): what the app was started with.
    fn opened_at(&self) -> Option<String>;
    /// Has the device hear its person's notifications (`listen`).
    fn listen(&self, client: Arc<Client>);
    /// Light or dark, or as the device is, for what's the window's own and not its page (`theme`).
    fn theme(&self, theme: Option<Theme>);
}

/// Light or dark, as Colour Mode has it.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Theme {
    Light,
    Dark,
}

/// The app as it runs: its window (`Shell`), where the device is with its network (`start`), the Colour Mode chosen
/// on it (`chosen`), when it started, and its views once its client has opened.
pub(crate) struct App {
    pub(crate) shell: Box<dyn Shell>,
    /// Where this device is with its network, as the window follows it (`follows`), with how many moves it has
    /// made: nothing until the client has opened, and a client that couldn't open at all is still opening.
    pub(crate) start: tokio::sync::watch::Sender<Option<(u64, State)>>,
    /// The Colour Mode chosen on this device, as the last page to choose it said, for each page that opens after
    /// (`start`), and told to every page that's open.
    pub(crate) chosen: Mutex<Option<Option<Theme>>>,
    pub(crate) started: Instant,
    pub(crate) views: OnceLock<Views>,
}

static APP: OnceLock<App> = OnceLock::new();

/// The app, once it has started (`begin`).
pub(crate) fn app() -> &'static App {
    APP.get().expect("the app has started")
}

/// Starts the app in `shell`, as it began at `started`.
pub(crate) fn begin(shell: impl Shell, started: Instant) {
    let app = App { shell: Box::new(shell), start: tokio::sync::watch::Sender::new(None), chosen: Mutex::default(), started, views: OnceLock::new() };
    if APP.set(app).is_err() {
        panic!("the app starts once");
    }
    crate::suspended::watch();
    // A turn of the windows' loop that takes over a second is told as it goes on, with what it was doing, so a frozen
    // app says so without anyone telling us it froze.
    renderer::render::watchdog::when_stalled(|stall| {
        let error = format!("the app didn't answer for {} ms: {}", stall.ms, stall.doing);
        eprintln!("{error}");
        if let Some(views) = opened_views() {
            views.client.report(serde_json::json!({"name": "one.client.native.stall", "value": stall.ms, "error": error, "attributes": {"one.stall.doing": stall.doing}}));
        }
    });
}

/// The app's views, if it has started and its client has opened.
pub(crate) fn opened_views() -> Option<&'static Views> {
    APP.get()?.views.get()
}

/// The app's views, once its client has opened.
pub(crate) fn views() -> Result<&'static Views, String> {
    app().views.get().ok_or_else(|| "the app hasn't opened".to_owned())
}

/// Runs `future` on the app's Tokio runtime (`phone::runtime` on mobile, `computer::runtime` on desktop).
pub(crate) fn spawn(future: impl std::future::Future<Output = ()> + Send + 'static) {
    #[cfg(mobile)]
    crate::phone::runtime().spawn(future);
    #[cfg(not(mobile))]
    crate::computer::runtime().spawn(future);
}
