//! Android host JNI bridge: `MainActivity` starts the Rust native shell directly (no Tauri, no WebView),
//! forwards deep links, notification taps, and foreground/background visibility, and handles URLs, files,
//! theme bars, and Android Settings.

use std::path::{Path, PathBuf};
use std::sync::Once;
use std::time::Instant;

use jni::JNIEnv;
use jni::objects::{JClass, JObject, JString, JValue};

use crate::Theme;

static BOOTED: Once = Once::new();

fn activity_class<'a>(env: &mut JNIEnv<'a>, context: &JObject<'a>) -> Result<JClass<'a>, String> {
    let loader = env
        .call_method(context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .and_then(|value| value.l())
        .map_err(|error| error.to_string())?;
    let name = env.new_string("app.theone.client.MainActivity").map_err(|error| error.to_string())?;
    let loaded = env
        .call_method(loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;", &[JValue::Object(&name)])
        .and_then(|value| value.l())
        .map_err(|error| error.to_string())?;
    Ok(JClass::from(loaded))
}

fn call_string_method(method: &str, arg: Option<&str>) -> Result<(), String> {
    let (vm, context) = ::client::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(vm.cast()) }.map_err(|error| error.to_string())?;
    let mut env = vm.attach_current_thread().map_err(|error| error.to_string())?;
    let context = unsafe { JObject::from_raw(context.cast()) };
    let cls = activity_class(&mut env, &context)?;
    let arg_obj = match arg {
        Some(text) => JObject::from(env.new_string(text).map_err(|error| error.to_string())?),
        None => JObject::null(),
    };
    let result = env
        .call_static_method(cls, method, "(Ljava/lang/String;)V", &[JValue::Object(&arg_obj)])
        .map(|_| ())
        .map_err(|error| error.to_string());
    std::mem::forget(context);
    result
}

pub(super) fn open_url(url: &str) -> Result<(), String> {
    call_string_method("openUrl", Some(url))
}

pub(super) fn open_file(path: &Path) -> Result<(), String> {
    call_string_method("openFile", Some(&path.to_string_lossy()))
}

pub(super) fn open_settings(which: &str) -> Result<(), String> {
    if which == "app" || which == "accessibility" {
        call_string_method("openSettings", Some(which))
    } else {
        Err("This device has no Settings to open here.".to_owned())
    }
}

pub(super) fn theme(theme: Option<Theme>) {
    let name = match theme {
        Some(Theme::Light) => Some("light"),
        Some(Theme::Dark) => Some("dark"),
        None => None,
    };
    if let Err(error) = call_string_method("setTheme", name) {
        eprintln!("Android theme didn't update: {error}");
    }
}

/// Starts the native shell from `MainActivity.onCreate`, after `NativeHost.attach`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_theone_client_MainActivity_start<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    context: JObject<'local>,
    home: JString<'local>,
    link: JString<'local>,
    tap: JString<'local>,
) {
    let started = Instant::now();
    let home = match crate::session::attach_android(&mut env, &context, &home) {
        Ok(home) => home,
        Err(error) => return eprintln!("Android context didn't attach: {error:#}"),
    };
    let link = (!link.is_null()).then(|| env.get_string(&link).ok().map(String::from)).flatten();
    let tap = (!tap.is_null()).then(|| env.get_string(&tap).ok().map(String::from)).flatten();
    let initial = tap.filter(|app| !app.is_empty()).or_else(|| link.and_then(|url| super::incoming_url(&url)));

    let mut first = false;
    BOOTED.call_once(|| {
        first = true;
        super::boot(PathBuf::from(&home), initial.clone(), started);
        eprintln!("the native shell started {} ms after MainActivity.start", started.elapsed().as_millis());
    });
    if !first {
        // Activity was recreated in an existing process: reopen the root window on the new activity.
        super::reload_native();
        if let Some(link) = initial {
            super::open_link(link);
        }
    }
}

/// Delivers a deep link or App Link from `MainActivity.onNewIntent`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_theone_client_MainActivity_openLink<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    url: JString<'local>,
) {
    if let Ok(url) = env.get_string(&url).map(String::from) {
        super::again(Some(url));
    }
}

/// Delivers a notification tap's `app` extra from `MainActivity.onNewIntent`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_theone_client_MainActivity_tapped<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    app: JString<'local>,
) {
    if let Ok(app) = env.get_string(&app).map(String::from) {
        super::open_link(app);
    }
}

/// Tracks whether the activity is on screen (`onStart` / `onStop`), updating sleep detection, visibility, reconnect, and updates.
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_theone_client_MainActivity_visible(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    on_screen: jni::sys::jboolean,
) {
    let visible = on_screen != 0;
    crate::suspended::android_visible(visible);
    if let Some(native) = renderer::platform::Native::started() {
        native.run(move |windows| windows.background(!visible));
    }
    super::background(!visible);
}
