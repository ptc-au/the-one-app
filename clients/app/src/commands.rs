//! What a native window's page asks of the client (`hosts::command`).

use std::sync::atomic::Ordering;

use ::client::{Changed, Connection};
use serde_json::{Value, json};

use crate::*;

/// The files a server lists for `subject`, a group or the network, or for this client's user, and with them the open
/// apps that are `outdated` and load again, each as its address names it. A list is kept only with every file it
/// lists (`Client::fresh`), so with no server up an app opens whole, even one that was never opened. The user's
/// apps with a screen are where the device lists its own apps too (`shortcuts`).
pub(crate) async fn apps(subject: Option<String>) -> Result<Value, String> {
    // An app shim's window asks through the One App, which lists them.
    #[cfg(target_os = "macos")]
    if let Some(upstream) = crate::app_shim::upstream() {
        return upstream.command("apps", json!({"subject": subject})).await.map_err(|error| error.as_str().map_or_else(|| error.to_string(), str::to_owned));
    }
    let views = views()?;
    // A person is told what went wrong, and not what was behind it.
    let mut listed = views.listed(subject.as_deref()).await.map_err(|error| error.to_string())?;
    listed["outdated"] = views.outdated(subject.as_deref(), &listed).into();
    if subject.is_none() {
        let shortcuts = shortcuts::listed(&listed);
        spawn(async move {
            let shortcuts = shortcuts::with_icons(shortcuts).await;
            let _ = tokio::task::spawn_blocking(move || shortcuts::keep(shortcuts)).await;
        });
    }
    Ok(listed)
}

/// Re-fetches the app resource listing from the network so Try Again sees newly deployed fixes.
pub(crate) async fn relist(subject: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if let Some(upstream) = crate::app_shim::upstream() {
        return upstream.command("relist", json!({"subject": subject})).await.map(|_| ()).map_err(|error| error.as_str().map_or_else(|| error.to_string(), str::to_owned));
    }
    views()?.relist(subject.as_deref()).await.map_err(|error| format!("{error:#}"))
}

/// Answers what a view asks, in MCP's words: the result of `method`.
/// What it couldn't answer is the JSON-RPC error a server said, as it said it, with what kind of error it is
/// (`client::RpcError::answer`).
pub(crate) async fn request(view: String, method: String, params: Value) -> Result<Value, Value> {
    #[cfg(target_os = "macos")]
    if let Some(upstream) = crate::app_shim::upstream() {
        return upstream.command("request", json!({"view": view, "method": method, "params": params})).await;
    }
    let subscription = views()?.subscription(&view);
    let Some(tool) = params["name"].as_str().filter(|_| method == "tools/call") else {
        return subscription.request(&method, params).await.map_err(|error| ::client::RpcError::answer(&error));
    };
    // Each tool it calls is kept, as a spinner it shows is told with the one it waited on (`waited`).
    let asked = waited::asked(&view, tool);
    let answer = subscription.request(&method, params).await.map_err(|error| ::client::RpcError::answer(&error));
    waited::answered(&view, asked);
    answer
}

/// A view's page had a spinner in sight for `ms`, on the screen its page is at (`place`): Telemetry is told, with the
/// tool it waited on (`waited`).
pub(crate) fn waited(view: String, place: String, ms: u64) {
    // An app shim's view asks through the One App, which knows what it waited on.
    #[cfg(target_os = "macos")]
    if let Some(upstream) = crate::app_shim::upstream() {
        return upstream.tell("waited", json!({"view": view, "place": place, "ms": ms}));
    }
    waited::waited(&view, &place, ms);
}

/// Asks again for what a view was answered that's stale: its user returned to it, and what changed while they were
/// away, a server said.
pub(crate) async fn refresh(view: String) -> Result<(), String> {
    views()?.subscription(&view).refetch_stale().await;
    Ok(())
}

/// This device's key, as its network knows it, the network's address, if it has one, the build it's on and its kind
/// of machine, as builds are named, its server's key, if it's a server, and whether a phone is woken by its
/// notifications (`notifications::Push`), whether it opens its own Settings page for the app (`settings`), whether
/// its person turned Computer Use on, on a phone that has it, on a computer the launcher's shortcut
/// (`computer::shortcut_now`) and every network's app running there (`networks`), and the runtime version its
/// renderer draws (`renderer::RUNTIME_VERSION`).
pub(crate) fn client() -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    if let Some(upstream) = crate::app_shim::upstream() {
        return upstream.client();
    }
    let views = views()?;
    Ok(json!({
        "device": views.client.key(),
        "network": views.client.address(),
        "build": ::client::build(),
        "target": ::client::target(),
        "server": Value::Null,
        "push": notifications::push(),
        "settings": cfg!(mobile),
        "computerUse": computer_use_client::phone(),
        "login": login(),
        "shortcut": shortcut(),
        "networks": networks(),
        "runtimeVersion": renderer::RUNTIME_VERSION,
    }))
}

/// Every network's app running on this computer (`computer::networks`); null on a phone, which runs one.
fn networks() -> Value {
    #[cfg(not(mobile))]
    return crate::computer::networks();
    #[cfg(mobile)]
    Value::Null
}

/// The launcher's shortcut, on a computer; null on a phone, which has none.
fn shortcut() -> Value {
    #[cfg(not(mobile))]
    return crate::computer::shortcut_now();
    #[cfg(mobile)]
    Value::Null
}

/// Whether the app opens when this device's person logs in, as the system says; null on a device that has no such
/// thing (a phone's), or whose build keeps none (`login`).
pub(crate) fn login() -> Option<bool> {
    #[cfg(not(mobile))]
    return login::enabled();
    #[cfg(mobile)]
    None
}

/// Takes the latest builds for this device, as `one update` does, and starts again on them, as an app does once
/// it has updated. An iPhone's app from TestFlight (`testflight`) opens TestFlight instead, which updates it.
pub(crate) async fn update() -> Result<String, String> {
    if testflight() {
        app().shell.open_url("itms-beta://")?;
        return Ok(String::new());
    }
    #[cfg(target_os = "android")]
    {
        return crate::updater::update_now().await;
    }
    #[cfg(not(target_os = "android"))]
    {
        let message = cli::serving::update(&views()?.client).await.map_err(|error| format!("{error:#}"))?;
        app().shell.restart();
        Ok(message)
    }
}

/// Sends `file` where the network keeps it, for a tool of `app`'s (`upload`).
pub(crate) async fn upload_file(app: &str, file: Vec<u8>) -> Result<Value, String> {
    let sent = views()?.client.upload(app, file).await;
    sent.map(|upload| json!({"upload": upload})).map_err(|error| error.to_string())
}

/// The recovery key of this device's person, or of a group or the network an app was opened for (`subject`), for the
/// client's own page to show them. It's that page that shows it, so no app's page is handed one.
pub(crate) async fn recovery_key(subject: Option<String>) -> Result<String, String> {
    encryption::recovery_key(&views()?.client, subject.as_deref()).await.map_err(|error| error.to_string())
}

/// Lets this device hold its person's key, or `subject`'s, with the recovery key they typed on the client's own page,
/// and has every view ask again.
pub(crate) async fn recover(key: String, subject: Option<String>) -> Result<(), String> {
    let views = views()?;
    encryption::recover(&views.client, &key, subject.as_deref()).await.map_err(|error| error.to_string())?;
    views.refresh(Changed::Anything).await;
    Ok(())
}

/// Forgets what a view was answered: its page is gone, or loading again.
pub(crate) fn close(view: String) -> Result<(), String> {
    views()?.subscriptions.lock().expect("no view panics").remove(&view);
    waited::closed(&view);
    Ok(())
}

/// Asks the network again now, which didn't answer or refused this client for being behind it, as its person does
/// with Try Again (`Client::retry`), and answers once it has, failing where it still isn't answered. A client that
/// couldn't open at all is opened again.
pub(crate) async fn retry() -> Result<(), String> {
    let Ok(views) = views() else {
        spawn(opens());
        return Ok(());
    };
    let behind = matches!(views.client.state().borrow().connection(), Connection::Behind(_));
    views.client.retry().await.map_err(|error| error.to_string())?;
    if behind {
        #[cfg(not(mobile))]
        computer::talks();
        #[cfg(mobile)]
        phone::talks();
    }
    Ok(())
}

/// The device is back online or the window in front again, so a client whose network didn't answer asks it again
/// now (`Client::reconnect`).
pub(crate) fn reconnect() -> Result<(), String> {
    views()?.client.reconnect();
    Ok(())
}

/// Signs this device out once its person has removed it from their devices (Devices' Sign Out): what it kept of
/// theirs goes, and the window follows it to the sign-in page.
pub(crate) async fn sign_out() -> Result<(), String> {
    views()?.client.sign_out().await.map_err(|error| format!("{error:#}"))?;
    native::forget_snapshots();
    Ok(())
}

/// Where this device is with its network (`state`), waiting for the client to open.
pub(crate) async fn start() -> Result<Value, String> {
    let app = app();
    let mut session = app.start.subscribe();
    let waited = session.wait_for(Option::is_some).await.map_err(|_| "the app has ended".to_owned())?;
    let (seq, session) = waited.clone().expect("it waited for one");
    let mut told = json!({"state": state(seq, &session)});
    told["taps"] = json!(cfg!(mobile));
    told["testflight"] = json!(testflight());
    #[cfg(mobile)]
    {
        told["runtimeVersion"] = json!(::renderer::RUNTIME_VERSION);
    }
    if let Some(theme) = *app.chosen.lock().expect("nothing panics holding it") {
        told["theme"] = json!(theme);
    }
    told["open"] = json!(app.shell.opened_at());
    Ok(told)
}

/// Whether this is an iPhone's app installed from TestFlight, which updates it, as Apple tells it: its App Store
/// receipt is the sandbox's. A build installed from a Mac has none, and an App Store one is `receipt`.
pub(crate) fn testflight() -> bool {
    #[cfg(target_os = "ios")]
    unsafe {
        use objc2::runtime::AnyObject;
        let bundle: *mut AnyObject = objc2::msg_send![objc2::class!(NSBundle), mainBundle];
        let url: *mut AnyObject = objc2::msg_send![bundle, appStoreReceiptURL];
        if url.is_null() {
            return false;
        }
        let name: *mut AnyObject = objc2::msg_send![url, lastPathComponent];
        let utf8: *const std::ffi::c_char = objc2::msg_send![name, UTF8String];
        return !utf8.is_null() && std::ffi::CStr::from_ptr(utf8).to_bytes() == b"sandboxReceipt";
    }
    #[cfg(not(target_os = "ios"))]
    false
}

/// What a `one:` or `one://` link opens: `<app>[/<page>][#<fragment>]`, or `/<path>`.
pub(crate) fn link(url: &str) -> Option<String> {
    url.strip_prefix("one://").or_else(|| url.strip_prefix("one:")).map(str::to_owned)
}

/// Has a phone whose push failed try again now (`notifications::Push`), as its person does in Notifications, and
/// says where it is once that try has ended.
pub(crate) async fn push() -> Result<Value, String> {
    Ok(json!({"message": format!("{:?}", notifications::retry().await)}))
}

/// Has this device hear its person's notifications, once their home is on screen.
pub(crate) fn listen() -> Result<(), String> {
    let views = views()?;
    if views.hearing.swap(true, Ordering::Relaxed) {
        notifications::look_again();
        return Ok(());
    }
    app().shell.listen(views.client.clone());
    Ok(())
}

/// An app's window was drawn: if a server said the app was deployed in the last minute, how long from when its deploy
/// began to this, as the app's log says and Telemetry hears (`one.client.deploy.window`), whose budget is 500 ms.
pub(crate) fn deployed(app: &str) {
    // An app shim's window was drawn: the One App knows when its deploy began.
    #[cfg(target_os = "macos")]
    if let Some(upstream) = crate::app_shim::upstream() {
        return upstream.tell("deployed", json!({"app": app}));
    }
    let Ok(views) = views() else { return };
    let Some(began) = views.deploys.lock().expect("no view panics").remove(app) else { return };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |now| now.as_millis() as u64);
    let ms = now.saturating_sub(began);
    if ms < 60_000 {
        eprintln!("{app} showed its deploy {ms} ms after it began");
        views.client.report(json!({"name": "one.client.deploy.window", "value": ms, "attributes": {"one.app": app}}));
    }
}

pub(crate) fn opened(view: String, ms: u32) -> Result<(), String> {
    let views = views()?;
    eprintln!("{view} opened in {ms} ms, {} ms after the app started", views.started.elapsed().as_millis());
    if crate::suspended::within(u64::from(ms)) {
        eprintln!("{view}'s open spanned the device's sleep, so it isn't told");
        return Ok(());
    }
    views.client.report(json!({"name": "one.client.open.duration", "value": ms, "attributes": {"one.view": view}}));
    Ok(())
}

/// Light or dark, as Colour Mode has it on this device, or as the device is with neither.
pub(crate) fn theme(theme: Option<Theme>) {
    chose(theme);
    app().shell.theme(theme);
}

/// Keeps the Colour Mode chosen on this device for each page that opens after (`start`), and tells every page that's
/// open.
pub(crate) fn chose(theme: Option<Theme>) {
    *app().chosen.lock().expect("nothing panics holding it") = Some(theme);
    app().shell.emit("theme", json!(theme));
}

/// Tells Telemetry `record` (`Client::report`), once the client has opened.
/// App shims forward telemetry through the main app.
pub(crate) fn report(record: Value) {
    #[cfg(target_os = "macos")]
    if let Some(upstream) = crate::app_shim::upstream() {
        return upstream.tell("report", json!({"record": record}));
    }
    if let Some(views) = opened_views() {
        views.client.report(record);
    }
}
