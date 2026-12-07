//! iOS host entry point: owns `tao`'s `EventLoop` directly (no Tauri, no WKWebView), installs `OneNotifications`
//! before `UIApplicationMain`, attaches `renderer::platform::ios`, and boots straight into the native shell.

use std::path::{Path, PathBuf};
use std::time::Instant;

use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, NSObjectProtocol};
use objc2::{ClassType, MainThreadMarker, define_class, msg_send};
use objc2_foundation::{NSBundle, NSDictionary, NSFileManager, NSObject, NSSearchPathDirectory, NSSearchPathDomainMask, NSString, NSURL};
use objc2_ui_kit::UIApplication;
use tao::event::{Event, StartCause};
use tao::event_loop::{ControlFlow, EventLoopBuilder};

use crate::Theme;

define_class!(
    // SAFETY: NSObject has no subclassing requirements and OnePhoneBridge has no Drop.
    #[unsafe(super(NSObject))]
    #[name = "OnePhoneBridge"]
    struct OnePhoneBridge;

    unsafe impl NSObjectProtocol for OnePhoneBridge {}

    impl OnePhoneBridge {
        #[unsafe(method(openedUrl:))]
        fn opened_url(url: &NSString) {
            super::again(Some(url.to_string()));
        }
    }
);

/// Resolves the iOS client home folder, migrating from Application Support to the App Group container if available.
fn home() -> anyhow::Result<PathBuf> {
    let files = NSFileManager::defaultManager();
    let urls = files.URLsForDirectory_inDomains(NSSearchPathDirectory::ApplicationSupportDirectory, NSSearchPathDomainMask::UserDomainMask);
    let own = urls
        .firstObject()
        .and_then(|url| url.path())
        .map(|path| PathBuf::from(path.to_string()))
        .ok_or_else(|| anyhow::anyhow!("iOS gave no Application Support directory"))?;
    let group = NSBundle::mainBundle()
        .bundleIdentifier()
        .map(|id| NSString::from_str(&format!("group.{id}")))
        .and_then(|id| files.containerURLForSecurityApplicationGroupIdentifier(&id))
        .and_then(|url| url.path())
        .map(|path| PathBuf::from(path.to_string()));
    crate::phone::home(&own, group.as_deref())
}

pub(super) fn open_url(url: &str) -> Result<(), String> {
    let url = url.to_owned();
    let open = move || {
        let Some(main) = MainThreadMarker::new() else { return };
        let ns_str = NSString::from_str(&url);
        let Some(ns_url) = NSURL::URLWithString(&ns_str) else { return };
        let app = UIApplication::sharedApplication(main);
        let options: Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::new();
        unsafe {
            let _: () = msg_send![&app, openURL: &*ns_url, options: &*options, completionHandler: std::ptr::null::<AnyObject>()];
        }
    };
    if MainThreadMarker::new().is_some() {
        open();
    } else {
        DispatchQueue::main().exec_async(open);
    }
    Ok(())
}

pub(super) fn open_file(path: &Path) -> Result<(), String> {
    let cls = AnyClass::get(c"OneNotifications").ok_or_else(|| "OneNotifications isn't in this app".to_owned())?;
    let path = NSString::from_str(&path.to_string_lossy());
    let ok: bool = unsafe { msg_send![cls, openFile: &*path] };
    if ok { Ok(()) } else { Err("iOS didn't open the file".to_owned()) }
}

pub(super) fn open_settings(which: &str) -> Result<(), String> {
    if which == "app" {
        open_url("app-settings:")
    } else {
        Err("This device has no Settings to open here.".to_owned())
    }
}

pub(super) fn theme(_: Option<Theme>) {
    // Each iOS UIWindow applies `overrideUserInterfaceStyle` from `screen.theme` in `renderer::platform::ios`.
}

fn install_notifications() {
    let _ = OnePhoneBridge::class();
    if let Some(cls) = AnyClass::get(c"OneNotifications") {
        unsafe { let _: () = msg_send![cls, install]; }
    }
}

fn take_pending_url() -> Option<String> {
    let cls = AnyClass::get(c"OneNotifications")?;
    let value: Option<Retained<NSString>> = unsafe { msg_send![cls, takePendingUrl] };
    value.map(|s| s.to_string())
}

pub(super) fn take_pending_tap() -> Option<String> {
    let cls = AnyClass::get(c"OneNotifications")?;
    let value: Option<Retained<NSString>> = unsafe { msg_send![cls, takePendingTap] };
    value.map(|s| s.to_string())
}

/// Entry point called from `clients/app/gen/apple/Sources/app/main.mm`.
#[unsafe(no_mangle)]
pub extern "C" fn start_app() {
    let started = Instant::now();
    crate::charger::register();
    crate::exited::subscribe();

    let event_loop = EventLoopBuilder::<()>::with_user_event().build();
    // Install APNs / UNUserNotificationCenterDelegate / cold-launch scene hooks right after tao registers
    // `AppDelegate` and `TaoSceneDelegate` in `EventLoopBuilder::build()`, before `UIApplicationMain` runs.
    install_notifications();

    let proxy = event_loop.create_proxy();
    renderer::platform::ios::attach(move || {
        let _ = proxy.send_event(());
    });

    let mut booted = false;
    event_loop.run(move |event, target, control_flow| {
        *control_flow = ControlFlow::Wait;
        match &event {
            Event::NewEvents(StartCause::Init) if !booted => {
                booted = true;
                let initial_link = take_pending_tap()
                    .or_else(|| take_pending_url().and_then(|url| super::incoming_url(&url)));
                match home() {
                    Ok(home) => {
                        super::boot(home, initial_link, started);
                        eprintln!("the native shell started {} ms after launch", started.elapsed().as_millis());
                    }
                    Err(error) => eprintln!("iOS app home failed: {error:#}"),
                }
                // Let `didFinishLaunchingWithOptions:` return before creating Metal / UIWindow on the first runloop turn.
                return;
            }
            Event::Opened { urls } => {
                for url in urls {
                    super::again(Some(url.to_string()));
                }
            }
            _ => {}
        }
        renderer::platform::ios::event(&event, target);
    });
}
