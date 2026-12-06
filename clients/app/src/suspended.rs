//! When this program last couldn't run: its device went to sleep, or its system suspended it in the background. Heard
//! from each OS's own notice — macOS `NSWorkspaceWillSleepNotification` / `NSWorkspaceDidWakeNotification`, iOS
//! `UIApplicationDidEnterBackgroundNotification` / `UIApplicationWillEnterForegroundNotification`, Windows
//! `WM_POWERBROADCAST` (`PBT_APMSUSPEND` / `PBT_APMRESUMEAUTOMATIC`), Linux logind `PrepareForSleep` over the system
//! D-Bus, and Android's `Activity.onStop` / `onStart` (`MainActivity`). A time measured across sleep or suspension (an
//! app's open or a spinner) counts it, so it isn't told: `within`.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Whether the device is currently asleep or the app is suspended in the background.
static ASLEEP: AtomicBool = AtomicBool::new(false);
/// When it last came back, in milliseconds since 1970, or 0.
static CAME_BACK: AtomicU64 = AtomicU64::new(0);

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |now| now.as_millis() as u64)
}

/// Records that the device is going to sleep or the app is entering the background.
pub(crate) fn slept() {
    ASLEEP.store(true, Ordering::Relaxed);
}

/// Records that the device just woke from sleep or the app returned to the foreground.
pub(crate) fn woke() {
    ASLEEP.store(false, Ordering::Relaxed);
    CAME_BACK.store(now(), Ordering::Relaxed);
}

/// Whether the program is stopped now or came back within the last `ms` milliseconds.
pub(crate) fn within(ms: u64) -> bool {
    if ASLEEP.load(Ordering::Relaxed) {
        return true;
    }
    let came_back = CAME_BACK.load(Ordering::Relaxed);
    came_back > 0 && now().saturating_sub(came_back) <= ms
}

/// Subscribes to the OS's sleep/wake or background/foreground notices.
#[cfg(target_os = "macos")]
pub(crate) fn watch() {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, NSObject};
    use objc2::{ClassType, define_class, msg_send, sel};
    use objc2_app_kit::{NSWorkspace, NSWorkspaceDidWakeNotification, NSWorkspaceWillSleepNotification};

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "OneSleepObserver"]
        struct Observer;

        impl Observer {
            #[unsafe(method(willSleep:))]
            fn will_sleep(&self, _notification: &AnyObject) {
                slept();
            }

            #[unsafe(method(didWake:))]
            fn did_wake(&self, _notification: &AnyObject) {
                woke();
            }
        }
    );

    let observer: Retained<Observer> = unsafe { msg_send![Observer::class(), new] };
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    unsafe {
        center.addObserver_selector_name_object(
            observer.as_ref(),
            sel!(willSleep:),
            Some(NSWorkspaceWillSleepNotification),
            None,
        );
        center.addObserver_selector_name_object(
            observer.as_ref(),
            sel!(didWake:),
            Some(NSWorkspaceDidWakeNotification),
            None,
        );
    }
    std::mem::forget(observer);
}

/// Subscribes to iOS background/foreground notifications on `NSNotificationCenter.defaultCenter`.
#[cfg(target_os = "ios")]
pub(crate) fn watch() {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, NSObject};
    use objc2::{ClassType, define_class, msg_send, sel};
    use objc2_foundation::NSNotificationCenter;
    use objc2_ui_kit::{UIApplicationDidEnterBackgroundNotification, UIApplicationWillEnterForegroundNotification};

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "OneSleepObserver"]
        struct Observer;

        impl Observer {
            #[unsafe(method(didEnterBackground:))]
            fn did_enter_background(&self, _notification: &AnyObject) {
                slept();
            }

            #[unsafe(method(willEnterForeground:))]
            fn will_enter_foreground(&self, _notification: &AnyObject) {
                woke();
            }
        }
    );

    let observer: Retained<Observer> = unsafe { msg_send![Observer::class(), new] };
    let center = NSNotificationCenter::defaultCenter();
    unsafe {
        center.addObserver_selector_name_object(
            observer.as_ref(),
            sel!(didEnterBackground:),
            Some(UIApplicationDidEnterBackgroundNotification),
            None,
        );
        center.addObserver_selector_name_object(
            observer.as_ref(),
            sel!(willEnterForeground:),
            Some(UIApplicationWillEnterForegroundNotification),
            None,
        );
    }
    std::mem::forget(observer);
}

/// Maps a `WM_POWERBROADCAST` `wParam` to `Some(true)` on suspend, `Some(false)` on resume, or `None`.
#[cfg(windows)]
pub(crate) fn power_broadcast(wparam: usize) -> Option<bool> {
    use windows::Win32::UI::WindowsAndMessaging::{PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMESUSPEND, PBT_APMSUSPEND};
    match wparam as u32 {
        PBT_APMSUSPEND => Some(true),
        PBT_APMRESUMEAUTOMATIC | PBT_APMRESUMESUSPEND => Some(false),
        _ => None,
    }
}

/// Listens for `WM_POWERBROADCAST` on a hidden top-level window, blocking in `GetMessageW` with no timer.
#[cfg(windows)]
pub(crate) fn watch() {
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, MSG, RegisterClassW, TranslateMessage,
        WINDOW_EX_STYLE, WM_POWERBROADCAST, WNDCLASSW, WS_OVERLAPPED,
    };
    use windows::core::w;

    unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if msg == WM_POWERBROADCAST {
            match power_broadcast(wparam.0) {
                Some(true) => slept(),
                Some(false) => woke(),
                None => {}
            }
        }
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }

    let _ = std::thread::Builder::new().name("power-events".into()).spawn(|| unsafe {
        let class = w!("OnePowerEvents");
        let wc = WNDCLASSW { lpfnWndProc: Some(wnd_proc), lpszClassName: class, ..Default::default() };
        RegisterClassW(&wc);
        // Top-level hidden window (not HWND_MESSAGE, which does not receive broadcast messages like WM_POWERBROADCAST).
        if let Err(error) = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class,
            w!(""),
            WS_OVERLAPPED,
            0,
            0,
            0,
            0,
            None,
            None,
            None,
            None,
        ) {
            eprintln!("sleep/wake notices from Windows aren't heard: {error}");
            return;
        }
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    });
}

/// Listens for systemd-logind `PrepareForSleep(b)` signals on the system D-Bus, with no polling timer.
#[cfg(target_os = "linux")]
pub(crate) fn watch() {
    crate::spawn(async {
        if let Err(error) = watch_logind().await {
            eprintln!("sleep/wake notices from logind aren't heard: {error}");
        }
    });
}

#[cfg(target_os = "linux")]
async fn watch_logind() -> zbus::Result<()> {
    let connection = zbus::Connection::system().await?;
    watch_connection(&connection).await
}

#[cfg(target_os = "linux")]
pub(crate) async fn watch_connection(connection: &zbus::Connection) -> zbus::Result<()> {
    use futures_util::StreamExt;
    let rule = zbus::MatchRule::builder()
        .msg_type(zbus::message::Type::Signal)
        .interface("org.freedesktop.login1.Manager")?
        .member("PrepareForSleep")?
        .build();
    let mut stream = zbus::MessageStream::for_match_rule(rule, connection, None).await?;
    while let Some(msg) = stream.next().await {
        if let Ok(msg) = msg
            && let Ok(sleeping) = msg.body().deserialize::<bool>()
        {
            if sleeping {
                slept();
            } else {
                woke();
            }
        }
    }
    Ok(())
}

/// Android drives sleep/wake from `MainActivity.onStop` / `onStart` (`Java_app_theone_client_MainActivity_visible`).
#[cfg(target_os = "android")]
pub(crate) fn watch() {}

#[cfg(target_os = "android")]
pub(crate) fn android_visible(on_screen: bool) {
    if on_screen {
        // Ignore the initial `onStart` at app launch so opening timings aren't discarded.
        if ASLEEP.load(Ordering::Relaxed) {
            woke();
        }
    } else {
        slept();
    }
}
