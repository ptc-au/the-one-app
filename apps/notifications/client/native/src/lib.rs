//! Notifications' native code in the app: notifications on this device. The app keeps its person's inbox, and a server tells this client
//! when something changed, which may be a new one there.
//!
//! - A computer shows what's new in the inbox as the system's own notification while the app runs, and a click on one
//!   opens the app it's from. One that isn't running shows nothing: its person sees the inbox when they open it.
//! - A phone is woken by its push service instead, even when the app isn't running, so it gives the app where
//!   that reaches it, and the key what it's sent is encrypted to. What's sent is opened on the phone before it
//!   shows: by the app's notification extension on an iPhone (`clients/app/gen/apple/Notifications`), and on
//!   Android by the app's own messaging service (`clients/app/gen/android/.../Notifications.kt`), which asks
//!   `open` below.

use std::path::Path;
use std::sync::{Arc, LazyLock};

use client::Client;
use encryption::cipher;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::{Notify, watch};

/// Where a phone is with being woken by its notifications, which Notifications says on it (`push`). It's the child of
/// its client's session: it registers each time the device is signed in, each time it connects to its network and
/// is back in front, and again whenever what it registered changes, its push token or whether its person allows
/// notifications. It moves only as `moves_to` says, by `listen`. A computer isn't woken: it shows them while the app
/// runs, and has none of this.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Push {
    /// Its person hasn't been asked yet, which they are once they see their home (`listen`).
    NotAsked,
    /// Its person, or its system, said it may not show notifications. It registers once they allow them, as in the
    /// phone's Settings, which it looks at again each time the app is back in front.
    Denied,
    /// Giving the network where its push service reaches it, for the first time or after it failed: a phone that's
    /// registered gives it again as it connects without leaving `Registered`.
    Registering,
    /// The network wakes it, until the device is signed in again, its push token changes or its person turns
    /// notifications off.
    Registered,
    /// It couldn't be: an app built without push, or no server answered or took it. It's tried again once a server
    /// answers again, the device is signed in again or the app is back in front, and at once when its person tries
    /// again (`retry`).
    Failed { why: String },
}

#[cfg(any(target_os = "android", target_os = "ios"))]
impl Push {
    /// Whether a phone in this state moves to `next`: the only moves there are.
    fn moves_to(&self, next: &Push) -> bool {
        use Push::*;
        matches!(
            (self, next),
            // Its person was asked, or it couldn't ask.
            (NotAsked, Denied | Registering | Failed { .. })
            // The network took it, or didn't.
            | (Registering, Registered | Failed { .. })
            // Signed in again, a new token, or allowed now: it registers again.
            | (Registered | Failed { .. } | Denied, Registering)
            // Its person turned notifications off.
            | (Registered | Failed { .. }, Denied)
            // Its system couldn't say whether it may.
            | (Registered | Denied, Failed { .. })
        )
    }
}

/// Where this phone is with its push (`Push`), and what tells it to look again: its person asking to try again, the
/// app back in front, and the push token its push service gave it last (`heard`).
static PUSH: LazyLock<watch::Sender<Push>> = LazyLock::new(|| watch::Sender::new(Push::NotAsked));
static AGAIN: LazyLock<Notify> = LazyLock::new(Notify::new);
static TOKEN: LazyLock<watch::Sender<Option<String>>> = LazyLock::new(|| watch::Sender::new(None));

/// Moves this phone's push on to `next`, if that's a move there is from where it is.
#[cfg(any(target_os = "android", target_os = "ios"))]
fn moved(next: Push) {
    PUSH.send_if_modified(|now| {
        let moves = now.moves_to(&next);
        if moves {
            eprintln!("this phone's push: {next:?}");
            *now = next;
        }
        moves
    });
}

/// Where this phone is with being woken by its notifications, for its own row in Notifications: nothing on a computer.
pub fn push() -> Option<Push> {
    cfg!(any(target_os = "android", target_os = "ios")).then(|| PUSH.borrow().clone())
}

/// Where this phone's push is, as it moves.
pub fn pushes() -> watch::Receiver<Push> {
    PUSH.subscribe()
}

/// Has a phone look again at whether it may show notifications, as once the app is back in front.
pub fn look_again() {
    AGAIN.notify_one();
}

/// The push token a phone's push service just gave it, which it registers if it isn't the one it registered.
pub fn token(token: String) {
    TOKEN.send_replace(Some(token));
}

/// Has a phone whose push failed try again now, as its person does with Try Again, or one that hasn't asked its person
/// yet ask them now, as Turn On does, and gives where it is once that has ended, or a minute on.
pub async fn retry() -> Option<Push> {
    let mut push = PUSH.subscribe();
    if matches!(*push.borrow_and_update(), Push::NotAsked | Push::Failed { .. }) {
        AGAIN.notify_one();
        let tried = async {
            while push.changed().await.is_ok() {
                if *push.borrow_and_update() != Push::Registering {
                    return;
                }
            }
        };
        let _ = tokio::time::timeout(std::time::Duration::from_secs(60), tried).await;
    }
    self::push()
}

/// What the inbox answers: its notifications, newest first.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn inbox(client: &Client, after: i64) -> anyhow::Result<Vec<Value>> {
    let response =
        client.request("tools/call", json!({"name": "notifications_inbox", "arguments": {"after": after}})).await?;
    let text = response["content"][0]["text"].as_str().unwrap_or_default();
    if response["isError"] == true {
        anyhow::bail!("{text}");
    }
    let inbox: Value = serde_json::from_str(text)?;
    Ok(inbox["notifications"].as_array().cloned().unwrap_or_default())
}

/// Shows each notification that reaches the inbox after the app started, as a server says something changed. One
/// already read, on another device, isn't shown. A click on one opens the app it's from (`tapped`, with its app's
/// name). `identifier` is the app's, which a Mac and Windows show its notifications as. It follows the device's
/// session for as long as the app runs, as a phone's does: signed in again, as someone else or not, what's new is
/// what reaches that person's inbox from then on.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub async fn listen(client: Arc<Client>, identifier: &str, tapped: impl Fn(String) + Clone + Send + 'static) {
    #[cfg(target_os = "macos")]
    if let Err(error) = notify_rust::set_application(identifier) {
        eprintln!("this Mac shows notifications as another app's: {error}");
    }
    let mut notifications = client.notifications();
    let mut state = client.state();
    let mut session = state.borrow_and_update().clone();
    // The newest notification there was in this session's inbox, once it has answered: what's after it is new.
    let mut latest = None;
    loop {
        // Behind its servers, it's refused for asking, so it stops asking until they talk with it again
        // (`Connection::Behind`), as once it's updated or they are.
        let talks = |state: &client::State| !matches!(state.connection(), client::Connection::Behind(_));
        if client.state().wait_for(talks).await.is_err() {
            return;
        }
        match (latest, inbox(&client, latest.unwrap_or(0)).await) {
            (_, Err(error)) => eprintln!("couldn't ask the inbox: {error:#}"),
            (None, Ok(there)) => latest = Some(there.first().and_then(|one| one["id"].as_i64()).unwrap_or(0)),
            (Some(_), Ok(new)) => {
                for notification in new.iter().rev() {
                    let id = notification["id"].as_i64().unwrap_or_default();
                    latest = latest.max(Some(id));
                    if notification["read"] == true {
                        continue;
                    }
                    let title = notification["title"].as_str().unwrap_or_default().to_owned();
                    // What it's from goes first, as the system shows no app of ours but the one.
                    let from = notification["from"].as_str();
                    let text = notification["text"].as_str();
                    let body = [from, text].into_iter().flatten().collect::<Vec<_>>().join(" · ");
                    let opens = match (notification["app"].as_str(), notification["page"].as_str()) {
                        (Some(app), Some(page)) => Some(format!("{app}/{page}")),
                        (app, _) => app.map(str::to_owned),
                    };
                    let (tapped, identifier) = (tapped.clone(), identifier.to_owned());
                    // The system's call waits on its notification service, and on Linux for the tap.
                    tokio::task::spawn_blocking(move || show(&identifier, &title, &body, opens, tapped));
                }
            }
        }
        // Until a server says the inbox may have changed: another app's change, a deploy or a server restart is never
        // a new notification, as sending one says so itself. Or until the device's session moves, whose inbox is
        // another's, or none.
        loop {
            tokio::select! {
                heard = notifications.recv() => match heard {
                    Ok((_, message)) if covers_inbox(&message) => break,
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => return,
                },
                changed = state.changed() => {
                    let Ok(()) = changed else { return };
                    let now = state.borrow_and_update().clone();
                    if !now.same_session(&session) {
                        (session, latest) = (now, None);
                        break;
                    }
                }
            }
        }
    }
}

/// Whether a server's notice says the inbox may have changed: a notice naming Notifications or `notifications_inbox`,
/// never one that names no app (a server restart, deploy or `builds` notice) or another of Notifications' tools
/// (`register`, `allow`).
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn covers_inbox(message: &Value) -> bool {
    if message["method"] != "notifications/one/changed" {
        return false;
    }
    let changed = client::Changed::of(&message["params"]);
    changed != client::Changed::Anything
        && changed.covers("tools/call", &json!({"name": "notifications_inbox"}))
}

/// Shows one notification, as the system's own, and hears it clicked: a Linux desktop's default action, a Mac's
/// click and a Windows toast's activation.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn show(identifier: &str, title: &str, body: &str, opens: Option<String>, tapped: impl Fn(String)) {
    let mut shown = notify_rust::Notification::new();
    shown.summary(title).body(body);
    // Without one, Windows shows it as PowerShell, the ID its toast library defaults to.
    #[cfg(windows)]
    shown.app_id(identifier);
    #[cfg(not(windows))]
    let _ = identifier;
    #[cfg(target_os = "linux")]
    shown.action("default", "Open");
    let handle = match shown.show() {
        Ok(handle) => handle,
        Err(error) => return eprintln!("couldn't show a notification: {error}"),
    };
    eprintln!("showed a notification: {title}");
    let clicked = |response: &notify_rust::NotificationResponse| {
        if let (notify_rust::NotificationResponse::Default, Some(app)) = (response, opens) {
            tapped(app)
        }
    };
    if let Err(error) = handle.wait_for_response(clicked) {
        eprintln!("a notification's click isn't heard: {error}");
    }
}

/// Asks its person whether this phone may show notifications, and gives the network the token its push service
/// reaches it by: Apple's on an iPhone and Google's on Android (`Push`). It follows the device's session for as long
/// as the app runs: each time the device is signed in, each time it connects to its network and each time the app is
/// back in front, it registers again, and as its token changes, and once its person allows notifications after all.
/// Push services rotate tokens, and a network that lost what it held of this phone gets it back the next time the
/// phone reaches it: registering again is an upsert. What fails, as on a first open with no server answering yet, is
/// tried again once a server answers again, or its person tries again. An app built without push (no Firebase config,
/// or no Push Notifications capability) says why it isn't woken, and still shows the inbox.
#[cfg(any(target_os = "android", target_os = "ios"))]
pub async fn listen(client: Arc<Client>) {
    use client::State;

    let (mut state, mut heard) = (client.state(), TOKEN.subscribe());
    // The token the network was last given, and whether it's to be given again whatever it's at.
    let (mut given, mut again) = (None, true);
    loop {
        let mut now = state.borrow_and_update().clone();
        if matches!(now, State::SignedIn { .. }) {
            match allowed().await {
                Err(why) => moved(Push::Failed { why }),
                Ok(false) => moved(Push::Denied),
                Ok(true) if again || *PUSH.borrow() != Push::Registered => {
                    if *PUSH.borrow() != Push::Registered {
                        moved(Push::Registering);
                    }
                    match register(&client).await {
                        Ok(token) => {
                            given = Some(token);
                            moved(Push::Registered)
                        }
                        Err(why) => moved(Push::Failed { why }),
                    }
                }
                Ok(true) => {}
            }
        }
        // Until something it registered may have changed.
        again = loop {
            tokio::select! {
                // Signed in again, after it was out of its network, it registers again, and so it does once a server
                // answers, as it does again after the network was lost, which may take what failed, or may hold
                // nothing of this phone.
                changed = state.changed() => {
                    let Ok(()) = changed else { return };
                    let was = std::mem::replace(&mut now, state.borrow_and_update().clone());
                    if !now.same_session(&was) {
                        break matches!(now, State::SignedIn { .. });
                    }
                    if now.connection().answers() && !was.connection().answers() {
                        break true;
                    }
                }
                changed = heard.changed() => {
                    let Ok(()) = changed else { return };
                    break heard.borrow_and_update().as_ref() != given.as_ref();
                }
                _ = AGAIN.notified() => break true,
            }
        };
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Clone, Copy, PartialEq, Eq)]
enum Permission {
    Prompt,
    Denied,
    Granted,
}

/// Whether this phone may show notifications, asking its person if they haven't said.
#[cfg(any(target_os = "android", target_os = "ios"))]
async fn allowed() -> Result<bool, String> {
    let asked = |error: String| format!("This phone wasn't asked to show notifications: {error}");
    match platform::permission_state().await.map_err(&asked)? {
        Permission::Granted => Ok(true),
        Permission::Denied => Ok(false),
        Permission::Prompt => Ok(platform::request_permission().await.map_err(&asked)? == Permission::Granted),
    }
}

/// Gives the network the token this phone's push service reaches it by, with the key what it's sent is encrypted to,
/// and its X-Wing key where what shows a notification opens X-Wing (an iPhone's notification extension does with
/// CryptoKit's, from iOS 26), and says which token that was.
#[cfg(any(target_os = "android", target_os = "ios"))]
async fn register(client: &Client) -> Result<String, String> {
    let via = if cfg!(target_os = "ios") { "apns" } else { "fcm" };
    #[cfg(target_os = "ios")]
    let opens_x_wing = objc2::available!(ios = 26.0);
    #[cfg(target_os = "android")]
    let opens_x_wing = true;
    let token = platform::push_token().await?;
    let key = cipher::notifications(client.device_key());
    let mut arguments = json!({"via": via, "token": token, "key": key.public().to_string()});
    if opens_x_wing {
        arguments["x_wing"] = json!(cipher::x_wing(&key));
    }
    let register = json!({"name": "notifications_register", "arguments": arguments});
    let response = client.request("tools/call", register).await.map_err(|error| format!("{error:#}"))?;
    if response["isError"] == true {
        return Err(response["content"][0]["text"].as_str().unwrap_or("The network didn't take it.").to_owned());
    }
    Ok(token)
}

/// Registers what runs when a notification is tapped on a phone, called with its `app` payload (`<app>[/<page>]`).
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn on_tap(handler: impl Fn(String) + Send + Sync + 'static) {
    platform::on_tap(handler);
}

#[cfg(target_os = "ios")]
mod platform {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{LazyLock, Mutex, OnceLock};

    use objc2::runtime::{AnyClass, NSObjectProtocol};
    use objc2::{ClassType, define_class, msg_send};
    use objc2_foundation::{NSObject, NSString};
    use tokio::sync::oneshot;

    use super::Permission;

    static NEXT: AtomicU64 = AtomicU64::new(1);
    static PERMISSIONS: LazyLock<Mutex<HashMap<u64, oneshot::Sender<Result<Permission, String>>>>> = LazyLock::new(Default::default);
    static TOKENS: LazyLock<Mutex<HashMap<u64, oneshot::Sender<Result<String, String>>>>> = LazyLock::new(Default::default);
    static ON_TAP: OnceLock<Box<dyn Fn(String) + Send + Sync>> = OnceLock::new();
    static PENDING_TAP: LazyLock<Mutex<Option<String>>> = LazyLock::new(Default::default);

    define_class!(
        // SAFETY: NSObject has no subclassing requirements and OneNotificationsBridge has no Drop.
        #[unsafe(super(NSObject))]
        #[name = "OneNotificationsBridge"]
        struct OneNotificationsBridge;

        unsafe impl NSObjectProtocol for OneNotificationsBridge {}

        impl OneNotificationsBridge {
            #[unsafe(method(permissionResult:state:))]
            fn permission_result(id: u64, state: i32) {
                let result = match state {
                    0 => Ok(Permission::Prompt),
                    1 => Ok(Permission::Denied),
                    2 => Ok(Permission::Granted),
                    _ => Err("iOS refused to say whether notifications are allowed".to_owned()),
                };
                if let Some(tx) = PERMISSIONS.lock().expect("nothing panics holding it").remove(&id) {
                    let _ = tx.send(result);
                }
            }

            #[unsafe(method(tokenResult:token:error:))]
            fn token_result(id: u64, token: *const NSString, error: *const NSString) {
                let result = if !token.is_null() {
                    Ok(unsafe { &*token }.to_string())
                } else if !error.is_null() {
                    Err(unsafe { &*error }.to_string())
                } else {
                    Err("APNs gave no device token".to_owned())
                };
                if let Some(tx) = TOKENS.lock().expect("nothing panics holding it").remove(&id) {
                    let _ = tx.send(result);
                }
            }

            #[unsafe(method(token:))]
            fn heard_token(token: &NSString) {
                super::token(token.to_string());
            }

            #[unsafe(method(tapped:))]
            fn heard_tap(app: &NSString) {
                let app = app.to_string();
                if app.is_empty() {
                    return;
                }
                if let Some(handler) = ON_TAP.get() {
                    handler(app);
                } else {
                    *PENDING_TAP.lock().expect("nothing panics holding it") = Some(app);
                }
            }
        }
    );

    fn ensure_registered() {
        let _ = OneNotificationsBridge::class();
    }

    pub(super) fn on_tap(handler: impl Fn(String) + Send + Sync + 'static) {
        ensure_registered();
        let _ = ON_TAP.set(Box::new(handler));
        if let Some(app) = PENDING_TAP.lock().expect("nothing panics holding it").take()
            && let Some(handler) = ON_TAP.get()
        {
            handler(app);
        }
    }

    fn host() -> Result<&'static AnyClass, String> {
        ensure_registered();
        AnyClass::get(c"OneNotifications").ok_or_else(|| "OneNotifications isn't in this app".to_owned())
    }

    pub(super) async fn permission_state() -> Result<Permission, String> {
        let host = host()?;
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        PERMISSIONS.lock().expect("nothing panics holding it").insert(id, tx);
        unsafe { let _: () = msg_send![host, permissionState: id]; }
        rx.await.map_err(|_| "iOS didn't answer permissionState".to_owned())?
    }

    pub(super) async fn request_permission() -> Result<Permission, String> {
        let host = host()?;
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        PERMISSIONS.lock().expect("nothing panics holding it").insert(id, tx);
        unsafe { let _: () = msg_send![host, requestPermission: id]; }
        rx.await.map_err(|_| "iOS didn't answer requestPermission".to_owned())?
    }

    pub(super) async fn push_token() -> Result<String, String> {
        let host = host()?;
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        TOKENS.lock().expect("nothing panics holding it").insert(id, tx);
        unsafe { let _: () = msg_send![host, registerForPush: id]; }
        rx.await.map_err(|_| "iOS didn't answer registerForPush".to_owned())?
    }
}

#[cfg(target_os = "android")]
mod platform {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{LazyLock, Mutex, OnceLock};

    use jni::JNIEnv;
    use jni::objects::{JClass, JObject, JString, JValue};
    use tokio::sync::oneshot;

    use super::Permission;

    static NEXT: AtomicU64 = AtomicU64::new(1);
    static PERMISSIONS: LazyLock<Mutex<HashMap<u64, oneshot::Sender<Permission>>>> = LazyLock::new(Default::default);
    static TOKENS: LazyLock<Mutex<HashMap<u64, oneshot::Sender<Result<String, String>>>>> = LazyLock::new(Default::default);
    static ON_TAP: OnceLock<Box<dyn Fn(String) + Send + Sync>> = OnceLock::new();
    static PENDING_TAP: LazyLock<Mutex<Option<String>>> = LazyLock::new(Default::default);

    pub(super) fn on_tap(handler: impl Fn(String) + Send + Sync + 'static) {
        let _ = ON_TAP.set(Box::new(handler));
        if let Some(app) = PENDING_TAP.lock().expect("nothing panics holding it").take()
            && let Some(handler) = ON_TAP.get()
        {
            handler(app);
        }
    }

    fn class<'a>(env: &mut JNIEnv<'a>, context: &JObject<'a>) -> Result<JClass<'a>, String> {
        let loader = env.call_method(context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
            .and_then(|value| value.l())
            .map_err(|error| error.to_string())?;
        let name = env.new_string("app.theone.client.Notifications").map_err(|error| error.to_string())?;
        let loaded = env.call_method(loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;", &[JValue::Object(&name)])
            .and_then(|value| value.l())
            .map_err(|error| error.to_string())?;
        Ok(JClass::from(loaded))
    }

    pub(super) async fn permission_state() -> Result<Permission, String> {
        let (vm, context) = client::android_context();
        let vm = unsafe { jni::JavaVM::from_raw(vm.cast()) }.map_err(|error| error.to_string())?;
        let mut env = vm.attach_current_thread().map_err(|error| error.to_string())?;
        let context = unsafe { JObject::from_raw(context.cast()) };
        let notifications = class(&mut env, &context)?;
        let state = env
            .call_static_method(notifications, "permissionState", "(Landroid/content/Context;)I", &[JValue::Object(&context)])
            .and_then(|value| value.i())
            .map_err(|error| error.to_string())?;
        std::mem::forget(context);
        Ok(match state {
            2 => Permission::Granted,
            1 => Permission::Denied,
            _ => Permission::Prompt,
        })
    }

    pub(super) async fn request_permission() -> Result<Permission, String> {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        PERMISSIONS.lock().expect("nothing panics holding it").insert(id, tx);
        {
            let (vm, context) = client::android_context();
            let vm = unsafe { jni::JavaVM::from_raw(vm.cast()) }.map_err(|error| error.to_string())?;
            let mut env = vm.attach_current_thread().map_err(|error| error.to_string())?;
            let context = unsafe { JObject::from_raw(context.cast()) };
            let notifications = class(&mut env, &context)?;
            let called = env.call_static_method(notifications, "requestPermission", "(J)V", &[JValue::Long(id as i64)]);
            std::mem::forget(context);
            if let Err(error) = called {
                PERMISSIONS.lock().expect("nothing panics holding it").remove(&id);
                return Err(error.to_string());
            }
        }
        rx.await.map_err(|_| "Android didn't answer requestPermission".to_owned())
    }

    pub(super) async fn push_token() -> Result<String, String> {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        TOKENS.lock().expect("nothing panics holding it").insert(id, tx);
        {
            let (vm, context) = client::android_context();
            let vm = unsafe { jni::JavaVM::from_raw(vm.cast()) }.map_err(|error| error.to_string())?;
            let mut env = vm.attach_current_thread().map_err(|error| error.to_string())?;
            let context = unsafe { JObject::from_raw(context.cast()) };
            let notifications = class(&mut env, &context)?;
            let called = env.call_static_method(notifications, "getToken", "(J)V", &[JValue::Long(id as i64)]);
            std::mem::forget(context);
            if let Err(error) = called {
                TOKENS.lock().expect("nothing panics holding it").remove(&id);
                return Err(error.to_string());
            }
        }
        rx.await.map_err(|_| "Android didn't answer getToken".to_owned())?
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_app_theone_client_Notifications_permissionResult(
        _env: JNIEnv<'_>,
        _class: JClass<'_>,
        id: jni::sys::jlong,
        granted: jni::sys::jboolean,
    ) {
        let state = if granted != 0 { Permission::Granted } else { Permission::Denied };
        if let Some(tx) = PERMISSIONS.lock().expect("nothing panics holding it").remove(&(id as u64)) {
            let _ = tx.send(state);
        }
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_app_theone_client_Notifications_tokenResult<'local>(
        mut env: JNIEnv<'local>,
        _class: JClass<'local>,
        id: jni::sys::jlong,
        token: JString<'local>,
        error: JString<'local>,
    ) {
        let result = if !token.is_null() {
            env.get_string(&token).map(String::from).map_err(|error| error.to_string())
        } else if !error.is_null() {
            Err(env.get_string(&error).map(String::from).unwrap_or_else(|_| "FCM gave no token".to_owned()))
        } else {
            Err("FCM gave no token".to_owned())
        };
        if let Some(tx) = TOKENS.lock().expect("nothing panics holding it").remove(&(id as u64)) {
            let _ = tx.send(result);
        }
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_app_theone_client_Notifications_token<'local>(
        mut env: JNIEnv<'local>,
        _class: JClass<'local>,
        token: JString<'local>,
    ) {
        if let Ok(token) = env.get_string(&token).map(String::from) {
            super::token(token);
        }
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_app_theone_client_Notifications_tapped<'local>(
        mut env: JNIEnv<'local>,
        _class: JClass<'local>,
        app: JString<'local>,
    ) {
        let Ok(app) = env.get_string(&app).map(String::from) else { return };
        if app.is_empty() {
            return;
        }
        if let Some(handler) = ON_TAP.get() {
            handler(app);
        } else {
            *PENDING_TAP.lock().expect("nothing panics holding it") = Some(app);
        }
    }
}

/// A notification sent to the device whose home is `home`, opened with its key there: `{title, text, app}`. It's
/// for what shows a notification on a phone, which may run while the app doesn't.
pub fn notification(home: &Path, sealed: &[u8]) -> anyhow::Result<Value> {
    let device = client::key(home)?;
    Ok(serde_json::from_slice(&cipher::open_notification(&device, sealed)?)?)
}

/// Opens a notification for Android's messaging service (`clients/app/gen/android/.../Notifications.kt`), which may run while the
/// app doesn't: `sealed` is what FCM carried, base64, and `home` the app's folder, whose key opens it. Gives its JSON,
/// or null if it doesn't open.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_theone_client_Notifications_open<'local>(
    mut env: jni::JNIEnv<'local>,
    _class: jni::objects::JClass<'local>,
    home: jni::objects::JString<'local>,
    sealed: jni::objects::JString<'local>,
) -> jni::sys::jstring {
    let mut opened = || -> anyhow::Result<String> {
        let home: String = env.get_string(&home)?.into();
        let sealed: String = env.get_string(&sealed)?.into();
        let sealed = data_encoding::BASE64.decode(sealed.as_bytes())?;
        Ok(notification(Path::new(&home), &sealed)?.to_string())
    };
    let opened = opened();
    match opened {
        Ok(string) => env.new_string(string).map(|string| string.into_raw()).unwrap_or(std::ptr::null_mut()),
        Err(error) => {
            eprintln!("a notification didn't open: {error:#}");
            std::ptr::null_mut()
        }
    }
}
