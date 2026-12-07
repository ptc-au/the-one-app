//! An app's window drawn natively, where its entrypoint's page needs a runtime version this
//! program has (`runtimeVersion`, core/ui/src/drawing-primitives/renderer.ts's `RUNTIME_VERSION`, `renderer::RUNTIME_VERSION`):
//! this process, the One App's, draws it on its native thread (`renderer::platform`) beside every other app's window, so another open
//! app costs a few MB, and its JS runs in a QuickJS sandbox of its own, on a thread of its own. One that needs a later
//! runtime version says so in its window.
//!
//! It asks what a page would, over the same channel a web view's window does (`hosts`), here an in-memory one: its
//! files, and what the page asks of its client, which an MCP App asks its host (JSON-RPC). What a web view's window
//! page answers itself (`respond` in page/bridge.js) is answered here: `ui/initialize`, `ping` and `one/client`'s
//! Colour Mode; the rest is the client's, as from the app (`request`).
//!
//! The app's client offers the network the inspector's protocol (`renderer::inspect`) for this device's native windows,
//! as the Inspector app's tools (`Inspector`), so an agent anywhere in the network reads and drives a native window as
//! it would one of its own.
//!
//! On a phone the same window is a view over the page, on its UI thread, and any other app is a frame in the page
//! (`hosts::open_window`); what a computer's launcher does for it, a phone does as its own (`computer`, below).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::Instant;

use data_encoding::BASE64;
use serde_json::{Value, json};
use renderer::geometry::{Bounds, Pixels, Size};
use renderer::js::{Clock, Files, Thread};
use renderer::platform::{Event, Native, WindowId, WindowOptions};
use renderer::{Appearance, Screen};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};
use url::Url;

#[cfg(not(mobile))]
use crate::computer;

mod channel;
mod inspector;
mod launcher;
mod opening;
mod own_pages;
mod snapshots;
mod start;
mod unopened;

use channel::*;
pub(crate) use inspector::*;
pub(crate) use launcher::*;
pub(crate) use opening::*;
pub(crate) use own_pages::*;
pub(crate) use snapshots::*;
use start::*;
pub(crate) use unopened::*;

/// Something asked of the app's window that it hasn't answered: a file the sandbox waits for, what the app's JS
/// asked, by its JSON-RPC id, or `start`.
enum Asked {
    File(mpsc::Sender<Result<Vec<u8>, String>>),
    /// A picture its page draws by its address, as it names it.
    Picture(String),
    Message(Value),
    /// A sound its page plays (`play`), by its JSON-RPC id, once its file has come.
    Sound(Value),
    Start(tokio::sync::oneshot::Sender<Value>),
}

/// Opens `entrypoint`'s window here if its page is of a version this program speaks, at `link`, for
/// `subject`. → whether it did; if not, it opens in a web view, as it needs a newer host. One that should have and
/// didn't is an error, which Telemetry hears too, for whoever opened it to show.
pub(crate) async fn open(entrypoint: &str, subject: Option<&str>, link: &str, icon: Option<Bounds<f32>>) -> Result<bool, String> {
    open_at(Instant::now(), entrypoint, subject, link, icon).await
}

/// Same as `open`, measuring open timing from `started` (the tap timestamp).
pub(crate) async fn open_at(started: Instant, entrypoint: &str, subject: Option<&str>, link: &str, icon: Option<Bounds<f32>>) -> Result<bool, String> {
    window(started, entrypoint, subject, link, Kind::App(icon)).await.map_err(|error| {
        let why = format!("{error:#}");
        reported(entrypoint, started, &why);
        why
    })
}

/// Preloads the built-in design tokens in the background on startup so the first app open does not wait on them.
#[cfg(mobile)]
pub(crate) fn preload_tokens() {
    crate::spawn(async {
        let _ = tokens().await;
    });
}

/// Opens `entrypoint`'s page, an app's menu bar extra's, in a panel put away until its icon is clicked, for its person,
/// to run for as long as the app does (`computer::menu_bar`). → its window, once it's open; none where it didn't open,
/// which Telemetry hears.
#[cfg(not(mobile))]
pub(crate) async fn menu_bar_extra(entrypoint: &str) -> Option<WindowId> {
    let started = Instant::now();
    let (opened_to, opened) = tokio::sync::oneshot::channel();
    let why = match window(started, entrypoint, None, entrypoint, Kind::MenuBarExtra(Some(opened_to))).await {
        Ok(true) => return opened.await.ok().flatten(),
        Ok(false) => "this One App doesn't draw its page: it needs a newer One App".to_owned(),
        Err(error) => format!("{error:#}"),
    };
    reported(entrypoint, started, &why);
    None
}

/// Shows the rail's tip over a phone's app windows from now on, or not (`Windows::set_tip`), as the page says as it
/// opens one.
#[cfg(mobile)]
pub(crate) fn tip(shown: bool) {
    if let Ok(native) = Native::get() {
        native.run(move |windows| windows.set_tip(shown));
    }
}

/// Closes the window `shown`, once it's open: on the windows' thread, after the job that opens it.
fn close(shown: &Arc<OnceLock<WindowId>>) {
    let shown = shown.clone();
    if let Ok(native) = Native::get() {
        native.run(move |windows| {
            if let Some(id) = shown.get().copied() {
                close_window(windows, id);
            }
        });
    }
}

/// Where an app's file is for its page: `oneapp://<app>[.<subject, last part first>].localhost/<path>`, as a web
/// view's window page loads it (`Views::file`).
fn origin(entrypoint: &str, subject: Option<&str>) -> String {
    let app = entrypoint.split('/').next().unwrap_or_default();
    let subject: Vec<&str> = subject.map(|subject| subject.split('/').rev().collect()).unwrap_or_default();
    let host = std::iter::once(app).chain(subject).collect::<Vec<_>>().join(".");
    format!("oneapp://{host}.localhost/")
}

/// The `src` of a page's `<script type="module">`.
fn module_script(html: &str) -> Option<String> {
    html.split("<script").skip(1).find_map(|tag| {
        let tag = &tag[..tag.find('>')?];
        if !tag.contains("type=\"module\"") {
            return None;
        }
        let src = &tag[tag.find("src=\"")? + 5..];
        Some(src[..src.find('"')?].to_owned())
    })
}

/// What a native page is drawn with: the module it loads, whether its app is trusted, and the tables its styles
/// come from: the UI library's tokens and styles and its app's styles (`Tokens` and `Styles` in core/ui/src/drawing-primitives/renderer.ts).
struct Page {
    /// Its page's address, which what it names by a relative address is from, and the module it loads.
    page: Url,
    module: Url,
    trusted: bool,
    /// The UI library's tables, and its app's styles where it has them.
    tables: Vec<Table>,
    /// Its name and icon, as a `data:` address, as its app lists them, for the window's title.
    name: Option<String>,
    icon: Option<String>,
}

/// `entrypoint`'s page as the apps `listed` list it, if they do.
fn listed_page<'a>(listed: &'a Value, entrypoint: &str) -> Option<&'a Value> {
    let (app, path) = entrypoint.split_once('/').unwrap_or((entrypoint, ""));
    listed["resources"].as_array().into_iter().flatten().find(|resource| {
        let uri = resource["uri"].as_str().unwrap_or_default();
        uri.strip_prefix(&format!("ui://{app}/")).and_then(|rest| rest.split_once('/')).is_some_and(|(_, page)| page == path)
    })
}

/// Whether `entrypoint`'s page needs a runtime version this program has, its tables too, and if it does, what
/// it's drawn with.
async fn probe(entrypoint: &str, subject: Option<&str>) -> anyhow::Result<Option<Page>> {
    match listing(entrypoint, subject).await? {
        Some(resource) => read(entrypoint, subject, &resource).await,
        None => Ok(None),
    }
}

/// `entrypoint`'s page as its app lists it for `subject`, where it needs a runtime version this program has.
async fn listing(entrypoint: &str, subject: Option<&str>) -> anyhow::Result<Option<Value>> {
    let listed = crate::apps(subject.map(str::to_owned)).await.map_err(|error| anyhow::anyhow!(error))?;
    Opening::step(&format!("{}|{entrypoint}", subject.unwrap_or_default()), "listed");
    let Some(resource) = listed_page(&listed, entrypoint) else { return Ok(None) };
    // A page that names no runtime version (a component's or a sign-in page's, which no entrypoint names) is tried, as
    // every page is drawn natively: one this program can't draw says so as it starts.
    let needed = resource["_meta"]["runtimeVersion"].as_u64();
    if !needed.is_none_or(|needed| needed <= u64::from(renderer::RUNTIME_VERSION)) {
        return Ok(None);
    }
    let app = entrypoint.split('/').next().unwrap_or_default();
    if let Ok(views) = crate::views() {
        views.prefetch(&listed, app, subject);
    }
    Ok(Some(resource.clone()))
}

/// Reads an app's icon, HTML page, and style tables in parallel.
async fn read(entrypoint: &str, subject: Option<&str>, resource: &Value) -> anyhow::Result<Option<Page>> {
    let view = format!("{}|{entrypoint}", subject.unwrap_or_default());
    let trusted = resource["_meta"]["trusted"] == true;
    let (app, code, path) = crate::views::parts(resource["uri"].as_str().unwrap_or_default()).ok_or_else(|| anyhow::anyhow!("its page is listed with no version"))?;
    let page = Url::parse(&origin(entrypoint, subject))?.join(&format!("{app}@{code}/{path}"))?;
    let table_urls = [page.join("/ui/client/tokens.json")?, page.join("/ui/client/styles.json")?, page.join("styles.json")?];
    let icon_src = resource["icons"][0]["src"].as_str().map(str::to_owned);
    let icon_fut = async move {
        match icon_src.as_deref() {
            Some(src) if src.starts_with("data:") => Some(src.to_owned()),
            Some(src) => crate::hosts::file_raw(src).await.ok().map(|(kind, bytes)| format!("data:{kind};base64,{}", BASE64.encode(&bytes))),
            None => None,
        }
    };
    let html_fut = async {
        let (_, html) = crate::hosts::file_raw(page.as_str()).await.map_err(|error| anyhow::anyhow!(error))?;
        Opening::step(&view, "page read");
        anyhow::Ok(html)
    };
    let tables_fut = async {
        let loaded = tables(&table_urls).await?;
        Opening::step(&view, "tables read");
        anyhow::Ok(loaded)
    };
    let (icon, html, tables) = tokio::join!(icon_fut, html_fut, tables_fut);
    let html = html?;
    let Some(tables) = tables? else { return Ok(None) };
    let module = module_script(&String::from_utf8_lossy(&html)).ok_or_else(|| anyhow::anyhow!("its page loads no module"))?;
    Ok(Some(Page { module: page.join(&module)?, page, trusted, tables, name: listed_name(resource), icon }))
}

/// A page's name, as its app lists it (`resource`).
fn listed_name(resource: &Value) -> Option<String> {
    resource["name"].as_str().filter(|name| !name.is_empty()).map(str::to_owned)
}

/// A table a page is drawn with (`Page::tables`): the file it is, by the version it's of, which never changes
/// (`hosts::resource`), and what's in it, where it isn't loaded already (`LOADED`).
struct Table {
    file: String,
    text: Option<String>,
}

/// The tables loaded, each by its file (`Table`), so a page opened on what's loaded already reads and parses none
/// again, where every open did both: a Surface's opens took about 60 ms (p50) to read them alone. The token table
/// loaded now, which another replaces (`renderer::tokens::load_table`), and each style table loaded, which stay
/// (`renderer::load_styles`), with its page's own tokens' number where it's a page's (`renderer::tokens::load_page`).
/// A new build of the UI library or an app is new files, which are loaded as its pages open.
static LOADED: Mutex<(Option<String>, Vec<(String, u32)>)> = Mutex::new((None, Vec::new()));

/// What each window last said of being on screen, with its frames' pages' channels: a page in a frame is on screen as
/// its window is, so it's told what its window says, as a widget in a computer's launcher is put away with it.
static FRAMED: Mutex<Vec<Framed>> = Mutex::new(Vec::new());

struct Framed {
    window: std::sync::Weak<OnceLock<WindowId>>,
    on_screen: Option<bool>,
    frames: Vec<UnboundedSender<Value>>,
}

/// What `window` is kept as in `FRAMED`, the windows gone forgotten.
fn framed_of<'a>(all: &'a mut Vec<Framed>, window: &Arc<OnceLock<WindowId>>) -> &'a mut Framed {
    all.retain(|framed| framed.window.strong_count() > 0);
    let at = match all.iter().position(|framed| std::ptr::eq(framed.window.as_ptr(), Arc::as_ptr(window))) {
        Some(at) => at,
        None => {
            all.push(Framed { window: Arc::downgrade(window), on_screen: None, frames: Vec::new() });
            all.len() - 1
        }
    };
    &mut all[at]
}

/// Says over `to`, the channel of `window`'s page, whether it's on screen, and over each of its frames' pages'.
fn visible(window: &Arc<OnceLock<WindowId>>, to: &UnboundedSender<Value>, on_screen: bool) {
    let said = json!({"id": "visible", "command": "visible", "args": {"onScreen": on_screen}});
    let _ = to.send(said.clone());
    let mut all = FRAMED.lock().expect("nothing panics holding it");
    let framed = framed_of(&mut all, window);
    framed.on_screen = Some(on_screen);
    framed.frames.retain(|frame| frame.send(said.clone()).is_ok());
}

/// Keeps `to`, the channel of a page in a frame of `window`, told what its window says of being on screen, starting
/// from what it last said.
fn framed_in(window: &Arc<OnceLock<WindowId>>, to: &UnboundedSender<Value>) {
    let mut all = FRAMED.lock().expect("nothing panics holding it");
    let framed = framed_of(&mut all, window);
    if let Some(on_screen) = framed.on_screen {
        let _ = to.send(json!({"id": "visible", "command": "visible", "args": {"onScreen": on_screen}}));
    }
    framed.frames.push(to.clone());
}

/// Whether table `at` of a page's, `file`, is loaded: its token table, if it's the one loaded now; another, if it's
/// been loaded.
fn loaded(at: usize, file: &str) -> bool {
    let loaded = LOADED.lock().expect("nothing panics holding it");
    if at == 0 { loaded.0.as_deref() == Some(file) } else { loaded.1.iter().any(|(known, _)| known == file) }
}

/// Reads all uncached style/token tables in parallel, returning `Ok(None)` if any needs a newer runtime version.
async fn tables(addresses: &[Url]) -> anyhow::Result<Option<Vec<Table>>> {
    let mut tasks = tokio::task::JoinSet::new();
    for (at, table) in addresses.iter().enumerate() {
        let address = table.as_str().to_owned();
        tasks.spawn(async move {
            let file = crate::hosts::resource(&address).await.map_err(|error| anyhow::anyhow!("{address} didn't load: {error}"))?;
            if loaded(at, &file) {
                return anyhow::Ok((at, Some(Table { file, text: None })));
            }
            let (_, bytes) = crate::hosts::file_raw(&address).await.map_err(|error| anyhow::anyhow!("{address} didn't load: {error}"))?;
            let text = String::from_utf8(bytes)?;
            let v = serde_json::from_str::<Value>(&text).map(|table| table["v"].as_u64().unwrap_or(0)).unwrap_or(0);
            if v > u64::from(renderer::RUNTIME_VERSION) {
                return Ok((at, None));
            }
            Ok((at, Some(Table { file, text: Some(text) })))
        });
    }
    let mut results: Vec<(usize, Table)> = Vec::with_capacity(addresses.len());
    while let Some(joined) = tasks.join_next().await {
        let (at, table) = joined??;
        let Some(table) = table else { return Ok(None) };
        results.push((at, table));
    }
    results.sort_by_key(|(at, _)| *at);
    Ok(Some(results.into_iter().map(|(_, table)| table).collect()))
}

/// What a native window is: an app's own, or the launcher, a panel the system summons, which tells whoever opens it
/// its window once it's open, or that it didn't.
enum Kind {
    /// An app's, opened from where its icon is on the screen, if it was.
    App(Option<Bounds<f32>>),
    /// The launcher, which tells whoever opens it its window, and with `Instead`, a page of the client's own in place
    /// of the Home Screen's.
    Launcher(Option<tokio::sync::oneshot::Sender<Option<WindowId>>>, Option<Instead>),
    /// The client's own, over an app's, where a recovery key is shown or typed (`recovery`).
    Sheet(Sheet),
    /// The client's own, in place of an app's that didn't open (`unopened`).
    Unopened(Unopened),
    /// An app's menu bar extra's page, in a panel under its icon (`computer::menu_bar`), which tells whoever opens it
    /// its window.
    MenuBarExtra(Option<tokio::sync::oneshot::Sender<Option<WindowId>>>),
}

/// Opens a native window of `kind` for `entrypoint`'s page at `link`, for `subject`, asked to at `started`.
/// For app windows (`Kind::App`), the native window is created immediately before listing or fetching any files so the
/// open transition and snapshot/placeholder show on the very next frame while listing, code, and data load in parallel.
async fn window(started: Instant, entrypoint: &str, subject: Option<&str>, link: &str, mut kind: Kind) -> anyhow::Result<bool> {
    let view = format!("{}|{entrypoint}", subject.unwrap_or_default());
    Opening::begin(&view, started);
    let deferred_listing = matches!(kind, Kind::App(_));
    let (own, listed) = if deferred_listing {
        (None, None)
    } else {
        let Some((own, listed)) = shows(&kind, entrypoint, subject).await? else {
            OPENING.lock().expect("nothing panics holding it").remove(&view);
            return Ok(false);
        };
        (own, listed)
    };
    let fallback_name = entrypoint.split('/').next().unwrap_or_default().to_owned();
    let name = own
        .as_ref()
        .and_then(|page| page.name.clone())
        .or_else(|| listed.as_ref().and_then(listed_name))
        .or_else(|| crate::views().ok().and_then(|views| views.title(entrypoint, subject)))
        .unwrap_or_else(|| fallback_name.clone());
    let launcher = matches!(kind, Kind::Launcher(..));
    let menu_bar = matches!(kind, Kind::MenuBarExtra(_));
    // A menu bar extra's panel starts with the app, put away, and is drawn while the app isn't in the background: its
    // person opens it by summoning it (`Event::Shown`), which is timed, not this, which took minutes where the app
    // started behind another (Notifications' read 455 s, 4 Dec).
    if menu_bar {
        OPENING.lock().expect("nothing panics holding it").remove(&view);
    }
    // The launcher's window takes the place of the one it had, which may still be closing (its page updated, Update
    // Required, or a problem in its place): that one's forgotten now, so this one isn't taken for a second window of it
    // and told to quit, as the old one's channel ends only once the windows' thread has closed it. A phone's Home Screen
    // was left with no window and its page none the wiser, black until the app started again (21 Nov).
    if launcher {
        crate::hosts::forget(entrypoint, subject);
    }

    tokens().await?;
    Opening::step(&view, "tokens");
    // Its window, made at once, and its channel, which its page starts on once it's read (`started`).
    let window: Arc<OnceLock<WindowId>> = Arc::default();
    let asked: Arc<Mutex<HashMap<String, Asked>>> = Arc::default();
    let native = Native::get()?;
    let to = channel(entrypoint, subject, link, launcher, menu_bar, asked.clone(), native, Place::Window(window.clone()))?;
    Opening::step(&view, "channel");
    let options = options(&kind, entrypoint, subject, &name);
    Opening::step(&view, "options");
    let title_row = options.title_row;
    let on_event = events(&kind, &to, entrypoint, subject, link, &window, started);
    // An app shim runs for as long as its app's window is open (`app_shim::KeepAlive`).
    #[cfg(target_os = "macos")]
    let on_event = {
        let alive = matches!(kind, Kind::App(_) | Kind::Unopened(_)).then(crate::app_shim::KeepAlive::new);
        let mut on_event = on_event;
        move |event| {
            let _alive = &alive;
            on_event(event)
        }
    };
    let told = match &mut kind {
        Kind::Launcher(told, _) | Kind::MenuBarExtra(told) => told.take(),
        Kind::App(_) | Kind::Sheet(_) | Kind::Unopened(_) => None,
    };
    // Its window holds `open`, and lets go of it as it closes, which ends its opening (`closed`).
    let (open, closed) = tokio::sync::oneshot::channel::<std::convert::Infallible>();
    let on_event = {
        let mut on_event = on_event;
        move |event| {
            let _open = &open;
            on_event(event)
        }
    };
    let opened = open_window(&view, options, on_event, &window, told)?;

    // List, prefetch, read page/tables, and start JS in parallel while the window is already open and animating.
    let reading = async {
        let page = match own {
            Some(page) => Ok(Some(page)),
            None => {
                let resource = match listed {
                    Some(resource) => Some(resource),
                    None => listing(entrypoint, subject).await?,
                };
                match resource {
                    Some(resource) => read(entrypoint, subject, &resource).await,
                    None => Ok(None),
                }
            }
        };
        let Some(Page { page, module, trusted, tables, name: page_name, icon }) = page? else { return Ok(None) };
        let begun = start_page(&view, entrypoint, subject, &module, page, &tables, &to, &asked).await?;
        anyhow::Ok(Some((begun, trusted, page_name, icon)))
    };
    let read = tokio::select! {
        read = reading => read,
        _ = closed => {
            OPENING.lock().expect("nothing panics holding it").remove(&view);
            return Ok(true);
        }
    };
    let Some(((begun, tokens_page, chosen), trusted, page_name, icon)) = read.inspect_err(|_| close(&window))? else {
        close(&window);
        OPENING.lock().expect("nothing panics holding it").remove(&view);
        return Ok(false);
    };
    let name = page_name.unwrap_or(name);

    // Its window shows its page.
    let fragment = link.split_once('#').map(|(_, fragment)| fragment.to_owned());
    let sheet = match &kind {
        Kind::Sheet(sheet) => Some(sheet.clone()),
        _ => None,
    };
    let unopened = match &kind {
        Kind::Unopened(unopened) | Kind::Launcher(_, Some(Instead::Unopened(unopened))) => Some(unopened.clone()),
        _ => None,
    };
    let signing_in = matches!(kind, Kind::Launcher(_, Some(Instead::SignIn)));
    let behind = matches!(kind, Kind::Launcher(_, Some(Instead::Behind)));
    // A page of the client's own in the launcher's place floats nothing of its own: the whole panel is its card.
    let instead = matches!(kind, Kind::Launcher(_, Some(_)));
    let state = State { chosen: chosen.clone(), trusted, entrypoint: entrypoint.to_owned(), subject: subject.map(str::to_owned), view: view.clone(), page: 0, next: 0, launcher, menu_bar, framed: false, place: fragment.clone().unwrap_or_default(), fragment, sheet, unopened, signing_in, behind, window: window.clone() };
    // Its title bar, which its page keeps clear, as its host context's `safeAreaInsets` tells it. A panel has none.
    let top = if launcher || menu_bar { 0.0 } else { BAR.0 as f32 };
    let insets = renderer::geometry::Edges { top, right: 0.0, bottom: 0.0, left: 0.0 };
    let (framing, number) = (window.clone(), begun.number);
    let screen = move || {
        begun.screen(state, insets).map(|mut screen| {
            Opening::step(&view, "screen made");
            screen.theme = theme(chosen.as_deref());
            // A phone's is under a finger from the start, so it's drawn with its tokens' touch values from its
            // first frame (pointer: coarse), as the page is told (`deviceCapabilities`).
            screen.touch = Native::phone();
            screen.page = tokens_page;
            screen.make_frame = trusted.then(|| frames(framing, number));
            // An app's icon in the middle of its window while its page loads, as a phone's launch screen shows it.
            screen.splash = if launcher || menu_bar { None } else { icon.clone() };
            screen.menu_bar = menu_bar;
            if (launcher || menu_bar) && !Native::phone() {
                // Its glass is the system's, under its page, where there's one; Linux has none, so it's a
                // popover's colour (DESIGN.md, Launcher). A menu bar extra's page is the whole panel, as a page in
                // the launcher's place is.
                screen.panel = Some(renderer::Panel { corner: computer::CORNER as f32, fill: cfg!(target_os = "linux"), whole: instead || menu_bar });
            } else if title_row {
                // Its app's icon and name in its title row (DESIGN.md, App windows).
                screen.title = Some(renderer::Title { icon, name, start: BAR.1 as f32 });
            }
            screen
        })
    };
    let attached = attach(&window, screen)?;

    match opened.await {
        Ok(Ok(())) => {}
        Ok(Err(why)) => anyhow::bail!("its window didn't open: {why}"),
        Err(_) => anyhow::bail!("its device's native windows didn't start: {}", renderer::platform::unstarted().unwrap_or_else(|| "it didn't say why".into())),
    }
    match attached.await {
        Ok(Err(why)) => anyhow::bail!("its page didn't start: {why}"),
        // Closed before its page was there, as its person may.
        Ok(Ok(())) | Err(_) => Ok(true),
    }
}

/// What a window of `kind` shows: a page of the client's own, or its app's, as its app lists it for `subject`, where
/// it's drawn here. None where it isn't.
async fn shows(kind: &Kind, entrypoint: &str, subject: Option<&str>) -> anyhow::Result<Option<(Option<Page>, Option<Value>)>> {
    Ok(match kind {
        Kind::Sheet(_) => Some((Some(client_page(RECOVERY, "Recovery Key").await?), None)),
        Kind::Unopened(unopened) | Kind::Launcher(_, Some(Instead::Unopened(unopened))) => Some((Some(client_page(UNOPENED, &unopened.name).await?), None)),
        Kind::Launcher(_, Some(Instead::SignIn)) => Some((Some(client_page(SIGN_IN, ::client::app_name()).await?), None)),
        Kind::Launcher(_, Some(Instead::Behind)) => Some((Some(client_page(UPDATE, ::client::app_name()).await?), None)),
        Kind::App(_) | Kind::Launcher(_, None) | Kind::MenuBarExtra(_) => listing(entrypoint, subject).await?.map(|resource| (None, Some(resource))),
    })
}

/// A window of `kind`'s, for `entrypoint`'s page for `subject`, called `name`.
fn options(kind: &Kind, entrypoint: &str, subject: Option<&str>, name: &str) -> WindowOptions {
    let launcher = matches!(kind, Kind::Launcher(..));
    // A computer's launcher is a panel; a phone's is its Home Screen, under every app's window.
    let phone = Native::phone();
    let sheet = match kind {
        Kind::Sheet(sheet) => Some(sheet),
        _ => None,
    };
    let menu_bar = matches!(kind, Kind::MenuBarExtra(_));
    let (size, panel) = match (launcher && !phone, sheet) {
        _ if menu_bar => ((computer::MENU_BAR_EXTRA.width as f32, computer::MENU_BAR_EXTRA.height as f32), Some(computer::CORNER)),
        (true, _) => ((computer::SIZE.width as f32, computer::SIZE.height as f32), Some(computer::CORNER)),
        (false, Some(_)) => ((440.0, 360.0), None),
        (false, None) => ((1024.0, 720.0), None),
    };
    WindowOptions {
        title: if launcher { ::client::app_name().to_owned() } else { crate::shortcuts::titled(name) },
        // An app's window is grouped under its app's own icon (the taskbar's, a Linux dock's), as its shortcut names it.
        #[cfg(not(mobile))]
        app_id: match kind {
            Kind::App(_) | Kind::Unopened(_) => crate::shortcuts::app_id(entrypoint, subject),
            Kind::Launcher(..) | Kind::Sheet(_) | Kind::MenuBarExtra(_) => ::client::identifier().to_owned(),
        },
        #[cfg(mobile)]
        app_id: ::client::identifier().to_owned(),
        size: Size { width: Pixels(size.0), height: Pixels(size.1) },
        tag: json!({"entrypoint": entrypoint, "subject": subject}),
        panel: panel.map(|corner| corner as f32),
        // The launcher's kept where it's dragged to, on each screen, for every network's app on this computer.
        #[cfg(not(mobile))]
        places: (launcher && !phone).then(crate::computer::places),
        #[cfg(mobile)]
        places: None,
        // An app's window opens where it was left, as each computer's apps do.
        frame: frame_file(launcher || menu_bar, sheet.is_some(), entrypoint, subject),
        root: launcher && phone,
        icon: match kind {
            Kind::App(from) => *from,
            Kind::Launcher(..) | Kind::Sheet(_) | Kind::Unopened(_) | Kind::MenuBarExtra(_) => None,
        },
        // The recovery key window is a sheet of the app's that asked, as the system attaches one.
        owner: sheet.and_then(|sheet| sheet.owner),
        // An app's window, and the Home Screen, shows its last frame as it opens again.
        snapshot: matches!(kind, Kind::App(_) | Kind::Launcher(..)).then(|| snapshot_file(entrypoint, subject)).flatten(),
        // Its title row is its page's: its app's icon and name (DESIGN.md, App windows).
        title_row: !phone && !launcher && !menu_bar && sheet.is_none(),
    }
}

/// What a window of `kind` does as things happen to it (`Event`), over its page's channel `to`.
fn events(kind: &Kind, to: &UnboundedSender<Value>, entrypoint: &str, subject: Option<&str>, link: &str, window: &Arc<OnceLock<WindowId>>, started: Instant) -> impl FnMut(Event) + 'static {
    let launcher = matches!(kind, Kind::Launcher(..));
    // A launcher whose page fails as it starts has its problem box in its place, in a panel of its own.
    #[cfg(not(mobile))]
    let launcher_page = matches!(kind, Kind::Launcher(_, None));
    // An app's own window, which says why in a window of the client's own if its page doesn't start (`unopened`).
    let app_window = matches!(kind, Kind::App(_));
    let unopened = matches!(kind, Kind::Unopened(_));
    // A menu bar extra's panel, which closes where its page doesn't start or stops, and opens again from its icon.
    let menu_bar = matches!(kind, Kind::MenuBarExtra(_));
    let sheet = match kind {
        Kind::Sheet(sheet) => Some(sheet.clone()),
        _ => None,
    };
    let app = entrypoint.split('/').next().unwrap_or_default().to_owned();
    let (to, entrypoint, subject, link, shown) = (to.clone(), entrypoint.to_owned(), subject.map(str::to_owned), link.to_owned(), window.clone());
    let opening_view = format!("{}|{entrypoint}", subject.as_deref().unwrap_or_default());
    let mut opened = false;
    // Whether it's put away (a panel, or a phone's root window hidden), and whether its page is frozen: its views are on
    // screen while it's neither (`visible`).
    // A computer's launcher opens put away, a panel summoned as it's wanted.
    let (mut put_away, mut frozen) = (launcher && !Native::phone(), false);
    move |event: Event| match event {
            // How long it took to open, from being asked to, as a page tells the app's window it has drawn: once, as
            // a page loaded again in it (`reloaded`) says its own (`Opening`).
            Event::Drawn => {
                let ms = started.elapsed().as_millis() as u64;
                Opening::drawn(&opening_view, &app);
                crate::deployed(&app);
                if !menu_bar && !std::mem::replace(&mut opened, true) {
                    let _ = to.send(json!({"id": "opened", "command": "opened", "args": {"view": app, "ms": ms}}));
                    // The launcher an app opened from goes once the app's window is on the screen, so there's no
                    // moment with neither. Put away as the window began opening, a Mac's app window waited 70 to
                    // 120 ms off the CPU as it opened (4 Dec).
                    if app_window || unopened {
                        computer::hide(false);
                    }
                }
                // A computer's launcher is drawn put away, and is on screen once it's summoned (`Shown`), which comes
                // after this on the same frame. Put away, it says so, or its views counted as on screen until it was
                // first summoned and put away, as after every reload of the Home Screen (PTC's Mac, 26 Nov). A menu
                // bar extra's panel is never put away: its page keeps its item, so its views keep asking again.
                visible(&shown, &to, !launcher || Native::phone());
                // The device hears its person's notifications once their home is on screen, as the web
                // launcher's page has it (`listen`).
                if launcher {
                    let _ = to.send(json!({"id": "listen", "command": "listen", "args": {}}));
                }
                crate::memory::changed();
            }
            // How long the launcher took to show as it was summoned, to its first frame.
            Event::Shown(took) => {
                let ms = took.as_secs_f64() * 1000.0;
                let load = Load::now();
                eprintln!("{app} showed {ms:.1} ms after it was summoned, {load}");
                crate::report(json!({"name": "one.client.native.summon.duration", "value": ms, "attributes": {"one.view": app, "one.system.busy": load.busy()}}));
                // A menu bar extra's panel is opened by its person as it's summoned, from a click on its icon.
                if menu_bar {
                    let _ = to.send(json!({"id": "opened", "command": "opened", "args": {"view": app, "ms": ms.round() as u64}}));
                }
                put_away = false;
                visible(&shown, &to, !frozen);
                // A panel summoned holds the keyboard until it is put away.
                #[cfg(not(mobile))]
                crate::updater::focus(&opening_view, true);
                crate::memory::changed();
            }
            Event::Live => Opening::live(&opening_view),
            // The GPU hung on its frame, which the system may never say: Telemetry hears what the frame was, and the
            // window's drawn again on a new device.
            Event::Hung(frame) => {
                eprintln!("the GPU hung drawing {app}: {frame}");
                crate::report(json!({"name": "one.client.native.gpu.hang", "error": "a frame wasn't done 2 s after it was given the GPU", "attributes": {"one.view": app, "one.gpu.frame": frame.to_string()}}));
            }
            // The GPU's device was lost, as a driver's reset does it, and the windows are drawn again on a new one.
            Event::Lost(why) => {
                eprintln!("{why}");
                crate::report(json!({"name": "one.client.native.gpu.lost", "error": why, "attributes": {"one.view": app}}));
            }
            Event::Frames(frames) => frames_reported(&app, &frames),
            // Its person knows how to go home now: the page says so to Home Screen, for every device.
            Event::Tipped => crate::app().shell.emit("tipped", json!(null)),
            // A menu bar extra's panel put away is still what its item says (a count, a knock), which its page reads
            // as things change: on PTC's Mac the count in Virtual Office's icon stayed what it was for minutes.
            Event::PutAway if menu_bar => {}
            Event::PutAway | Event::Hidden(true) => {
                put_away = true;
                visible(&shown, &to, false);
                #[cfg(not(mobile))]
                crate::updater::focus(&opening_view, false);
                crate::memory::changed();
            }
            Event::Hidden(false) => {
                put_away = false;
                visible(&shown, &to, !frozen);
                crate::memory::changed();
            }
            // The app is in the background or back: what it holds there is measured, as iOS ends the app by it.
            Event::Background(now) => {
                crate::memory::background(now);
                crate::memory::changed();
            }
            // A frozen page's views ask nothing as servers say what changed, and ask again as it's resumed, as a window
            // put away's do.
            Event::Frozen(now) => {
                frozen = now;
                visible(&shown, &to, !frozen && !put_away);
            }
            // Its person is using something else, so a new build waiting for what they typed to be sent looks
            // again (`updater::ready`), as a web view's window does as its frames say they're done typing.
            Event::Unfocused => {
                #[cfg(not(mobile))]
                crate::updater::focus(&opening_view, false);
                crate::spawn(crate::updater::ready())
            }
            // A call or a live video its person is in, whichever app they're typing in: it's in use (`computer::tell_in_use`).
            Event::Calling(calling) => {
                #[cfg(not(mobile))]
                crate::updater::calling(&opening_view, calling);
            }
            Event::Focused => {
                #[cfg(not(mobile))]
                crate::updater::focus(&opening_view, true);
                if app_window {
                    crate::hosts::fronted(&entrypoint, subject.as_deref())
                }
            }
            Event::Quit => {
                #[cfg(not(mobile))]
                computer::quit();
            }
            // Closed before it was done, the recovery key wasn't seen or used. The launcher's closed as nothing of the
            // app's asked opens again.
            Event::Closed => {
                #[cfg(not(mobile))]
                crate::updater::focus(&opening_view, false);
                #[cfg(not(mobile))]
                crate::updater::calling(&opening_view, false);
                crate::memory::changed();
                if let Some(id) = shown.get().copied().filter(|_| launcher) {
                    launcher_closed(id);
                }
                #[cfg(not(mobile))]
                if let Some(id) = shown.get().copied().filter(|_| menu_bar) {
                    computer::menu_bar_closed(id);
                }
                if let Some(told) = sheet.as_ref().and_then(|sheet| sheet.done.lock().expect("nothing panics holding it").take()) {
                    let _ = told.send(false);
                }
            }
            // A page that crashed after it started is gone, and Telemetry hears why, as an error: an app's window
            // closes and its app is forgotten, so it opens afresh, and the client's own page says it stopped, with
            // Reload, as a browser's crashed tab does. So does the launcher's, in its place: a computer's panel, and a
            // phone's page. A page of the client's own in the launcher's place opens again.
            // One still blank a while after it opened tells Telemetry, as nothing else would.
            Event::Blank(why) => opening::blank(&opening_view, &app, &why),
            Event::Crashed(why) => {
                eprintln!("{entrypoint} crashed: {why}");
                crate::report(json!({"name": "one.client.native.crash", "error": why, "attributes": {"one.view": app}}));
                #[cfg(not(mobile))]
                if launcher_page {
                    return replace_launcher(entrypoint.clone(), why, true, shown.get().copied());
                }
                #[cfg(not(mobile))]
                if launcher {
                    return computer::reload_native();
                }
                #[cfg(mobile)]
                if launcher {
                    return computer::unopened(why, true);
                }
                close(&shown);
                if menu_bar {
                    return;
                }
                crate::hosts::forget(&entrypoint, subject.as_deref());
                self::unopened(entrypoint.clone(), subject.clone(), link.clone(), why, true);
            }
            // A window whose page didn't start says so, and Telemetry hears why: an app's in the client's own
            // window with its problem box in its place (`unopened`), and a phone's launcher is then its page's.
            Event::Failed(why) => {
                reported(&entrypoint, started, &why);
                #[cfg(mobile)]
                if launcher {
                    computer::unopened(why.clone(), false);
                }
                #[cfg(not(mobile))]
                if launcher_page {
                    replace_launcher(entrypoint.clone(), why, false, shown.get().copied());
                    return;
                }
                if app_window {
                    close(&shown);
                    crate::hosts::forget(&entrypoint, subject.as_deref());
                    self::unopened(entrypoint.clone(), subject.clone(), link.clone(), why, false);
                }
                if menu_bar {
                    close(&shown);
                }
            }
    }
}

/// Makes window `window` with `options` on the windows' thread, telling `on_event` what happens to it, and `told` its
/// id, a launcher's. → whether it opened, as the windows' thread says: a job that's dropped, as a phone's is where its
/// windows couldn't start, says why there.
fn open_window(view: &str, options: WindowOptions, on_event: impl FnMut(Event) + 'static + Send, window: &Arc<OnceLock<WindowId>>, told: Option<tokio::sync::oneshot::Sender<Option<WindowId>>>) -> anyhow::Result<tokio::sync::oneshot::Receiver<Result<(), String>>> {
    let (opened_to, opened) = tokio::sync::oneshot::channel();
    let (view, window) = (view.to_owned(), window.clone());
    Native::get()?.run(move |windows| {
        Opening::step(&view, "on the windows' thread");
        let made = windows.opening(options, on_event);
        if made.is_ok() {
            Opening::step(&view, "window made");
        }
        let _ = opened_to.send(made.map(|id| { let _ = window.set(id); }).map_err(|error| format!("{error:#}")));
        if let Some(told) = told {
            let _ = told.send(window.get().copied());
        }
    });
    Ok(opened)
}

/// Starts `page`, its `module` and `tables`, over its window's channel `to`: its tables loaded, its JS on a thread of
/// its own, and the device's chosen Colour Mode (read directly in-process, or via `start` for a macOS app shim).
#[allow(clippy::too_many_arguments)]
async fn start_page(view: &str, entrypoint: &str, subject: Option<&str>, module: &Url, page: Url, tables: &[Table], to: &UnboundedSender<Value>, asked: &Arc<Mutex<HashMap<String, Asked>>>) -> anyhow::Result<(Started, u32, Option<String>)> {
    let tokens_page = load(tables)?;
    Opening::step(view, "tables loaded");
    let begun = self::started(entrypoint, subject, to.clone(), asked.clone(), module, page, next_page());
    Opening::step(view, "JS thread started");
    #[cfg(target_os = "macos")]
    let via_channel = crate::app_shim::upstream().is_some();
    #[cfg(not(target_os = "macos"))]
    let via_channel = false;
    let chosen = if via_channel {
        let (start_to, start) = tokio::sync::oneshot::channel();
        asked.lock().expect("nothing panics holding it").insert("start".into(), Asked::Start(start_to));
        let _ = to.send(json!({"id": "start", "command": "start", "args": {"entrypoint": entrypoint}}));
        start.await?["theme"].as_str().map(str::to_owned)
    } else {
        crate::app().chosen.lock().expect("nothing panics holding it").flatten().map(|theme| match theme {
            crate::Theme::Light => "light".to_owned(),
            crate::Theme::Dark => "dark".to_owned(),
        })
    };
    Opening::step(view, "started");
    Ok((begun, tokens_page, chosen))
}

/// Window `window` shows its page, `screen`'s, once the windows' thread has opened it: or closes, where its screen
/// couldn't be made. → why, if it couldn't.
fn attach(window: &Arc<OnceLock<WindowId>>, screen: impl FnOnce() -> anyhow::Result<Screen> + Send + 'static) -> anyhow::Result<tokio::sync::oneshot::Receiver<Result<(), String>>> {
    let (attached_to, attached) = tokio::sync::oneshot::channel();
    let window = window.clone();
    Native::get()?.run(move |windows| {
        let Some(id) = window.get().copied() else { return };
        let failed = match screen() {
            Ok(screen) => {
                windows.attach(id, screen);
                None
            }
            Err(error) => {
                close_window(windows, id);
                Some(format!("{error:#}"))
            }
        };
        let _ = attached_to.send(failed.map_or(Ok(()), Err));
    });
    Ok(attached)
}

/// Loads the UI library's token table built into this program where no page's is loaded yet, so a window opened before
/// its page's tables are read is drawn in its app's colours from its first frame: on a phone's first start none was,
/// and its window drew black, in light mode too, for 5 s and more, until its page drew (21 Nov). A page's own replaces
/// it as it loads (`load`).
async fn tokens() -> anyhow::Result<()> {
    if LOADED.lock().expect("nothing panics holding it").0.is_some() {
        return Ok(());
    }
    let built_in = tables(&[Url::parse(CLIENT)?.join("/ui/client/tokens.json")?]).await?.ok_or_else(|| anyhow::anyhow!("the UI library needs a newer runtime than this program's"))?;
    load(&built_in).map(|_| ())
}

/// Loads the design tokens and styles, which come with the UI library, as its pages' do, and a page's app's styles,
/// those not loaded already (`LOADED`). → the number of its page's own tokens, where its styles have them, which are
/// its screen's alone (`tokens::load_page`).
fn load(tables: &[Table]) -> anyhow::Result<u32> {
    let mut loaded = LOADED.lock().expect("nothing panics holding it");
    let mut page = 0;
    for (at, Table { file, text }) in tables.iter().enumerate() {
        match (at, text) {
            (0, Some(tokens)) => {
                renderer::tokens::load_table(tokens)?;
                loaded.0 = Some(file.clone());
            }
            (_, Some(styles)) => {
                renderer::load_styles(styles)?;
                let own = if at == 2 { renderer::tokens::load_page(styles)? } else { 0 };
                loaded.1.push((file.clone(), own));
            }
            (_, None) => {}
        }
        if at == 2 {
            page = loaded.1.iter().find(|(known, _)| known == file).map_or(0, |(_, own)| *own);
        }
    }
    Ok(page)
}

/// What makes the pages the frames of a window's page, page `parent` (`next_page`), show, each another app's page in
/// a sandbox of its own (`frame`): only a trusted app's page shows one, as on the DOM (`one/frame` in page/bridge.js).
fn frames(window: Arc<OnceLock<WindowId>>, parent: u64) -> renderer::MakeFrame {
    Box::new(move |node, src, subject| {
        let (frames, src, subject) = (window.clone(), src.to_owned(), subject.map(str::to_owned));
        crate::spawn(async move {
            if let Err(error) = frame(frames.clone(), parent, node, &src, subject.as_deref()).await {
                eprintln!("{src} isn't drawn in its frame: {error:#}");
                // The page it's in can't be drawn here without it: it opens in a web view instead.
                if let Ok(native) = Native::get() {
                    native.run(move |windows| {
                        if let Some(id) = frames.get() {
                            windows.with_page(*id, parent, |screen| screen.mismatched = Some(format!("its frame's page, {src}, isn't drawn natively: {error:#}")));
                        }
                    })
                }
            }
        });
    })
}

/// An app's window loads its page again in place, on its app's new version, as a browser's tab reloads (`stale`): the
/// new page starts over the window's channel, `to`, beside the one it shows, which keeps running until the new one
/// takes its place in the same window (`Windows::reload`). What either asks is answered to it alone, by its number
/// (`Windows::with_page`). → whether its window was open.
async fn reloaded(window: Arc<OnceLock<WindowId>>, entrypoint: String, subject: Option<String>, link: String, menu_bar: bool, to: UnboundedSender<Value>, asked: Arc<Mutex<HashMap<String, Asked>>>) -> anyhow::Result<bool> {
    let view = format!("{}|{entrypoint}", subject.as_deref().unwrap_or_default());
    Opening::begin(&view, Instant::now());
    let Some(Page { page, module, trusted, tables, .. }) = probe(&entrypoint, subject.as_deref()).await? else {
        OPENING.lock().expect("nothing panics holding it").remove(&view);
        anyhow::bail!("its new version is no page this host draws")
    };
    let tokens_page = load(&tables)?;
    let begun = started(&entrypoint, subject.as_deref(), to.clone(), asked.clone(), &module, page, next_page());
    let number = begun.number;
    let (start_to, start) = tokio::sync::oneshot::channel();
    asked.lock().expect("nothing panics holding it").insert("start".into(), Asked::Start(start_to));
    let _ = to.send(json!({"id": "start", "command": "start", "args": {"entrypoint": entrypoint}}));
    let start = start.await?;
    Opening::step(&view, "started");
    let chosen = start["theme"].as_str().map(str::to_owned);
    let fragment = link.split_once('#').map(|(_, fragment)| fragment.to_owned());
    let state = State { chosen: chosen.clone(), trusted, entrypoint: entrypoint.clone(), subject: subject.clone(), view, page: 0, next: 0, launcher: false, menu_bar, framed: false, place: fragment.clone().unwrap_or_default(), fragment, sheet: None, unopened: None, signing_in: false, behind: false, window: window.clone() };
    let (reloaded_to, reloaded) = tokio::sync::oneshot::channel::<anyhow::Result<bool>>();
    Native::get()?.run(move |windows| {
        let Some(id) = window.get().copied() else { return drop(reloaded_to.send(Ok(false))) };
        let screen = begun.screen(state, Default::default()).map(|mut screen| {
            screen.theme = theme(chosen.as_deref());
            screen.page = tokens_page;
            screen.make_frame = trusted.then(|| frames(window.clone(), number));
            screen
        });
        let _ = reloaded_to.send(screen.map(|screen| windows.reload(id, screen)));
    });
    reloaded.await?
}

/// Starts the page that frame `node` of `window`'s page, page `parent`, shows, `src` (`<app>/<page>[#<fragment>]`), for
/// `subject`, and hands it to that page's screen: its own app's, in a sandbox of its own, calling with that app's permissions, as its
/// own window's page would, and drawn in the frame's box.
async fn frame(window: Arc<OnceLock<WindowId>>, parent: u64, node: renderer::tree::Id, src: &str, subject: Option<&str>) -> anyhow::Result<()> {
    let entrypoint = src.split_once('#').map_or(src, |(page, _)| page);
    let Some(Page { page, module, trusted, tables, .. }) = probe(entrypoint, subject).await? else {
        anyhow::bail!("it's no page of an app's this host draws")
    };
    let tokens_page = load(&tables)?;
    let number = next_page();
    let started = start(entrypoint, subject, src, false, Place::Frame(window.clone(), number), &module, page, number)?;
    let view = format!("{}|{entrypoint}", subject.unwrap_or_default());
    let fragment = src.split_once('#').map(|(_, fragment)| fragment.to_owned());
    let state = State { chosen: None, trusted, entrypoint: entrypoint.to_owned(), subject: subject.map(str::to_owned), view, page: 0, next: 0, launcher: false, menu_bar: false, framed: true, place: fragment.clone().unwrap_or_default(), fragment, sheet: None, unopened: None, signing_in: false, behind: false, window: window.clone() };
    let src = src.to_owned();
    Native::get()?.run(move |windows| {
        let Some(id) = window.get() else { return };
        windows.with_page(*id, parent, |parent| match started.screen(state, Default::default()) {
            Ok(mut screen) => {
                screen.page = tokens_page;
                parent.framed(node, &src, screen)
            }
            Err(error) => parent.mismatched = Some(format!("its frame's page, {src}, didn't start: {error:#}")),
        });
    });
    Ok(())
}

/// The row at a window's top that its title is in, with its page's top bar after it (a unified toolbar), 52
/// points, as macOS's System Settings and Raycast have it, and where the title starts in it where there are no
/// window buttons to measure: a Mac's window measures its traffic lights and starts it a gap after them
/// (`renderer::Screen::lights`); elsewhere it's under the window's own frame.
#[cfg(not(mobile))]
const BAR: (f64, f64) = (52.0, 12.0);
/// A phone's window has none: the activity keeps the page clear of the system's bars (`MainActivity`).
#[cfg(mobile)]
const BAR: (f64, f64) = (0.0, 0.0);

/// What a native window asks of a computer's launcher (`crate::computer`), as a phone has it: its Home Screen is under
/// every app's window, so Home closes them; a `one:` link opens in its page; and it has no launcher panel to size or
/// put away. Its launcher is its root window, where it's drawn natively (`launcher`), or else its page's.
#[cfg(mobile)]
pub(crate) mod computer {
    pub struct Size {
        pub width: f64,
        pub height: f64,
    }
    pub const SIZE: Size = Size { width: 0.0, height: 0.0 };
    pub const MENU_BAR_EXTRA: Size = Size { width: 0.0, height: 0.0 };
    pub const CORNER: f64 = 0.0;

    /// Opens the launcher's page `entrypoint` as the root window, under every app's (`super::launcher_window`). → why
    /// not, if it didn't: its page says so, with Try Again.
    pub async fn open(entrypoint: String) -> Result<(), String> {
        match super::opening(&entrypoint).await? {
            Some(_) => Ok(()),
            None => Err("its window closed as it opened".to_owned()),
        }
    }

    /// Hides the launcher's root window while the page shows an app over it, which it draws itself, or shows it.
    pub fn shown(shown: bool) {
        let Some((id, _)) = super::launcher_window() else { return };
        if let Ok(native) = renderer::platform::Native::get() {
            native.run(move |windows| windows.hide(id, !shown));
        }
    }

    /// Home: every app's window closes, and the launcher's stays.
    pub fn summon() {
        let launcher = super::launcher_window().map(|(_, entrypoint)| format!("|{entrypoint}"));
        crate::hosts::close_all_but(launcher.as_deref());
    }

    pub fn again(link: Option<String>) {
        if let Some(opens) = link.and_then(|link| crate::link(&link)) {
            crate::app().shell.emit("open", serde_json::json!(opens));
        }
    }

    pub fn hide(_: bool) {}
    pub fn resize(_: Option<f64>, _: Option<f64>) {}

    /// Behind its servers, its window closes, and the page says Update Required.
    pub fn behind() {
        close();
        crate::app().shell.emit("launcher", serde_json::json!({"native": false, "behind": true}));
    }

    /// The launcher's page didn't open after all, as `why` says, or `crashed` once it had: its window closes, and the
    /// page says so in its place, with Try Again, or Reload where it crashed.
    pub fn unopened(why: String, crashed: bool) {
        close();
        eprintln!("the launcher's window is gone, and its page says why: {why}");
        crate::app().shell.emit("launcher", serde_json::json!({"native": false, "why": why, "crashed": crashed}));
    }

    /// Its page was updated, or its window closed: it opens again, or its page says why it didn't (`unopened`).
    pub fn reload_native() {
        let Some(entrypoint) = close() else { return };
        crate::spawn(async move {
            super::launcher(&entrypoint).await;
        });
    }

    /// Closes the launcher's window. → its page.
    fn close() -> Option<String> {
        let (id, entrypoint) = super::launcher_window()?;
        if let Ok(native) = renderer::platform::Native::get() {
            native.run(move |windows| super::close_window(windows, id));
        }
        Some(entrypoint)
    }
}

/// Opens what a `one:` link from the launcher says, `<app>[/<page>][#<fragment>]`, for `subject`, in its own window,
/// and puts the launcher away, as the web launcher's page does (`go` in client.js): an app by its name opens its first
/// page, as its app lists it last; the launcher's own app brings it forward.
#[cfg(not(mobile))]
pub(crate) async fn go(link: String, subject: Option<String>) {
    let began = Instant::now();
    let (entrypoint, fragment) = link.split_once('#').map_or((link.as_str(), None), |(page, fragment)| (page, Some(fragment)));
    let page = match entrypoint.contains('/') {
        true => Some(entrypoint.to_owned()),
        false => first(entrypoint, subject.as_deref()).await,
    };
    let Some(page) = page else { return eprintln!("there's no {entrypoint} to open") };
    if computer::is_launcher(&page) {
        return computer::summon();
    }
    let link = fragment.map_or_else(|| page.clone(), |fragment| format!("{page}#{fragment}"));
    eprintln!("{page}'s window began opening {} ms after the launcher asked", began.elapsed().as_millis());
    match crate::hosts::open_window(page, subject, link) {
        Ok(drawn) => {
            if !drawn {
                computer::hide(false)
            }
        }
        Err(error) => eprintln!("{error}"),
    }
}

/// Opens an app directly in Rust on mobile when tapped from the native launcher, bypassing the hidden WebView.
/// Falls back to emitting `"go"` to `client.js` only if the page needs an iframe or a newer runtime version.
#[cfg(mobile)]
pub(crate) async fn go_mobile(started: Instant, link: String, subject: Option<String>, icon: Option<Bounds<f32>>, raw_from: Value) {
    let (entrypoint, fragment) = link.split_once('#').map_or((link.as_str(), None), |(page, fragment)| (page, Some(fragment)));
    let page = match entrypoint.contains('/') {
        true => Some(entrypoint.to_owned()),
        false => first(entrypoint, subject.as_deref()).await,
    };
    let Some(page) = page else {
        let go = json!({"link": link, "subject": subject, "behind": false, "from": raw_from});
        crate::app().shell.emit("go", go);
        return;
    };
    if launcher_window().is_some_and(|(_, launcher)| launcher == page) {
        if let Some(fragment) = fragment {
            let _ = crate::hosts::open_window(page.clone(), subject, format!("{page}#{fragment}"), None).await;
        }
        return;
    }
    let full_link = fragment.map_or_else(|| page.clone(), |fragment| format!("{page}#{fragment}"));
    match crate::hosts::open_window_at(started, page.clone(), subject.clone(), full_link.clone(), icon).await {
        Ok(true) => {}
        Ok(false) => {
            let go = json!({"link": link, "subject": subject, "behind": false, "from": raw_from});
            crate::app().shell.emit("go", go);
        }
        Err(why) => {
            self::unopened(page, subject, full_link, why, false);
        }
    }
}

/// Pre-warms the app's resource listing and prefetches any uncached code/assets on pointer-down (`behind: true`).
#[cfg(mobile)]
pub(crate) async fn warm(link: String, subject: Option<String>) {
    let entrypoint = link.split_once('#').map_or(link.as_str(), |(page, _)| page);
    let Ok(listed) = crate::apps(subject.clone()).await else { return };
    let app = entrypoint.split('/').next().unwrap_or_default();
    if let Ok(views) = crate::views() {
        views.prefetch(&listed, app, subject.as_deref());
    }
}

/// The page `app` opens first, for `subject`, as its apps are listed (`launcherIn` in apps.js): the last one listed,
/// or the launcher's, for its own app.
pub(crate) async fn first(app: &str, subject: Option<&str>) -> Option<String> {
    let listed = crate::apps(subject.map(str::to_owned)).await.ok()?;
    let pages: Vec<(String, &Value)> = pages(&listed).collect();
    pages
        .iter()
        .find(|(page, meta)| meta["category"] == "launcher" && page.split('/').next() == Some(app))
        .or_else(|| pages.iter().rev().find(|(page, _)| page.split('/').next() == Some(app)))
        .map(|(page, _)| page.clone())
}

/// The pages listed, each `<app>/<page>`, with its `_meta`, as an MCP App's are at ui://<app>/<version>/<page>.
pub(crate) fn pages(listed: &Value) -> impl Iterator<Item = (String, &Value)> {
    listed["resources"].as_array().into_iter().flatten().filter(|resource| resource["mimeType"] == "text/html;profile=mcp-app").filter_map(|resource| {
        let mut parts = resource["uri"].as_str()?.strip_prefix("ui://")?.split('/');
        let app = parts.next()?;
        parts.next()?;
        Some((format!("{app}/{}", parts.collect::<Vec<_>>().join("/")), &resource["_meta"]))
    })
}

/// An iPhone's native windows are tao's, in the event loop Tauri runs: every one of its events goes to them first
/// (`renderer::platform::ios::event`), and one of theirs goes no further; a job for them wakes the loop.
#[cfg(target_os = "ios")]
pub(crate) struct Ios;

#[cfg(target_os = "ios")]
mod ios {
    use tauri::EventLoopMessage;
    use tauri_runtime_wry::tao::event::Event;
    use tauri_runtime_wry::tao::event_loop::{ControlFlow, EventLoopProxy, EventLoopWindowTarget};
    use tauri_runtime_wry::{Context, EventLoopIterationContext, Message, Plugin, PluginBuilder, WebContextStore};

    impl PluginBuilder<EventLoopMessage> for super::Ios {
        type Plugin = super::Ios;

        fn build(self, context: Context<EventLoopMessage>) -> super::Ios {
            let proxy = context.proxy.clone();
            renderer::platform::ios::attach(move || drop(proxy.send_event(Message::Task(Box::new(|| {})))));
            self
        }
    }

    impl Plugin<EventLoopMessage> for super::Ios {
        fn on_event(
            &mut self,
            event: &Event<Message<EventLoopMessage>>,
            event_loop: &EventLoopWindowTarget<Message<EventLoopMessage>>,
            _: &EventLoopProxy<Message<EventLoopMessage>>,
            _: &mut ControlFlow,
            _: EventLoopIterationContext<'_, EventLoopMessage>,
            _: &WebContextStore,
        ) -> bool {
            renderer::platform::ios::event(event, event_loop)
        }
    }
}
