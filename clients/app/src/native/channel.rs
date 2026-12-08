//! A page's channel to its window and its client: what it asks, answered here as a web view's window page answers it, or by the client, and what it was told as it opened.

use super::*;

/// What the window keeps of where it is.
pub(super) struct State {
    /// The Colour Mode chosen on this device, or none for as the device is.
    pub(super) chosen: Option<String>,
    /// It's the launcher's page, not an app's window, or a page in another's frame.
    pub(super) launcher: bool,
    /// It's an app's menu bar extra's page, in its panel (`computer::menu_bar`).
    pub(super) menu_bar: bool,
    pub(super) framed: bool,
    /// The place in its page the link it was opened at names: what follows its `#`.
    pub(super) fragment: Option<String>,
    /// The place its page says it's at now (`notifications/one/place`), at first `fragment`'s. A reload of the page
    /// starts it there (`channel`).
    pub(super) place: Arc<Mutex<String>>,
    pub(super) trusted: bool,
    pub(super) entrypoint: String,
    /// Who it was opened for, a group or the network, or none for its person: whoever its requests are for.
    pub(super) subject: Option<String>,
    /// It's the client's recovery key window (`recovery`).
    pub(super) sheet: Option<Sheet>,
    /// It's the client's window in place of an app's that didn't open (`unopened`).
    pub(super) unopened: Option<Unopened>,
    /// It's the launcher's sign-in page, or its Update Required (`Instead`).
    pub(super) signing_in: bool,
    pub(super) behind: bool,
    /// The window it's in, once it's open.
    pub(super) window: Arc<OnceLock<WindowId>>,
    pub(super) view: String,
    /// Its page's number (`Started::page`), which what it asks is named by with `next`, so what a page loaded again in
    /// its place (`reloaded`) is answered is never the one before's.
    pub(super) page: u64,
    pub(super) next: u64,
}

pub(super) fn theme(chosen: Option<&str>) -> Option<Appearance> {
    match chosen {
        Some("dark") => Some(Appearance::Dark),
        Some("light") => Some(Appearance::Light),
        _ => None,
    }
}

/// Where this device signs in, while it isn't in its network, as its sign-in page shows it: the link its person opens
/// where they're signed in, as short as it's typed, the code it shows there, why there's a new one if there is, and the
/// network's mark, as it keeps it (`logo`).
pub(super) fn signing_in() -> Option<Value> {
    let ::client::State::SignIn { code, why } = crate::app().start.borrow().as_ref()?.1.clone() else { return None };
    let link = Url::parse(&code.link).ok()?;
    let typed = format!("{}{}{}", link.host_str().unwrap_or_default(), link.port().map(|port| format!(":{port}")).unwrap_or_default(), &link[url::Position::BeforePath..]);
    // The network's own logo, on a light page and a dark one, or the One App's ring.
    let (mark, dark) = match crate::app().shell.home().ok().and_then(|home| crate::logo::kept(&home)) {
        Some(logo) => (crate::logo::data(&logo.light), Some(crate::logo::data(&logo.dark))),
        None => (crate::logo::data(include_bytes!("../../../../icons/Logo.png")), None),
    };
    Some(json!({"link": code.link, "typed": typed, "code": code.code, "scanned": code.scanned(), "why": why.map(|why| why.why()), "mark": mark, "markDark": dark}))
}

/// Whether its person is away from this computer (`idle()`); a phone can't tell.
fn idle() -> bool {
    #[cfg(not(mobile))]
    return computer::idle();
    #[cfg(mobile)]
    false
}

/// Answers what the app's JS posted its client: what the window page answers itself, here, at once, and the rest by
/// the app's window, as from the app, which comes back as it's heard (`channel`).
pub(super) fn respond(
    message: Value,
    appearance: Appearance,
    state: &Arc<Mutex<State>>,
    to: &UnboundedSender<Value>,
    asked: &Arc<Mutex<HashMap<String, Asked>>>,
    page: &Url,
) -> Option<Value> {
    let method = message["method"].as_str()?;
    let (launcher, menu_bar) = {
        let state = state.lock().expect("nothing panics holding it");
        (state.launcher, state.menu_bar)
    };
    // The app asks to be left (`leave`, Escape on its first screen): the launcher is put away, the keyboard back with the
    // app that had it, as Spotlight and Raycast are; a phone's app goes home; a computer's app window stays as it is, as
    // a Mac's and Windows' apps do.
    let framed = state.lock().expect("nothing panics holding it").framed;
    // A page in a frame is its frame's page's, which stays: it leaves nothing.
    if method == "ui/notifications/request-teardown" && !framed {
        if launcher {
            computer::hide(true)
        } else if menu_bar {
            #[cfg(not(mobile))]
            computer::menu_bar(state.lock().expect("nothing panics holding it").entrypoint.split('/').next().unwrap_or_default(), json!({"open": false}));
        } else if Native::phone() {
            computer::summon()
        }
        return None;
    }
    // The launcher is as tall as its page says it is, as Raycast's and Spotlight's panels grow and shrink, and as wide.
    if method == "ui/notifications/size-changed" && launcher {
        computer::resize(message["params"]["width"].as_f64(), message["params"]["height"].as_f64());
        return None;
    }
    // A menu bar extra's panel is as large as its page says, as the launcher's is.
    #[cfg(not(mobile))]
    if method == "ui/notifications/size-changed" && menu_bar {
        if let Some(id) = state.lock().expect("nothing panics holding it").window.get().copied() {
            computer::resize_panel(id, message["params"]["width"].as_f64(), message["params"]["height"].as_f64());
        }
        return None;
    }
    // Its page logs its errors as an MCP App logs to its host, and Telemetry hears them as its app's, as a web view's
    // (`exception` in clients/app/page/util.js), with where it threw and its stack in the app's source, by its bundles'
    // sourcemaps, which are read by name as only this asks for them (`Views::file`).
    if method == "notifications/message" && message["params"]["level"] == "error" {
        let data = message["params"]["data"].clone();
        let app = state.lock().expect("nothing panics holding it").entrypoint.split('/').next().unwrap_or_default().to_owned();
        crate::spawn(async move {
            let error: String = data["message"].as_str().unwrap_or_default().chars().take(500).collect();
            let stack = data["stack"].as_str().unwrap_or_default();
            let mut maps = std::collections::HashMap::new();
            for file in renderer::js::stack_files(stack) {
                if let Some(map) = crate::hosts::file(&format!("{file}.map")).await.ok().and_then(|map| BASE64.decode(map["body"].as_str()?.as_bytes()).ok()) {
                    maps.insert(file, map);
                }
            }
            let (stack, place) = renderer::js::source_mapped(stack, &maps);
            let (path, line) = match &place {
                Some(place) => (Some(place.file.clone()), json!(place.line)),
                None => (data["file"].as_str().and_then(|file| Url::parse(file).ok()).map(|file| file.path().to_owned()), data["line"].clone()),
            };
            let stack = (!stack.is_empty()).then_some(stack);
            crate::report(json!({"name": "exception", "error": error, "attributes": {"code.file.path": path, "code.line.number": line, "exception.stacktrace": stack, "one.app": app}}));
        });
        return None;
    }
    // Where its page is in itself, as the UI library's `place` says it, and how long a spinner was in sight there.
    if method == "notifications/one/place" {
        if let Some(place) = message["params"]["place"].as_str() {
            *state.lock().expect("nothing panics holding it").place.lock().expect("nothing panics holding it") = place.to_owned();
        }
        return None;
    }
    if method == "notifications/one/waited" {
        let (view, place) = {
            let state = state.lock().expect("nothing panics holding it");
            (state.view.clone(), state.place.lock().expect("nothing panics holding it").clone())
        };
        crate::waited(view, place, message["params"]["ms"].as_u64().unwrap_or_default());
        return None;
    }
    // Its page has drawn what it asked for as it opened, which its opening is timed to.
    if method == "notifications/one/drawn" {
        let view = state.lock().expect("nothing panics holding it").view.clone();
        Opening::settled(&view);
        return None;
    }
    // Any other notification needs no answer, and none is heard here yet.
    let id = message.get("id").cloned()?;
    let params = &message["params"];
    let mut state = state.lock().expect("nothing panics holding it");
    let shown = state.chosen.clone().unwrap_or_else(|| if appearance == Appearance::Dark { "dark" } else { "light" }.into());
    let answered = match method {
        "ui/initialize" => Some(Ok(json!({
            "protocolVersion": "2026-01-26",
            "hostInfo": {"name": "one", "version": "0.1.0"},
            "hostCapabilities": {"serverTools": {}, "serverResources": {}},
            "hostContext": {
                "theme": shown,
                "displayMode": "fullscreen",
                "availableDisplayModes": ["fullscreen"],
                "deviceCapabilities": {"touch": Native::phone(), "hover": !Native::phone()},
                // Whether its window's title row names it, so its first screen doesn't: a page in a frame is named by
                // nothing above it, nor is the recovery key window's, nor a menu bar extra's panel.
                "titled": !Native::phone() && !state.framed && !state.menu_bar && state.sheet.is_none(),
                // The place its link names, as its address's `#` says on the DOM (`link()`).
                "link": state.fragment,
                "idle": idle(),
                "connection": "online",
            },
        }))),
        "ping" => Some(Ok(json!({}))),
        // A `one:` link opens as the device's own do, which the launcher's page opens in its app's window; a web
        // address opens in the device's browser, outside the app, as a web view's window does.
        "ui/open-link" => match params["url"].as_str().unwrap_or_default() {
            // The launcher opens an app in its own window, for whoever it's for, and goes, as the web launcher's
            // page does (`go` in client.js).
            #[cfg(not(mobile))]
            url if url.starts_with("one:") && state.launcher => {
                let (link, subject) = (url["one:".len()..].to_owned(), params["subject"].as_str().map(str::to_owned));
                if params["behind"] != true {
                    crate::spawn(go(link, subject));
                }
                Some(Ok(json!({})))
            }
            // A phone's launcher opens apps and `/path` links directly in Rust.
            #[cfg(mobile)]
            url if url.starts_with("one:") && state.launcher => {
                let link = url["one:".len()..].to_owned();
                let subject = params["subject"].as_str().map(str::to_owned);
                let behind = params["behind"] == true;
                if behind {
                    crate::spawn(warm(link, subject));
                } else {
                    let started = Instant::now();
                    let icon = params.get("from").and_then(|from| {
                        let (x, y, width, height) = (
                            from["x"].as_f64()? as f32,
                            from["y"].as_f64()? as f32,
                            from["width"].as_f64()? as f32,
                            from["height"].as_f64()? as f32,
                        );
                        (x.is_finite() && y.is_finite() && width > 0.0 && height > 0.0)
                            .then_some(Bounds { origin: renderer::geometry::point(x, y), size: Size { width, height } })
                    });
                    crate::spawn(go_at(started, link, subject, icon));
                }
                Some(Ok(json!({})))
            }
            url if url.starts_with("one:") => {
                computer::again(Some(url.to_owned()));
                Some(Ok(json!({})))
            }
            url if url.starts_with("https://") || url.starts_with("http://") => {
                let _ = to.send(json!({"id": "browser", "command": "open_url", "args": {"url": url}}));
                Some(Ok(json!({})))
            }
            // A file a tool answered with, which the device opens in the app it has for its kind (`open_file`), and says
            // whether it could.
            url if url.starts_with("data:") || url.starts_with("/.file/") => {
                state.next += 1;
                let at = format!("m{}.{}", state.page, state.next);
                asked.lock().expect("nothing panics holding it").insert(at.clone(), Asked::Message(id));
                let _ = to.send(json!({"id": at, "command": "open_file", "args": {"address": url}}));
                return None;
            }
            url => Some(Err(json!({"code": -32602, "message": format!("{url} isn't a link this window opens")}))),
        },
        "one/client" => {
            if let Some(shown) = params.get("statusBar").and_then(Value::as_bool) {
                let window = state.window.clone();
                if let Ok(native) = Native::get() {
                    native.run(move |windows| {
                        if let Some(id) = window.get().copied() {
                            windows.set_status_bar(id, shown);
                        }
                    });
                }
            }
            let changes: Vec<&String> = params.as_object().into_iter().flat_map(|params| params.keys()).filter(|change| *change != "statusBar").collect();
            if !changes.is_empty() && !state.trusted {
                Some(Err(json!({"code": -32000, "message": format!("{} is installed untrusted, so it doesn't change this device.", state.entrypoint)})))
            } else if let Some(theme) = params.get("theme") {
                // Colour Mode is the device's: the app's window tells every window, this one too (`channel`).
                state.chosen = theme.as_str().map(str::to_owned);
                let _ = to.send(json!({"id": "theme", "command": "theme", "args": {"theme": theme}}));
                Some(Ok(json!({"theme": theme})))
            } else if changes.is_empty() {
                if params.get("statusBar").is_some() {
                    Some(Ok(json!({})))
                } else {
                    let mut client = crate::client().unwrap_or_else(|_| json!({}));
                    client["theme"] = json!(state.chosen);
                    client["launcher"] = json!(state.launcher && !Native::phone());
                    client["menuBarExtra"] = json!(state.menu_bar);
                    client["mac"] = json!(cfg!(target_os = "macos"));
                    client["pinsShortcuts"] = json!(false);
                    Some(Ok(client))
                }
            } else {
                // The rest change the device, which the client does (`change` in hosts.rs), answered as it's heard.
                state.next += 1;
                let at = format!("m{}.{}", state.page, state.next);
                asked.lock().expect("nothing panics holding it").insert(at.clone(), Asked::Message(id));
                let _ = to.send(json!({"id": at, "command": "change", "args": params}));
                return None;
            }
        }
        // Any page of an app changes its menu bar extra, where a computer has one (`computer::menu_bar`).
        #[cfg(not(mobile))]
        "one/menu-bar-extra" => {
            computer::menu_bar(state.entrypoint.split('/').next().unwrap_or_default(), params.clone());
            Some(Ok(json!({})))
        }
        #[cfg(mobile)]
        "one/menu-bar-extra" => Some(Err(json!({"code": -32000, "message": "A phone has no menu bar"}))),
        // A sound its page plays (`play`) is a file of its app's, fetched as a picture is, and played when it comes.
        "one/play" => match page.join(params["src"].as_str().unwrap_or_default()) {
            Ok(address) => {
                state.next += 1;
                let at = format!("m{}.{}", state.page, state.next);
                asked.lock().expect("nothing panics holding it").insert(at.clone(), Asked::Sound(id));
                let _ = to.send(json!({"id": at, "file": address.as_str()}));
                return None;
            }
            Err(_) => Some(Err(json!({"code": -32602, "message": "A sound is named by a file of the app"}))),
        },
        // A shortcut on the device's own home screen is Android's page's to pin: a native window has none yet, which it
        // says, as a device without them does (bridge.js).
        "one/pin-shortcut" => Some(Err(json!({"code": -32000, "message": "This device can't put that app on its home screen"}))),
        // A person's recovery key is shown and typed in the client's own window over the app (`recovery`), for whoever
        // the app asks for, and the app is told only whether it was done (`whom` in bridge.js).
        "one/recovery-key" if state.sheet.is_none() => {
            let said = params["subject"].as_str().filter(|_| state.trusted).map(str::to_owned);
            let subject = said.or_else(|| state.subject.clone());
            state.next += 1;
            let at = format!("m{}.{}", state.page, state.next);
            asked.lock().expect("nothing panics holding it").insert(at.clone(), Asked::Message(id));
            let _ = to.send(json!({"id": at, "command": "recovery", "args": {"typed": params["typed"] == true, "subject": subject, "owner": state.window.get()}}));
            return None;
        }
        // What the recovery key window asks, which only it may: what it's for, the key it shows, the key it was given,
        // and that it's done, which closes it.
        method if method == "one/recovery" || method.starts_with("one/recovery/") => match &state.sheet {
            None => Some(Err(json!({"code": -32601, "message": format!("Only the client's own page asks {method}")}))),
            Some(sheet) => match method {
                "one/recovery" => Some(Ok(json!({"typed": sheet.typed}))),
                "one/recovery/key" | "one/recovery/recover" => {
                    let (command, args) = match method {
                        "one/recovery/key" if !sheet.typed => ("recovery_key", json!({"subject": sheet.subject})),
                        "one/recovery/recover" if sheet.typed => ("recover", json!({"key": params["key"], "subject": sheet.subject})),
                        _ => return Some(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": format!("This window doesn't ask {method}")}})),
                    };
                    state.next += 1;
                    let at = format!("m{}.{}", state.page, state.next);
                    asked.lock().expect("nothing panics holding it").insert(at.clone(), Asked::Message(id));
                    let _ = to.send(json!({"id": at, "command": command, "args": args}));
                    return None;
                }
                "one/recovery/done" => {
                    if let Some(told) = sheet.done.lock().expect("nothing panics holding it").take() {
                        let _ = told.send(params["done"] == true);
                    }
                    let window = state.window.clone();
                    if let Ok(native) = Native::get() {
                        native.run(move |windows| {
                            if let Some(id) = window.get() {
                                close_window(windows, *id);
                            }
                        });
                    }
                    Some(Ok(json!({})))
                }
                _ => Some(Err(json!({"code": -32601, "message": format!("This window doesn't ask {method}")}))),
            },
        },
        // What the window of an app that didn't open asks, which only it may: what it says, and to open the app again,
        // in its place.
        method if method == "one/unopened" || method == "one/unopened/retry" => match &state.unopened {
            None => Some(Err(json!({"code": -32601, "message": format!("Only the client's own page asks {method}")}))),
            Some(unopened) if method == "one/unopened" => Some(Ok(json!({"name": unopened.name, "why": unopened.why, "crashed": unopened.crashed}))),
            // The app is listed again by its network first, so a fix there is what opens. The launcher opens again in its
            // window's place, as it does once its page is updated.
            Some(unopened) => {
                let (unopened, launcher, window) = (unopened.clone(), state.launcher, state.window.clone());
                crate::spawn(async move {
                    if let Err(error) = crate::relist(unopened.subject.clone()).await {
                        eprintln!("{} couldn't be listed again: {error}", unopened.entrypoint);
                    }
                    if launcher {
                        return computer::reload_native();
                    }
                    close(&window);
                    if let Err(error) = crate::hosts::reopen(unopened.entrypoint.clone(), unopened.subject.clone(), unopened.link.clone()) {
                        eprintln!("{} didn't open again: {error}", unopened.entrypoint);
                    }
                });
                Some(Ok(json!({})))
            }
        },
        // What the launcher's sign-in page asks, which only it may: where the device signs in, and to open its link in
        // the device's browser, where their passkey is.
        "one/sign-in" if state.signing_in => Some(signing_in().ok_or_else(|| json!({"code": -32000, "message": "This device is signed in"}))),
        "one/sign-in/browser" if state.signing_in => {
            let (command, args) = ("open_url", json!({"url": signing_in().map(|signing_in| signing_in["link"].clone())}));
            state.next += 1;
            let at = format!("m{}.{}", state.page, state.next);
            asked.lock().expect("nothing panics holding it").insert(at.clone(), Asked::Message(id));
            let _ = to.send(json!({"id": at, "command": command, "args": args}));
            return None;
        }
        // What the launcher's Update Required asks, which only it may: Update, which starts again on the new build, and
        // Try Again, which asks its network afresh.
        "one/update" | "one/update/retry" if state.behind => {
            let command = if method == "one/update" { "update" } else { "retry" };
            state.next += 1;
            let at = format!("m{}.{}", state.page, state.next);
            asked.lock().expect("nothing panics holding it").insert(at.clone(), Asked::Message(id));
            let _ = to.send(json!({"id": at, "command": command, "args": {}}));
            return None;
        }
        // The client's own windows ask nothing else: they're no app's, and call no tool.
        method if (state.sheet.is_some() || state.unopened.is_some() || state.signing_in || state.behind) && !method.starts_with("ui/") && method != "ping" && method != "one/client" => {
            Some(Err(json!({"code": -32601, "message": format!("This window doesn't ask {method}")})))
        }
        method if method.starts_with("ui/") => Some(Err(json!({"code": -32601, "message": format!("This client has no {method}")}))),
        _ => None,
    };
    // A file the page chose goes where the network keeps it, for a tool of this window's app (`upload` in hosts.rs).
    if answered.is_none() && method == "one/upload" {
        state.next += 1;
        let at = format!("m{}.{}", state.page, state.next);
        let app = state.entrypoint.split('/').next().unwrap_or_default().to_owned();
        asked.lock().expect("nothing panics holding it").insert(at.clone(), Asked::Message(id));
        let _ = to.send(json!({"id": at, "command": "upload", "args": {"app": app, "body": params["body"]}}));
        return None;
    }
    match answered {
        Some(Ok(result)) => Some(json!({"jsonrpc": "2.0", "id": id, "result": result})),
        Some(Err(error)) => Some(json!({"jsonrpc": "2.0", "id": id, "error": error})),
        None => {
            // What the client answers, as from the app, for whoever this window is for.
            state.next += 1;
            let at = format!("m{}.{}", state.page, state.next);
            let app = state.entrypoint.split('/').next().unwrap_or_default().to_owned();
            let mut params = params.clone();
            let mut meta = if state.trusted { params["_meta"].as_object().cloned().unwrap_or_default() } else { Default::default() };
            // A write's idempotency key, whoever's page says it, so each time the page asks it again it's done once
            // a key is the page's own, kept for whoever the call is for.
            if let Some(key) = params["_meta"]["idempotencyKey"].as_str() {
                meta.insert("idempotencyKey".into(), json!(key));
            }
            meta.insert("app".into(), json!(app));
            // It asks for whoever its window was opened for, a group or the network, unless a trusted app's page says
            // whom (`whom` in bridge.js).
            if let Some(subject) = state.subject.as_ref().filter(|_| !meta.get("subject").is_some_and(Value::is_string)) {
                meta.insert("subject".into(), json!(subject));
            }
            params["_meta"] = Value::Object(meta);
            asked.lock().expect("nothing panics holding it").insert(at.clone(), Asked::Message(id));
            let what = params["name"].as_str().or(params["uri"].as_str()).map_or_else(|| method.to_owned(), |name| format!("{method} {name}"));
            Opening::asked(&state.view, &at, what);
            let _ = to.send(json!({"id": at, "command": "request", "args": {"view": state.view, "method": method, "params": params}}));
            None
        }
    }
}

/// Talks with this process's own channel for the app's windows (`hosts::talk`), as a web view's window does over its
/// socket, saying hello as it does: what it hears is done to the window on the native thread. → where to send it a
/// message.
pub(super) fn channel(
    entrypoint: &str,
    subject: Option<&str>,
    link: &str,
    launcher: bool,
    menu_bar: bool,
    asked: Arc<Mutex<HashMap<String, Asked>>>,
    native: Native,
    place: Place,
    at: Arc<Mutex<String>>,
) -> anyhow::Result<UnboundedSender<Value>> {
    let view = format!("{}|{entrypoint}", subject.unwrap_or_default());
    // A frame's page's channel is its alone, by its number; a window's is each page it shows in turn.
    let (window, number) = match &place {
        Place::Window(window) => (window.clone(), None),
        Place::Frame(window, number) => (window.clone(), Some(*number)),
    };
    let framed = number.is_some();
    let (ours, theirs) = tokio::io::duplex(1 << 16);
    crate::spawn(crate::hosts::talk(theirs));
    let (to, mut out) = unbounded_channel::<Value>();
    // A page in a frame, or a menu bar extra's, isn't its app's window, which a link to its app opens beside it.
    let _ = to.send(json!({"hello": {"entrypoint": entrypoint, "subject": subject, "link": link, "frame": framed || menu_bar}}));
    if framed {
        super::framed_in(&window, &to);
    }
    let (read, mut write) = tokio::io::split(ours);
    crate::spawn(async move {
        while let Some(message) = out.recv().await {
            if write.write_all(format!("{message}\n").as_bytes()).await.is_err() {
                return;
            }
        }
        // The window's gone, and with it all that sends: the channel ends, so its app's window forgets it.
        let _ = write.shutdown().await;
    });
    let to_window = to.clone();
    // Held weakly, as what reads the channel holds it for as long as the channel runs: the window, as it closes, by
    // its system's close too, drops what it holds, and the channel ends with it. Held strongly, it kept it open, so
    // its app's window was never forgotten and wouldn't open again (21 Nov).
    let (to_page, asked_page) = (to.downgrade(), asked.clone());
    let (entrypoint, subject) = (entrypoint.to_owned(), subject.map(str::to_owned));
    // Its app's host, as a server says which were loaded against what's gone (`stale`): `<app>[.<subject, last part first>]`.
    let app_host = origin(&entrypoint, subject.as_deref()).trim_start_matches("oneapp://").trim_end_matches(".localhost/").to_owned();
    crate::spawn(async move {
        let mut lines = BufReader::new(read).lines();
        // Reload, in its notice that its page was updated: an app's window loads its page's new version in place
        // (`reloaded`), and one whose new version this host can't draw opens again, as a new window would, saying why.
        let reload = {
            let (native, window) = (native.clone(), window.clone());
            let (entrypoint, subject) = (entrypoint.clone(), subject.clone());
            move || {
                // The launcher's main thread closes it and opens it again, shown again if it was (`Told::Reload`).
                if launcher {
                    return computer::reload_native();
                }
                // A frame's page starts again in it.
                if let Some(number) = number {
                    let window = window.clone();
                    return native.run(move |windows| {
                        if let Some(id) = window.get() {
                            windows.with_each(*id, |screen| screen.reload_frame(number));
                        }
                    });
                }
                let (entrypoint, subject, at) = (entrypoint.clone(), subject.clone(), at.clone());
                let (window, native, asked) = (window.clone(), native.clone(), asked_page.clone());
                let Some(to) = to_page.upgrade() else { return };
                crate::spawn(async move {
                    match reloaded(window.clone(), entrypoint.clone(), subject.clone(), at.clone(), menu_bar, to, asked).await {
                        Ok(_) => {}
                        Err(error) => {
                            eprintln!("{entrypoint} didn't load again in its window, which opens again: {error:#}");
                            native.run(move |windows| {
                                if let Some(id) = window.get() {
                                    close_window(windows, *id);
                                }
                                let place = at.lock().expect("nothing panics holding it").clone();
                                let link = if place.is_empty() { entrypoint.clone() } else { format!("{entrypoint}#{place}") };
                                if let Err(error) = crate::hosts::reopen(entrypoint, subject, link) {
                                    eprintln!("{error}");
                                }
                            })
                        }
                    }
                });
            }
        };
        // What's said to the page: the window's every page, once the native thread has opened it, a job running after
        // the one that opened it, both while its new version's starts beside the one it shows (`Windows::reload`); or
        // the page in its frame, once it's there.
        let on = |job: Box<dyn Fn(&mut Screen) + Send>| {
            let window = window.clone();
            native.run(move |windows| {
                if let Some(id) = window.get() {
                    match number {
                        Some(number) => drop(windows.with_page(*id, number, job)),
                        None => windows.with_each(*id, job),
                    }
                }
            })
        };
        // What's answered to the page that asked, by the number its ask's id says (`<kind><page>.<n>`), and to no
        // other: the window's page or its new version's, or a frame's.
        let reply = |asked: &str, job: Box<dyn FnOnce(&mut Screen) + Send>| {
            let window = window.clone();
            let Some(number) = asked.get(1..).and_then(|rest| rest.split('.').next()?.parse::<u64>().ok()) else { return };
            native.run(move |windows| {
                if let Some(id) = window.get() {
                    windows.with_page(*id, number, job);
                }
            })
        };
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
            if message["quit"] == true {
                break;
            }
            if let Some(event) = message["event"].as_str() {
                let payload = message["payload"].clone();
                match event {
                    "theme" => on(Box::new(move |screen| {
                        screen.theme = theme(payload.as_str());
                        let theme = if screen.dark() { "dark" } else { "light" };
                        screen.message(&json!({"jsonrpc": "2.0", "method": "ui/notifications/host-context-changed", "params": {"theme": theme}}));
                    })),
                    "idle" => on(Box::new(move |screen| screen.message(&json!({"jsonrpc": "2.0", "method": "ui/notifications/host-context-changed", "params": {"idle": payload.clone()}})))),
                    "changed" if payload.as_str() == Some(view.as_str()) => {
                        on(Box::new(move |screen| screen.message(&json!({"jsonrpc": "2.0", "method": "notifications/one/changed"}))))
                    }
                    // Behind its servers, the launcher says Update Required in the Home Screen's place.
                    "state" if launcher && payload["connection"] == "behind" => computer::behind(),
                    // Over its page, while its network doesn't answer, as over an app on a phone (DESIGN.md).
                    "state" if !framed => on(Box::new(move |screen| {
                        screen.notice = payload["banner"]
                            .as_str()
                            .map(|text| renderer::Notice { text: text.into(), action: None })
                            .or_else(|| screen.notice.take().filter(|notice| notice.action.is_some()))
                    })),
                    // Its page, or the UI library it runs, was loaded against a version that's gone: it loads again by
                    // itself as soon as nothing is under way on it (`Screen::idle`), never under a press, a drag or
                    // what its person is typing (adf8f19b8). A frame's page waits on the window it's in.
                    "stale" if payload.as_array().is_some_and(|stale| stale.iter().filter_map(Value::as_str).any(|host| host.split('.').next() == Some("ui") || host == app_host)) => {
                        let (reload, window) = (reload.clone(), window.clone());
                        native.run(move |windows| {
                            if let Some(id) = window.get() {
                                windows.when_unused(*id, Box::new(reload));
                            }
                        });
                    }
                    // Its window comes forward (the launcher's by `summon`), and its page is told the place the link names,
                    // as a page's `hashchange`.
                    "open" if launcher || !framed => {
                        if launcher {
                            computer::summon();
                        }
                        let window = window.clone();
                        let fragment = payload.as_str().and_then(|link| link.split_once('#')).map(|(_, fragment)| fragment.to_owned());
                        native.run(move |windows| {
                            if let Some(id) = window.get() {
                                if !launcher {
                                    windows.activate(*id);
                                }
                                if let Some(fragment) = fragment {
                                    windows.with_each(*id, |screen| screen.message(&json!({"jsonrpc": "2.0", "method": "ui/notifications/host-context-changed", "params": {"link": fragment}})));
                                }
                            }
                        });
                    }
                    _ => {}
                }
                continue;
            }
            let Some(key) = message["id"].as_str() else { continue };
            let Some(waiting) = asked.lock().expect("nothing panics holding it").remove(key) else { continue };
            Opening::answered(&view, key);
            let result = match message.get("error") {
                Some(error) => Err(error.clone()),
                None => Ok(message["result"].clone()),
            };
            match waiting {
                Asked::File(answer) => {
                    let file = result
                        .map(|file| BASE64.decode(file["body"].as_str().unwrap_or_default().as_bytes()).unwrap_or_default())
                        .map_err(|error| error.as_str().map_or_else(|| error.to_string(), str::to_owned));
                    let _ = answer.send(file);
                }
                Asked::Start(answer) => drop(answer.send(result.unwrap_or_default())),
                Asked::Picture(src) => {
                    let data = result.ok().and_then(|file| Some(format!("data:{};base64,{}", file["kind"].as_str()?, file["body"].as_str()?)));
                    reply(key, Box::new(move |screen| screen.fetched(&src, data)));
                }
                Asked::Sound(id) => {
                    let played = result
                        .map_err(|error| error.as_str().map_or_else(|| error.to_string(), str::to_owned))
                        .and_then(|file| BASE64.decode(file["body"].as_str().unwrap_or_default().as_bytes()).map_err(|error| error.to_string()))
                        .and_then(|file| renderer::sound::play(file).map_err(|error| format!("{error:#}")));
                    let answer = match played {
                        Ok(()) => json!({"jsonrpc": "2.0", "id": id, "result": {}}),
                        Err(error) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": error}}),
                    };
                    reply(key, Box::new(move |screen| screen.message(&answer)));
                }
                Asked::Message(id) => {
                    let answer = match result {
                        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
                        // A JSON-RPC error as the server, or the client, said it (`commands::request`).
                        Err(error) if error.is_object() => json!({"jsonrpc": "2.0", "id": id, "error": error}),
                        Err(error) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": error.as_str().map_or_else(|| error.to_string(), str::to_owned)}}),
                    };
                    reply(key, Box::new(move |screen| screen.message(&answer)));
                }
            }
        }
        // Told to end, or the One App is: the window closes, which a frame's page leaves to the window it's in.
        if framed {
            return;
        }
        let window = window.clone();
        native.run(move |windows| {
            if let Some(id) = window.get() {
                close_window(windows, *id);
            }
        });
    });
    Ok(to_window)
}
