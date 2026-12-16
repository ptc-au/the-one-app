//! An iPhone's native windows: each a tao window, its UIWindow over the app's, in the event loop tao runs for the app
//! (Tauri's, which owns `UIApplicationMain`, so winit can't run beside it). Its root view is a `View`, whose layer is a
//! `CAMetalLayer` wgpu draws into. The app hands each of tao's events to `event`, on the main thread, which
//! runs the jobs sent to the windows' thread (`Native::run`), with tao's event loop at hand to open windows in, and
//! gives each window what tao says of it: a finger, its size and safe area, the app going to the background and back.
//! What tao doesn't say is heard on the view itself: the system going light or dark (`traitCollectionDidChange:`), and
//! the keyboard coming and going, which its page keeps clear of as it does the safe area. Typing goes through Flutter's
//! iOS text input plugin (`text_input.mm`), which the screen speaks Flutter's text input calls to, as on every platform,
//! and VoiceOver reads its semantic tree through AccessKit's iOS adapter (`a11y`).
//!
//! A finger is the pointer, as a phone's browser has it, taken as every phone's host takes one (`view::touch`): one
//! that comes in from the left edge drags the window across, the app's own showing under it, and closes it, as Back
//! does on Android.

mod a11y;

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, Once, OnceLock, mpsc};
use std::time::{Duration, Instant};

use dispatch2::{DispatchQueue, DispatchTime};
use objc2::rc::{Retained, autoreleasepool};
use std::ffi::{CStr, CString, c_char, c_void};

use objc2::runtime::{AnyClass, AnyObject, NSObjectProtocol};
use objc2::{ClassType, MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_core_foundation::{CGAffineTransform, CGSize};
use objc2_foundation::{NSNotification, NSNotificationCenter, NSObject, NSRunLoop, NSRunLoopCommonModes, NSString};
use objc2_quartz_core::{CACurrentMediaTime, CADisplayLink, CAFrameRateRange, CAMetalLayer, kCACornerCurveContinuous};
use objc2_ui_kit::{
    UIAccessibilityIsReduceMotionEnabled, UIAccessibilitySwitchControlStatusDidChangeNotification,
    UIAccessibilityVoiceOverStatusDidChangeNotification, UIApplication, UIApplicationDidBecomeActiveNotification,
    UIApplicationDidEnterBackgroundNotification, UIApplicationDidReceiveMemoryWarningNotification,
    UIApplicationState, UIApplicationWillEnterForegroundNotification, UIPasteboard,
    UIKeyboardDidChangeFrameNotification, UIKeyboardDidHideNotification, UITraitCollection, UITraitEnvironment,
    UIColor, UIGestureRecognizer, UIGestureRecognizerState, UIScreen, UIUserInterfaceStyle, UIView, UIViewAutoresizing, UIViewController, UIWindow, UIWindowLevelNormal,
};
use tao::event::{Event, TouchPhase, WindowEvent};
use tao::event_loop::EventLoopWindowTarget;
use tao::platform::ios::{WindowBuilderExtIOS, WindowExtIOS};

use super::{Input, Job, WindowId, WindowOptions, Windows, rail};
use crate::Appearance;
use crate::editing::{self, TextInput, TextInputClient};
use crate::geometry::{DevicePixels, Edges, Pixels, Point, Size, point};
use crate::view::touch::{Fingers, Phase};

/// Where a job is sent: the queue `event` runs, and what wakes tao's event loop to run it.
#[derive(Clone)]
pub struct Sender(mpsc::Sender<Job>);

impl Sender {
    pub fn send(&self, job: Job) -> Result<(), mpsc::SendError<Job>> {
        self.0.send(job)?;
        wake();
        Ok(())
    }
}

type Wake = Box<dyn Fn() + Send>;

static STARTED: OnceLock<Sender> = OnceLock::new();
static JOBS: Mutex<Option<mpsc::Receiver<Job>>> = Mutex::new(None);
static WAKE: Mutex<Option<Wake>> = Mutex::new(None);
/// Whether the system is dark, as the views last said, and whether that's changed since the windows were told.
static DARK: AtomicBool = AtomicBool::new(false);
static APPEARANCE_CHANGED: AtomicBool = AtomicBool::new(false);
/// Whether the app was active when last asked (`with_windows`): iOS launches it inactive, drawing before it shows it.
static ACTIVE: AtomicBool = AtomicBool::new(false);
/// Set on `UIApplicationDidEnterBackgroundNotification` and cleared on foreground/active.
static BACKGROUNDED: AtomicBool = AtomicBool::new(false);
static LIFECYCLE_OBSERVED: Once = Once::new();

/// How long after the app goes to the background iOS has taken the picture of its windows that the app switcher shows:
/// it takes it once `didEnterBackground` returns
/// (https://developer.apple.com/documentation/uikit/preparing-your-ui-to-run-in-the-background), and suspends the app
/// a few seconds later.
const SNAPSHOTTED: Duration = Duration::from_secs(1);

/// The windows' thread: the main thread, once the app has handed tao's event loop over (`attach`).
pub fn start() -> anyhow::Result<super::Native> {
    STARTED.get().cloned().map(super::Native).ok_or_else(|| anyhow::anyhow!("the app hasn't attached its native host"))
}

pub fn appearance() -> Appearance {
    if DARK.load(Ordering::Relaxed) { Appearance::Dark } else { Appearance::Light }
}

/// The text size its person chose, in Display & Brightness (Dynamic Type): its body text's, 17pt as it comes.
pub fn text_size() -> f32 {
    unsafe { device_text_size() as f32 }
}

/// Reduce Motion, in Accessibility's Motion.
pub fn reduced_motion() -> bool {
    UIAccessibilityIsReduceMotionEnabled()
}

/// The general pasteboard. An iPhone has no primary selection.
pub fn clipboard() -> Option<Box<dyn editing::Clipboard>> {
    Some(Box::new(Clipboard))
}

struct Clipboard;

impl editing::Clipboard for Clipboard {
    fn read(&mut self, primary: bool) -> Option<String> {
        if primary {
            return None;
        }
        unsafe { UIPasteboard::generalPasteboard().string() }.map(|text| text.to_string())
    }

    fn write(&mut self, primary: bool, text: &str) {
        if !primary {
            unsafe { UIPasteboard::generalPasteboard().setString(Some(&NSString::from_str(text))) };
        }
    }
}

/// The app's event loop is tao's, and `wake` has it deliver an event soon, on the main thread, which the app hands to
/// `event`: native windows can open from now on.
pub fn attach(wake: impl Fn() + Send + 'static) {
    if MainThreadMarker::new().is_some() {
        let traits = unsafe { UITraitCollection::currentTraitCollection() };
        DARK.store(dark(&traits), Ordering::Relaxed);
    }
    *WAKE.lock().expect("nothing panics holding it") = Some(Box::new(wake));
    if STARTED.get().is_some() {
        return;
    }
    let (jobs, queue) = mpsc::channel::<Job>();
    *JOBS.lock().expect("nothing panics holding it") = Some(queue);
    let _ = STARTED.set(Sender(jobs));
}

fn wake() {
    if let Some(wake) = WAKE.lock().expect("nothing panics holding it").as_ref() {
        wake();
    }
}

fn dark(traits: &UITraitCollection) -> bool {
    (unsafe { traits.userInterfaceStyle() }) == UIUserInterfaceStyle::Dark
}

type Build<'a> = dyn Fn(tao::window::WindowBuilder) -> Result<tao::window::Window, tao::error::OsError> + 'a;

thread_local! {
    /// Every window, made the first time a job comes, on the main thread.
    static WINDOWS: RefCell<Option<Windows>> = const { RefCell::new(None) };
    /// What opens a tao window, while `event` has tao's event loop at hand.
    static BUILD: Cell<Option<*const Build<'static>>> = const { Cell::new(None) };
    /// Each window's id by its tao window's, and by its view.
    static IDS: RefCell<HashMap<tao::window::WindowId, WindowId>> = RefCell::new(HashMap::new());
    static VIEWS: RefCell<HashMap<usize, WindowId>> = RefCell::new(HashMap::new());
    /// Where UIKit predicts the finger down is going, as its last move came (`Predictor`).
    static PREDICTED: Cell<Option<Point<f32>>> = const { Cell::new(None) };
    /// When UIKit says the finger's latest touch happened (`UITouch.timestamp`, on `CACurrentMediaTime`'s clock), for
    /// the touch tao tells next, which says nothing of when.
    static TOUCHED: Cell<Option<f64>> = const { Cell::new(None) };
    /// What each window's text input plugin said, until the windows hear it: it can say it while they're in use.
    static SAID: RefCell<Vec<(WindowId, TextInputClient)>> = const { RefCell::new(Vec::new()) };
    /// Each window whose status bar was tapped, until the windows hear it (`device.mm`).
    static TAPPED: RefCell<Vec<WindowId>> = const { RefCell::new(Vec::new()) };
    /// What each window's picker chose, for which node, until the windows hear it (`device.mm`).
    static PICKED: RefCell<Vec<(WindowId, crate::tree::Id, String)>> = const { RefCell::new(Vec::new()) };
    /// Each window that closed and is detached from UIKit as the next turn of the run loop starts (`detach_closed`).
    static CLOSED: RefCell<Vec<Retained<UIWindow>>> = const { RefCell::new(Vec::new()) };
    /// The display link, once a frame's been wanted, and when the frame begun at its last tick shows.
    static LINK: RefCell<Option<Retained<CADisplayLink>>> = const { RefCell::new(None) };
    static FRAMED: Cell<Option<Instant>> = const { Cell::new(None) };
    /// The display's interval for the frame its link last said, which ProMotion changes (8.3 ms at 120 Hz).
    static REFRESH: Cell<Option<Duration>> = const { Cell::new(None) };
}

/// One of tao's events, on the main thread: the jobs waiting run, and a native window hears what's said of it. →
/// whether it was one of theirs, which no one else need hear.
pub fn event<T>(event: &Event<'_, T>, target: &EventLoopWindowTarget<T>) -> bool {
    let build = |builder: tao::window::WindowBuilder| builder.build(target);
    let build: &Build<'_> = &build;
    // Only while this call runs, which is as long as `build` lives.
    BUILD.with(|slot| slot.set(Some(unsafe { std::mem::transmute::<*const Build<'_>, *const Build<'static>>(build) })));
    let ours = handle(event);
    BUILD.with(|slot| slot.set(None));
    ours
}

fn handle<T>(event: &Event<'_, T>) -> bool {
    if matches!(event, Event::NewEvents(_)) {
        Display::detach_closed();
    }
    let jobs: Vec<Job> = JOBS.lock().expect("nothing panics holding it").as_ref().map(|queue| queue.try_iter().collect()).unwrap_or_default();
    let window = match event {
        Event::WindowEvent { window_id, event, .. } => IDS.with(|ids| ids.borrow().get(window_id).copied()).map(|id| (id, event)),
        _ => None,
    };
    let woken = matches!(event, Event::UserEvent(_));
    if jobs.is_empty() && window.is_none() && !woken {
        return false;
    }
    with_windows(|windows| {
        for job in jobs {
            job(windows);
        }
        if let Some((id, event)) = window {
            heard(windows, id, event);
        }
    });
    window.is_some()
}

/// Window `id` heard `event` from tao.
fn heard(windows: &mut Windows, id: WindowId, event: &WindowEvent<'_>) {
    // How long ago the device says a touch happened, which how fast it went is worked out from.
    let ago = matches!(event, WindowEvent::Touch(_)).then(|| TOUCHED.take()).flatten().map(|stamp| ((CACurrentMediaTime() - stamp) * 1000.0).max(0.0));
    if let WindowEvent::Touch(touch) = event
        && let Some(window) = windows.windows.get(&id)
    {
        let at = touch.location.to_logical::<f32>(window.parts[0].native.scale() as f64);
        let phase = match touch.phase {
            TouchPhase::Started => Phase::Down,
            TouchPhase::Moved => Phase::Moved,
            TouchPhase::Ended => Phase::Up,
            _ => Phase::Cancelled,
        };
        windows.touch(id, touch.id, point(at.x, at.y), phase, ago, Fingers::PHONE);
        // What's dragged is drawn where UIKit predicts the finger is going, so it keeps up with it.
        if let Some(ahead) = PREDICTED.take().filter(|_| phase == Phase::Moved) {
            windows.input(id, 0, Input::Predicted(ahead));
        }
        return;
    }
    let Some(window) = windows.windows.get_mut(&id) else { return };
    window.dirty = true;
    let Ok(screen) = &mut window.screen else { return };
    match event {
        // The app going to the background leaves its windows as they are, the keyboard with what had it, as an
        // iPhone's own apps do: only in use no longer, as Android's window losing focus is.
        WindowEvent::Suspended => screen.activate(false),
        WindowEvent::Resumed => screen.activate(true),
        _ => {}
    }
    // Its frame is kept as the app goes to the background, which it shows as it opens again, as iOS's snapshot is.
    if matches!(event, WindowEvent::Suspended) {
        windows.keep_snapshot(id);
    }
}

/// Does `f` to the windows, made now if they aren't yet, draws what changed, and asks to be woken when the next timer
/// is due. A call that comes while the windows are in use (UIKit
/// calling back into a view as Rust changes it) is dropped.
fn with_windows<R>(f: impl FnOnce(&mut Windows) -> R) -> Option<R> {
    autoreleasepool(|_| {
        WINDOWS.with(|windows| {
        let mut windows = windows.try_borrow_mut().ok()?;
        if windows.is_none() {
            let started = Instant::now();
            match Windows::new(Display) {
                Ok(made) => *windows = Some(made),
                Err(error) => {
                    log::error!("native windows can't open: {error:#}");
                    return None;
                }
            }
            log::info!("native windows ready in {:?}", started.elapsed());
        }
        let windows = windows.as_mut().expect("made above");
        // In the background, where iOS launches the app for a Shortcut or it goes, Metal refuses its GPU work
        // (`Windows::background`): observe UIKit's background/foreground/memory notifications once and also
        // check `applicationState` each turn.
        if let Some(main) = MainThreadMarker::new() {
            LIFECYCLE_OBSERVED.call_once(|| {
                let observer: Retained<AppObserver> = unsafe { msg_send![AppObserver::alloc(main), init] };
                let center = NSNotificationCenter::defaultCenter();
                unsafe {
                    center.addObserver_selector_name_object(observer.as_ref(), sel!(didEnterBackground:), Some(UIApplicationDidEnterBackgroundNotification), None);
                    center.addObserver_selector_name_object(observer.as_ref(), sel!(willEnterForeground:), Some(UIApplicationWillEnterForegroundNotification), None);
                    center.addObserver_selector_name_object(observer.as_ref(), sel!(didBecomeActive:), Some(UIApplicationDidBecomeActiveNotification), None);
                    center.addObserver_selector_name_object(observer.as_ref(), sel!(memoryWarning:), Some(UIApplicationDidReceiveMemoryWarningNotification), None);
                }
                std::mem::forget(observer);
            });
            let state = UIApplication::sharedApplication(main).applicationState();
            if state == UIApplicationState::Active {
                BACKGROUNDED.store(false, Ordering::Relaxed);
            }
            windows.background(state == UIApplicationState::Background || BACKGROUNDED.load(Ordering::Relaxed));
            // Active, as it first shows and as it's back, what it presented while it wasn't is drawn again where it
            // shows: as it launches, inactive, iOS doesn't show what it presents yet.
            let active = state == UIApplicationState::Active;
            if active && !ACTIVE.swap(true, Ordering::Relaxed) {
                windows.active();
            }
            if !active {
                ACTIVE.store(false, Ordering::Relaxed);
            }
        }
        if APPEARANCE_CHANGED.swap(false, Ordering::Relaxed) {
            for window in windows.windows.values_mut() {
                if let Ok(screen) = &mut window.screen {
                    screen.appearance = appearance();
                    screen.reduced_motion = reduced_motion();
                    screen.text_size = Some(text_size());
                }
                window.dirty = true;
            }
        }
        for (id, said) in SAID.with(|said| std::mem::take(&mut *said.borrow_mut())) {
            windows.input(id, 0, Input::TextInputClient(said));
        }
        for (id, node, value) in PICKED.with(|picked| std::mem::take(&mut *picked.borrow_mut())) {
            windows.input(id, 0, Input::Picked(node, value));
        }
        for id in TAPPED.with(|tapped| std::mem::take(&mut *tapped.borrow_mut())) {
            if let Some(window) = windows.windows.get_mut(&id)
                && let Ok(screen) = &mut window.screen
            {
                screen.scroll_to_top();
                window.dirty = true;
            }
        }
        for (id, window) in windows.windows.iter_mut() {
            let Ok(screen) = &mut window.screen else { continue };
            for request in a11y::take(*id) {
                super::a11y::act(screen, &request);
                window.dirty = true;
            }
        }
        let result = f(windows);
        // Its page keeps clear of what its safe area and the keyboard leave out, as they are now: the first tao says,
        // as the window is made, comes before it's one of these. The field the keyboard came up for shows whole above
        // it.
        for window in windows.windows.values_mut() {
            let insets = window.parts[0].native.insets();
            if let Ok(screen) = &mut window.screen
                && screen.insets != insets
            {
                screen.insets = insets;
                window.dirty = true;
                if let Some(focused) = screen.focused() {
                    screen.reveal(focused);
                }
            }
        }
        // Each window is as light or dark as its Colour Mode says, so what iOS draws over it (the status bar, the
        // keyboard, a menu, the share sheet) is too.
        for window in windows.windows.values() {
            if let Ok(screen) = &window.screen {
                let style = match screen.theme {
                    Some(Appearance::Dark) => UIUserInterfaceStyle::Dark,
                    Some(Appearance::Light) => UIUserInterfaceStyle::Light,
                    None => UIUserInterfaceStyle::Unspecified,
                };
                let ui_window = window.parts[0].native.ui_window();
                if ui_window.overrideUserInterfaceStyle() != style {
                    ui_window.setOverrideUserInterfaceStyle(style);
                }
            }
        }
        windows.turn();
        for window in windows.windows.values() {
            if let Ok(screen) = &window.screen {
                let native = &window.parts[0].native;
                native.a11y.update(screen, native.scale());
            }
        }
        schedule(windows.due());
        Some(result)
        })
    })
}

/// Which wake is the latest asked for (`schedule`): an older one does nothing.
static SCHEDULED: AtomicU64 = AtomicU64::new(0);

/// Has tao's event loop woken when `due`, or not at all: what's due fires.
fn schedule(due: Option<Duration>) {
    let scheduled = SCHEDULED.fetch_add(1, Ordering::Relaxed) + 1;
    let Some(due) = due else { return };
    let Ok(when) = DispatchTime::try_from(due.max(Duration::from_micros(100))) else { return };
    let _ = DispatchQueue::main().after(when, move || {
        if SCHEDULED.load(Ordering::Relaxed) == scheduled {
            wake();
        }
    });
}

/// The windows' host, which opens them in tao's event loop.
pub struct Display;

impl Display {
    /// A phone's window covers the one it's a sheet of already.
    pub fn attach(&self, _sheet: &NativeWindow, _owner: &NativeWindow) {}

    pub fn open(&self, id: WindowId, options: &WindowOptions) -> anyhow::Result<NativeWindow> {
        let main = MainThreadMarker::new().ok_or_else(|| anyhow::anyhow!("a native window opens on the main thread"))?;
        let build = BUILD.with(Cell::get).ok_or_else(|| anyhow::anyhow!("a native window opens as tao's event loop runs"))?;
        // The window that had the keyboard, which has it back as this one closes.
        let behind: Option<Retained<UIWindow>> = unsafe { msg_send![&UIApplication::sharedApplication(main), keyWindow] };
        // Hidden until its page has what it first asked for (`show`).
        let builder = tao::window::WindowBuilder::new().with_title(&options.title).with_visible(false).with_root_view_class((View::class() as *const AnyClass).cast());
        let window = unsafe { (*build)(builder) }?;
        let view = window.ui_view() as usize;
        let ui_view = unsafe { &*(view as *const UIView) };
        ui_view.setMultipleTouchEnabled(false);
        // What watches its fingers for where UIKit predicts each is going (`Predictor`).
        let predictor: Retained<Predictor> = unsafe { msg_send![Predictor::alloc(main), init] };
        unsafe {
            let _: () = msg_send![&predictor, setCancelsTouchesInView: false];
            let _: () = msg_send![&predictor, setDelaysTouchesBegan: false];
            let _: () = msg_send![&predictor, setDelaysTouchesEnded: false];
            let _: () = msg_send![ui_view, addGestureRecognizer: &*predictor];
        }
        IDS.with(|ids| ids.borrow_mut().insert(window.id(), id));
        VIEWS.with(|views| views.borrow_mut().insert(view, id));
        // What it draws is a view of its own over the whole of tao's, which takes no fingers, so tao's still hears them:
        // the rail's pull grows and moves it (`set_moved`), which tao, which lays its own view out to fill the window,
        // would undo on its.
        let card = new_card(main, ui_view);
        let layer = Cell::new(Retained::as_ptr(&card.layer()) as usize);
        let card = RefCell::new(card);
        // A tap on the status bar scrolls it to its top, as iOS asks the scroll view along its top (`device.mm`).
        unsafe { device_status_bar(view as *mut c_void, id as *mut c_void, status_bar_tapped) };
        let controller = window.ui_view_controller().cast::<UIViewController>();
        let text_input = Plugin(unsafe { text_input_new(controller, id as *mut c_void, said) });
        let a11y = a11y::A11y::new(view as *mut c_void, id);
        // The keyboard came, went or changed: what it covers is read from the view's keyboard guide. A screen reader
        // started or stopped: it's given the tree, or isn't.
        let center = NSNotificationCenter::defaultCenter();
        for name in unsafe {
            [
                UIKeyboardDidChangeFrameNotification,
                UIKeyboardDidHideNotification,
                UIAccessibilityVoiceOverStatusDidChangeNotification,
                UIAccessibilitySwitchControlStatusDidChangeNotification,
            ]
        } {
            unsafe { center.addObserver_selector_name_object(ui_view.as_ref(), sel!(changed:), Some(name), None) };
        }
        // The root window (Home Screen / Sign In / Update) sits at normal level; app windows open above it.
        let level = unsafe { UIWindowLevelNormal } + if options.root { 0.0 } else { 1.0 };
        unsafe { &*(window.ui_window() as *const UIWindow) }.setWindowLevel(level);
        Ok(NativeWindow { a11y, text_input, card, behind, layer, window })
    }

    pub fn close(&self, native: &NativeWindow) {
        native.clear_layer();
        native.card.borrow().removeFromSuperview();
        let center = NSNotificationCenter::defaultCenter();
        unsafe { center.removeObserver(native.view().as_ref()) };
        IDS.with(|ids| ids.borrow_mut().remove(&native.window.id()));
        VIEWS.with(|views| views.borrow_mut().remove(&(native.window.ui_view() as usize)));
        native.window.set_visible(false);
        if let Some(behind) = &native.behind
            && behind.windowScene().is_some()
            && !behind.isHidden()
        {
            behind.makeKeyWindow();
        }
        // Not detached yet: tao may hold events for this window that it sends to it once this job returns, and
        // it asks the window's root view controller for its view, which a window with none answers with nil (a
        // panic in a debug build). It's detached as the next run loop turn starts (`detach_closed`).
        let ui_window = unsafe { Retained::retain(native.window.ui_window() as *mut UIWindow) }.expect("a window has a UIWindow");
        CLOSED.with(|closed| closed.borrow_mut().push(ui_window));
    }

    /// Detaches each window closed in an earlier turn of the run loop, once tao has sent what it held for it. tao's iOS
    /// Window::drop never detaches a UIWindow from its UIWindowScene when other windows remain in the scene, so
    /// UIWindowScene retains every closed UIWindow (and its view hierarchy and CAMetalLayer) forever: detached here,
    /// UIKit deallocates it as it's let go.
    fn detach_closed() {
        for ui_window in CLOSED.with(|closed| std::mem::take(&mut *closed.borrow_mut())) {
            ui_window.setRootViewController(None);
            if ui_window.windowScene().is_some_and(|scene| scene.windows().count() > 1) {
                ui_window.setWindowScene(None);
            }
        }
    }

    /// Lets go of the drawables a window's layer holds, as the app goes to the background: its device goes now, and once
    /// iOS has its picture for the app switcher (`SNAPSHOTTED`) the layer itself, for a new one, as a layer whose device
    /// went still holds 2 or 3 of them (25 MB on an iPhone on 16 Dec, 37 MB on the simulator).
    pub fn surface_lost(&self, native: &NativeWindow) {
        native.clear_layer();
        let view = native.window.ui_view() as usize;
        let Ok(when) = DispatchTime::try_from(SNAPSHOTTED) else { return };
        let _ = DispatchQueue::main().after(when, move || {
            with_windows(|windows| {
                if !windows.background {
                    return;
                }
                let mut parts = windows.windows.values().flat_map(|window| &window.parts);
                if let Some(part) = parts.find(|part| part.native.window.ui_view() as usize == view) {
                    part.native.new_layer();
                }
            });
        });
    }

    pub fn show(&self, native: &NativeWindow) {
        native.window.set_visible(true);
        native.ui_window().makeKeyAndVisible();
    }

    pub fn activate(&self, native: &NativeWindow) {
        native.ui_window().makeKeyAndVisible();
    }

    pub fn set_cursor(&self, _: &NativeWindow, _: crate::Cursor) {}

    /// Shows the field's edit menu for what a finger selected (UIEditMenuInteraction's, UIKit's own items) beside its
    /// rectangle, or takes it away (`text_input.mm`).
    pub fn text_menu(&self, native: &NativeWindow, menu: Option<crate::view::TextMenu>) {
        let rect = menu.map(|menu| menu.rect).unwrap_or_default();
        let f = f64::from;
        let offers = |item: fn(&crate::view::TextMenu) -> bool| menu.as_ref().is_some_and(item);
        unsafe { text_input_menu(native.text_input.0, menu.is_some(), f(rect.origin.x), f(rect.origin.y), f(rect.size.width), f(rect.size.height), offers(|menu| menu.cut), offers(|menu| menu.copy), offers(|menu| menu.paste), offers(|menu| menu.select_all)) };
    }

    /// Shows iOS's magnifier over what a finger moving a selection is at, or takes it away (`text_input.mm`).
    pub fn magnifier(&self, native: &NativeWindow, magnifier: Option<crate::view::Magnifier>) {
        let (at, caret) = magnifier.map(|magnifier| (magnifier.at, magnifier.caret)).unwrap_or_default();
        let f = f64::from;
        unsafe { text_input_magnifier(native.text_input.0, magnifier.is_some(), f(at.x), f(at.y), f(caret.origin.x), f(caret.origin.y), f(caret.size.width), f(caret.size.height)) };
    }

    /// A phone's window has none of the system's own parts to draw light or dark.
    pub fn set_appearance(&self, _: &NativeWindow, _: Option<crate::Appearance>) {}

    // A computer's launcher panel, which a phone has none of: its launcher is its root window (`WindowOptions::root`).
    pub fn summon(&self, _: &NativeWindow, _: &crate::platform::Places, _: Size<Pixels>, _: Option<crate::geometry::Bounds<f32>>) {}
    /// Hides the window, as a root window is while the page over it shows an app (`Windows::hide`); `show` shows it.
    pub fn put_away(&self, native: &NativeWindow, _: bool) {
        native.clear_contents();
        native.window.set_visible(false);
    }
    /// A part of a panel's page as a window of its own: which a phone has none of.
    pub fn open_part(&self, _: &NativeWindow, _: usize) -> anyhow::Result<NativeWindow> {
        anyhow::bail!("a panel's parts aren't windows of their own here")
    }
    pub fn arrange(&self, _: &[(Handle, crate::geometry::Bounds<f32>, f32)], draw: &mut dyn FnMut()) {
        draw();
    }

    /// Its title row over its page: none, where the system's status bar is above the page.
    pub fn set_title_row(&self, _: &NativeWindow, _: Option<crate::view::TitleRow>) {}

    /// Draws window `native` as the rail's pull has it (`rail::Moved`): what it draws grown and moved by its
    /// transform, as opaque as it says, with round corners, over tao's view, which is see-through, dimming the page
    /// under it.
    pub fn set_moved(&self, native: &NativeWindow, moved: rail::Moved) {
        let scale = f64::from(moved.scale);
        let card = native.card.borrow();
        card.setTransform(CGAffineTransform { a: scale, b: 0.0, c: 0.0, d: scale, tx: f64::from(moved.x), ty: f64::from(moved.y) });
        card.setAlpha(f64::from(moved.opacity));
        let layer = card.layer();
        layer.setCornerRadius(f64::from(moved.corner));
        layer.setCornerCurve(unsafe { kCACornerCurveContinuous });
        layer.setMasksToBounds(moved.corner > 0.0);
        let dim = UIColor::colorWithWhite_alpha(0.0, f64::from(moved.dim));
        native.view().setBackgroundColor(Some(&dim));
    }

    /// Tells window `native`'s text input plugin what its screen says (`editing::TextInput`).
    pub fn text_input(&self, native: &NativeWindow, calls: &[TextInput]) {
        for (method, arguments) in calls.iter().map(TextInput::call) {
            let (method, arguments) = (cstring(method), cstring(&arguments.to_string()));
            unsafe { text_input_call(native.text_input.0, method.as_ptr(), arguments.as_ptr()) };
        }
    }

    pub fn flush(&self) {}

    /// Whether it says when the display shows each frame: its display link does.
    pub fn paced(&self) -> bool {
        true
    }

    /// Runs the display link while a frame is `wanted`, as fast as the display goes (120 Hz on a ProMotion iPhone),
    /// and pauses it while none is, as a phone's own apps do: a display link that runs uses power each frame.
    pub fn request_frame(&self, wanted: bool) {
        let Some(main) = MainThreadMarker::new() else { return };
        LINK.with(|link| {
            let mut link = link.borrow_mut();
            if link.is_none() && !wanted {
                return;
            }
            let link = link.get_or_insert_with(|| {
                let ticker: Retained<Ticker> = unsafe { msg_send![Ticker::alloc(main), init] };
                let made = unsafe { CADisplayLink::displayLinkWithTarget_selector(&ticker, sel!(framed:)) };
                made.setPreferredFrameRateRange(CAFrameRateRange { minimum: 60.0, maximum: 120.0, preferred: 120.0 });
                unsafe { made.addToRunLoop_forMode(&NSRunLoop::mainRunLoop(), NSRunLoopCommonModes) };
                made
            });
            link.setPaused(!wanted);
        });
    }

    /// How pressed the device is, as its system says (`pressure`).
    pub fn pressure(&self) -> crate::platform::Pressure {
        crate::platform::pressure::apple()
    }

    /// The display's refresh interval, as its link last said, or before it's first ticked, the screen's fastest, which
    /// the link asks for (`request_frame`): a ProMotion iPhone's 120 Hz.
    pub fn refresh(&self) -> Duration {
        REFRESH.get().unwrap_or_else(|| {
            let fastest = MainThreadMarker::new().map_or(60, |main| UIScreen::mainScreen(main).maximumFramesPerSecond()).max(1);
            let refresh = Duration::from_secs_f64(1.0 / fastest as f64);
            REFRESH.set(Some(refresh));
            refresh
        })
    }

    /// When the frame begun at the link's last tick shows, once it's ticked since this was last asked.
    pub fn frame(&self) -> Option<std::time::Instant> {
        FRAMED.take()
    }

    /// What tao says of a window comes in through `event`, not queued here.
    pub(crate) fn events(&self) -> Vec<(WindowId, usize, super::Input)> {
        Vec::new()
    }
}

/// A tao window, the view over its own that it draws in and that view's layer, the CAMetalLayer wgpu draws into, the
/// window that had the keyboard before it, and its screen reader's bridge, which reads its text input plugin's view, so
/// goes first. `window` drops last so `a11y`, `text_input`, and `card` tear down while the UIView and UIWindow live.
pub struct NativeWindow {
    a11y: a11y::A11y,
    text_input: Plugin,
    card: RefCell<Retained<UIView>>,
    behind: Option<Retained<UIWindow>>,
    layer: Cell<usize>,
    window: tao::window::Window,
}

/// A window as `Display::arrange` would place it, which a phone's never does.
#[derive(Clone, Copy)]
pub struct Handle;

impl NativeWindow {
    pub fn handle(&self) -> Handle {
        Handle
    }

    /// What the iPhone does for window `id`'s page itself, over its view: its picker, share sheet and haptics.
    pub fn device(&self, id: WindowId) -> Box<dyn crate::view::Device> {
        Box::new(Device { id, view: self.window.ui_view() as usize })
    }

    /// What wgpu draws into: the layer of the view it draws in, a CAMetalLayer as its class says (`Card`), as a Mac's
    /// window gives it.
    pub fn surface(&self) -> anyhow::Result<wgpu::SurfaceTargetUnsafe> {
        anyhow::ensure!(self.layer.get() != 0, "its view has no layer to draw into");
        Ok(wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(self.layer.get() as *mut std::ffi::c_void))
    }

    fn ui_window(&self) -> &UIWindow {
        unsafe { &*(self.window.ui_window() as *const UIWindow) }
    }

    fn view(&self) -> &UIView {
        unsafe { &*(self.window.ui_view() as *const UIView) }
    }

    /// Gives the window a new layer and card, and lets go of the old one with every drawable it held. A layer whose
    /// `contents` were cleared by hand instead stays black once the app is back (TestFlight build 8410).
    fn new_layer(&self) {
        let main = MainThreadMarker::new().expect("a window's layer is replaced on the main thread");
        let mut card = self.card.borrow_mut();
        let old = std::mem::replace(&mut *card, new_card(main, self.view()));
        let layer = old.layer();
        let new = card.layer();
        new.setCornerRadius(layer.cornerRadius());
        new.setCornerCurve(&layer.cornerCurve());
        new.setMasksToBounds(layer.masksToBounds());
        card.setTransform(old.transform());
        card.setAlpha(old.alpha());
        old.removeFromSuperview();
        self.layer.set(Retained::as_ptr(&new) as usize);
    }

    /// Drops the layer's drawables, which wgpu-hal's Metal `Surface::unconfigure` leaves: its size and its device go.
    fn clear_layer(&self) {
        if let Ok(layer) = self.card.borrow().layer().downcast::<CAMetalLayer>() {
            layer.setDrawableSize(CGSize::new(0.0, 0.0));
            unsafe {
                let _: () = msg_send![&*layer, setDevice: std::ptr::null::<AnyObject>()];
            }
        }
    }

    /// Releases the layer's last presented IOSurface without detaching its Metal device.
    fn clear_contents(&self) {
        let layer = self.card.borrow().layer();
        unsafe {
            let _: () = msg_send![&*layer, setContents: std::ptr::null::<AnyObject>()];
        }
    }

    /// Moves what it draws `across` its window, which is see-through, so the app's own window shows where it's moved
    /// from. It's moved by its transform, which lays nothing out again and leaves the window's points, where tao says
    /// a finger is, where they are.
    pub fn slide(&self, across: f32) {
        self.card.borrow().setTransform(CGAffineTransform { a: 1.0, b: 0.0, c: 0.0, d: 1.0, tx: across as f64, ty: 0.0 });
    }

    /// How far across it's slid (`slide`).
    pub fn slid(&self) -> f32 {
        self.card.borrow().transform().tx as f32
    }

    pub fn set_status_bar(&self, shown: bool) {
        self.window.set_prefers_status_bar_hidden(!shown);
    }

    pub fn has_surface(&self) -> bool {
        true
    }

    /// A window over the page is opaque: its page draws its own background.
    pub fn transparent(&self) -> bool {
        false
    }

    pub fn size(&self) -> Size<Pixels> {
        let size = self.window.outer_size().to_logical::<f32>(self.window.scale_factor());
        Size { width: Pixels(size.width), height: Pixels(size.height) }
    }

    pub fn device_size(&self) -> Size<DevicePixels> {
        let size = self.window.outer_size();
        Size { width: DevicePixels(size.width.max(1) as i32), height: DevicePixels(size.height.max(1) as i32) }
    }

    pub fn scale(&self) -> f32 {
        self.window.scale_factor() as f32
    }

    /// Its size is its UIWindow's, which tao says.
    pub fn resized(&self, _: Size<DevicePixels>) {}

    /// What its safe area leaves out (the status bar, the Dynamic Island, the home indicator), as tao says it: the
    /// room between its inner rectangle and its outer one, in points; and at its bottom what the keyboard covers, as
    /// its view's keyboard guide says it, where that's more.
    pub fn insets(&self) -> Edges<f32> {
        let scale = self.window.scale_factor();
        let (Ok(inner), Ok(outer)) = (self.window.inner_position(), self.window.outer_position()) else { return Edges::default() };
        let (inner_size, outer_size) = (self.window.inner_size(), self.window.outer_size());
        let left = (inner.x - outer.x) as f64;
        let top = (inner.y - outer.y) as f64;
        let right = outer_size.width as f64 - inner_size.width as f64 - left;
        let bottom = outer_size.height as f64 - inner_size.height as f64 - top;
        let points = |pixels: f64| (pixels / scale).max(0.0) as f32;
        let view = unsafe { &*(self.window.ui_view() as *const UIView) };
        let keyboard = (view.bounds().size.height - view.keyboardLayoutGuide().layoutFrame().origin.y).max(0.0) as f32;
        Edges { top: points(top), right: points(right), bottom: points(bottom).max(keyboard), left: points(left) }
    }
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and `AppObserver` doesn't implement `Drop`.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "OneAppLifecycleObserver"]
    struct AppObserver;

    unsafe impl NSObjectProtocol for AppObserver {}

    impl AppObserver {
        #[unsafe(method(didEnterBackground:))]
        fn did_enter_background(&self, _: &NSNotification) {
            BACKGROUNDED.store(true, Ordering::Relaxed);
            if with_windows(|windows| windows.background(true)).is_none() {
                wake();
            }
        }

        #[unsafe(method(willEnterForeground:))]
        fn will_enter_foreground(&self, _: &NSNotification) {
            BACKGROUNDED.store(false, Ordering::Relaxed);
            wake();
        }

        #[unsafe(method(didBecomeActive:))]
        fn did_become_active(&self, _: &NSNotification) {
            BACKGROUNDED.store(false, Ordering::Relaxed);
            wake();
        }

        #[unsafe(method(memoryWarning:))]
        fn memory_warning(&self, _: &NSNotification) {
            with_windows(|windows| windows.memory_warning());
        }
    }
);

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and `Ticker` doesn't implement `Drop`.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "OneDisplayLinkTarget"]
    struct Ticker;

    unsafe impl NSObjectProtocol for Ticker {}

    impl Ticker {
        /// The display's link ticked: when the frame begun now shows (its target), on the clock Core Animation's media
        /// time is, as `Instant` is (mach's continuous time), and the windows' turn for it.
        #[unsafe(method(framed:))]
        fn framed(&self, link: &CADisplayLink) {
            let ahead = (link.targetTimestamp() - CACurrentMediaTime()).max(0.0);
            FRAMED.set(Some(Instant::now() + Duration::from_secs_f64(ahead)));
            let interval = link.targetTimestamp() - link.timestamp();
            if interval > 0.0 {
                REFRESH.set(Some(Duration::from_secs_f64(interval)));
            }
            with_windows(|_| {});
        }
    }
);

define_class!(
    // SAFETY: UIGestureRecognizer's subclasses may override its touch methods, and `Predictor` doesn't implement
    // `Drop`. It only watches: it never recognizes, delays or cancels a touch, so tao's view hears every one as before.
    #[unsafe(super(UIGestureRecognizer, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "OnePredictedTouches"]
    struct Predictor;

    unsafe impl NSObjectProtocol for Predictor {}

    impl Predictor {
        #[unsafe(method(touchesBegan:withEvent:))]
        fn touches_began(&self, touches: *mut AnyObject, _event: *mut AnyObject) {
            stamped(touches);
        }

        /// A finger moved: where UIKit predicts it's going (`predictedTouchesForTouch:`), the furthest, in its view's
        /// points, for its move tao tells next (`PREDICTED`). tao hears no `UIEvent`, which UIKit predicts by.
        #[unsafe(method(touchesMoved:withEvent:))]
        fn touches_moved(&self, touches: *mut AnyObject, event: *mut AnyObject) {
            stamped(touches);
            unsafe {
                let touch: *mut AnyObject = msg_send![touches, anyObject];
                let view: *mut AnyObject = msg_send![self, view];
                let ahead: *mut AnyObject = msg_send![event, predictedTouchesForTouch: touch];
                let last: *mut AnyObject = if ahead.is_null() { std::ptr::null_mut() } else { msg_send![ahead, lastObject] };
                if !last.is_null() && !view.is_null() {
                    let at: objc2_core_foundation::CGPoint = msg_send![last, locationInView: view];
                    PREDICTED.set(Some(point(at.x as f32, at.y as f32)));
                }
            }
        }

        /// The finger's gone: it's failed, as it never recognizes, so UIKit resets it for the next.
        #[unsafe(method(touchesEnded:withEvent:))]
        fn touches_ended(&self, touches: *mut AnyObject, _event: *mut AnyObject) {
            stamped(touches);
            PREDICTED.set(None);
            let _: () = unsafe { msg_send![self, setState: UIGestureRecognizerState::Failed] };
        }

        #[unsafe(method(touchesCancelled:withEvent:))]
        fn touches_cancelled(&self, touches: *mut AnyObject, _event: *mut AnyObject) {
            stamped(touches);
            PREDICTED.set(None);
            let _: () = unsafe { msg_send![self, setState: UIGestureRecognizerState::Failed] };
        }
    }
);

/// Keeps when UIKit says a finger's touch happened, for the touch tao tells next (`TOUCHED`).
fn stamped(touches: *mut AnyObject) {
    let touch: *mut AnyObject = unsafe { msg_send![touches, anyObject] };
    if !touch.is_null() {
        TOUCHED.set(Some(unsafe { msg_send![touch, timestamp] }));
    }
}

/// The view a window draws in, over the whole of `window`'s own view (`Card`).
fn new_card(main: MainThreadMarker, window: &UIView) -> Retained<UIView> {
    let card: Retained<Card> = unsafe { msg_send![Card::alloc(main), initWithFrame: window.bounds()] };
    card.setAutoresizingMask(UIViewAutoresizing::FlexibleWidth | UIViewAutoresizing::FlexibleHeight);
    card.setUserInteractionEnabled(false);
    window.addSubview(&card);
    Retained::into_super(card)
}

define_class!(
    // SAFETY: UIView has no subclassing requirements, and `Card` doesn't implement `Drop`.
    #[unsafe(super(UIView))]
    #[thread_kind = MainThreadOnly]
    #[name = "OneNativeCard"]
    struct Card;

    unsafe impl NSObjectProtocol for Card {}

    impl Card {
        /// Its layer is a Metal layer, which the renderer draws into.
        #[unsafe(method(layerClass))]
        fn layer_class() -> &'static AnyClass {
            CAMetalLayer::class()
        }
    }
);

define_class!(
    // SAFETY: UIView has no subclassing requirements, and `View` doesn't implement `Drop`. tao makes a subclass of it,
    // which hears fingers, its layout and its scale.
    #[unsafe(super(UIView))]
    #[thread_kind = MainThreadOnly]
    #[name = "OneNativeView"]
    struct View;

    unsafe impl NSObjectProtocol for View {}

    impl View {
        /// The keyboard came, went or changed, a screen reader started or stopped, or the app became active
        /// (`Display::open`): its window's insets are read again, its tree given, and it's drawn where it's back from
        /// the background.
        #[unsafe(method(changed:))]
        fn changed(&self, _: &NSNotification) {
            wake();
        }

        /// The system went light or dark, or its text size changed: tao doesn't say it on an iPhone.
        #[unsafe(method(traitCollectionDidChange:))]
        fn trait_collection_did_change(&self, previous: Option<&UITraitCollection>) {
            let _: () = unsafe { msg_send![super(self), traitCollectionDidChange: previous] };
            DARK.store(dark(&self.traitCollection()), Ordering::Relaxed);
            APPEARANCE_CHANGED.store(true, Ordering::Relaxed);
            wake();
        }
    }
);

/// What an iPhone does for a window's page itself (`device.mm`): its picker, share sheet and haptics.
struct Device {
    id: WindowId,
    view: usize,
}

unsafe extern "C" {
    fn device_pick(view: *mut c_void, x: f64, y: f64, width: f64, height: f64, options: *const c_char, chosen: *const c_char, context: *mut c_void, node: i64, picked: extern "C" fn(*mut c_void, i64, *const c_char)) -> bool;
    fn device_share(view: *mut c_void, text: *const c_char) -> bool;
    fn device_scan(view: *mut c_void, context: *mut c_void, scanned: extern "C" fn(*mut c_void, *const c_char)) -> bool;
    fn device_open_files(view: *mut c_void, accept: *const c_char, multiple: bool, context: *mut c_void, chosen: extern "C" fn(*mut c_void, *const c_char)) -> bool;
    fn device_scans() -> bool;
    fn device_scans_code() -> bool;
    fn device_scan_code(view: *mut c_void, context: *mut c_void, read: extern "C" fn(*mut c_void, i64, *const c_char)) -> bool;
    fn device_haptic(kind: *const c_char) -> bool;
    fn device_text_size() -> f64;
    fn device_status_bar(view: *mut c_void, context: *mut c_void, tapped: extern "C" fn(*mut c_void));
}

impl crate::view::Device for Device {
    fn pick(&mut self, picker: crate::tree::Id, at: crate::inspect::Rect, options: &serde_json::Value, chosen: Option<&str>) -> bool {
        let (options, chosen) = (cstring(&options.to_string()), chosen.map(cstring));
        let (x, y, width, height) = (f64::from(at.x), f64::from(at.y), f64::from(at.width), f64::from(at.height));
        let chosen = chosen.as_ref().map_or(std::ptr::null(), |chosen| chosen.as_ptr());
        unsafe { device_pick(self.view as *mut c_void, x, y, width, height, options.as_ptr(), chosen, self.id as *mut c_void, picker as i64, picked) }
    }

    fn share(&mut self, text: &str) -> bool {
        unsafe { device_share(self.view as *mut c_void, cstring(text).as_ptr()) }
    }

    fn haptic(&mut self, kind: &str) -> bool {
        unsafe { device_haptic(cstring(kind).as_ptr()) }
    }

    fn scans(&self) -> bool {
        unsafe { device_scans() }
    }

    fn reads_codes(&self) -> bool {
        unsafe { device_scans_code() }
    }

    fn detects_text(&self) -> bool {
        true
    }

    fn detect_text(&mut self, image: Vec<u8>, detected: Box<dyn FnOnce(Result<serde_json::Value, String>) + Send>) -> bool {
        super::apple::detect_text(&image, detected);
        true
    }

    fn scan_code(&mut self, read: Box<dyn FnOnce(Result<Option<String>, i64>) + Send>) -> bool {
        // The scanner tells it once, as it closes, and a scanner that doesn't show tells nothing.
        let context = Box::into_raw(Box::new(read)) as *mut c_void;
        let shown = unsafe { device_scan_code(self.view as *mut c_void, context, code_read) };
        if !shown {
            drop(unsafe { Box::from_raw(context as *mut CodeRead) });
        }
        shown
    }

    fn scan_documents(&mut self, scanned: Box<dyn FnOnce(Vec<std::path::PathBuf>) + Send>) -> bool {
        // The scanner tells it once, as it closes, and a scanner that doesn't show tells nothing.
        let context = Box::into_raw(Box::new(scanned)) as *mut c_void;
        let shown = unsafe { device_scan(self.view as *mut c_void, context, files_told) };
        if !shown {
            drop(unsafe { Box::from_raw(context as *mut FilesTold) });
        }
        shown
    }

    // AuthenticationServices' passkey sheet (`apple/passkey.mm`).
    fn has_passkeys(&self) -> bool {
        super::apple::has_passkeys()
    }

    fn passkey(&mut self, create: bool, request: &str, done: Box<dyn FnOnce(Result<Option<serde_json::Value>, String>) + Send>) -> bool {
        super::apple::passkey(self.view as *mut c_void, create, request, done)
    }

    fn open_files(&mut self, accept: &[String], multiple: bool, chosen: Box<dyn FnOnce(Vec<std::path::PathBuf>) + Send>) -> bool {
        // The picker tells it once, as it closes, and one that doesn't show tells nothing.
        let context = Box::into_raw(Box::new(chosen)) as *mut c_void;
        let accept = cstring(&serde_json::json!(accept).to_string());
        let shown = unsafe { device_open_files(self.view as *mut c_void, accept.as_ptr(), multiple, context, files_told) };
        if !shown {
            drop(unsafe { Box::from_raw(context as *mut FilesTold) });
        }
        shown
    }
}

type FilesTold = Box<dyn FnOnce(Vec<std::path::PathBuf>) + Send>;

type CodeRead = Box<dyn FnOnce(Result<Option<String>, i64>) + Send>;

/// The code scanner closed (`device_scan_code`): `error` is why it couldn't read (7: the camera is refused), and
/// `text` the code it read, null where it was cancelled.
extern "C" fn code_read(context: *mut c_void, error: i64, text: *const c_char) {
    let read = unsafe { Box::from_raw(context as *mut CodeRead) };
    read(if error != 0 { Err(error) } else if text.is_null() { Ok(None) } else { Ok(Some(unsafe { CStr::from_ptr(text) }.to_string_lossy().into_owned())) });
}

/// The document scanner or the picker of files closed (`device_scan`, `device_open_files`), `files` the JSON array of the
/// paths of the files it gave.
extern "C" fn files_told(context: *mut c_void, files: *const c_char) {
    let told = unsafe { Box::from_raw(context as *mut FilesTold) };
    let files: Vec<std::path::PathBuf> = serde_json::from_slice(unsafe { CStr::from_ptr(files) }.to_bytes()).unwrap_or_default();
    told(files);
}

/// Window `context`'s status bar was tapped, which the windows hear once they aren't in use.
extern "C" fn status_bar_tapped(context: *mut c_void) {
    TAPPED.with(|tapped| tapped.borrow_mut().push(context as WindowId));
    wake();
}

/// Window `context`'s picker chose `value` for picker node `node`, which the windows hear once they aren't in use.
extern "C" fn picked(context: *mut c_void, node: i64, value: *const c_char) {
    let value = unsafe { CStr::from_ptr(value) }.to_string_lossy().into_owned();
    PICKED.with(|picked| picked.borrow_mut().push((context as WindowId, node as crate::tree::Id, value)));
    wake();
}

/// A window's text input plugin (`text_input.mm`): Flutter's, as a C interface.
struct Plugin(*mut c_void);

impl Drop for Plugin {
    fn drop(&mut self) {
        unsafe { text_input_free(self.0) };
    }
}

unsafe extern "C" {
    fn text_input_new(controller: *mut UIViewController, context: *mut c_void, send: extern "C" fn(*mut c_void, *const c_char, *const c_char)) -> *mut c_void;
    fn text_input_free(plugin: *mut c_void);
    fn text_input_call(plugin: *mut c_void, method: *const c_char, arguments: *const c_char);
    #[allow(clippy::too_many_arguments)]
    fn text_input_menu(plugin: *mut c_void, shown: bool, x: f64, y: f64, width: f64, height: f64, cut: bool, copy: bool, paste: bool, select_all: bool);
    #[allow(clippy::too_many_arguments)]
    fn text_input_magnifier(plugin: *mut c_void, shown: bool, x: f64, y: f64, caret_x: f64, caret_y: f64, caret_width: f64, caret_height: f64);
}

/// What window `context`'s text input plugin says, as Flutter's text input channel's method calls, for its screen,
/// once the windows aren't in use.
extern "C" fn said(context: *mut c_void, method: *const c_char, arguments: *const c_char) {
    let method = unsafe { CStr::from_ptr(method) }.to_string_lossy();
    let arguments: serde_json::Value = serde_json::from_slice(unsafe { CStr::from_ptr(arguments) }.to_bytes()).unwrap_or_default();
    if let Some(said) = TextInputClient::from_call(&method, &arguments) {
        SAID.with(|queue| queue.borrow_mut().push((context as WindowId, said)));
        wake();
    }
}

fn cstring(text: &str) -> CString {
    CString::new(text.replace('\0', "")).expect("no NUL in it")
}
