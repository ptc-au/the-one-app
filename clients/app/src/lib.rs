//! The app: a native wgpu shell (`native`) on One Core in a client (`core/client`), across desktop and mobile
//! (`computer` on macOS/Windows/Linux, `phone` on iOS/Android). Each app opens in a native window whose JS runs
//! in its own QuickJS sandbox (`renderer`), and the client's own screens (Sign In, Update Required, Unopened,
//! Recovery Key) draw on the same native shell using the built-in UI library.

#![cfg(feature = "window")]
// What an app's own window asks is answered by the futures the Home Screen's commands are, a deep nest of them (`hosts`).
#![recursion_limit = "256"]

/// `eprintln!`, as every line this program says to its log begins with the time in UTC, as the server's lines do, where a
/// computer's app says it to a file nobody reads as it happens. It's what `std` has by this name for the modules below,
/// which a phone's logs (Xcode's, `logcat`) already stamp.
#[cfg(not(mobile))]
macro_rules! eprintln {
    ($($line:tt)*) => {
        ::std::eprintln!("{} {}", ::jiff::Timestamp::now().strftime("%Y-%m-%dT%H:%M:%S%.3fZ"), format_args!($($line)*))
    };
}

/// Notifications' native code, which shows them on this device.
use notifications_client as notifications;

pub mod phone;
mod shortcuts;
#[cfg(not(mobile))]
pub mod computer;
#[cfg(not(mobile))]
mod login;
#[cfg(not(mobile))]
pub mod host;
#[cfg(target_os = "macos")]
pub mod app_shim;
mod hosts;
mod demo;
mod exited;
mod logo;
mod memory;
mod native;
mod suspended;
mod updater;

mod app;
mod commands;
mod session;
mod settle;
mod views;
mod waited;
#[cfg(target_os = "ios")]
mod charger;

pub(crate) use app::*;
pub(crate) use commands::*;
pub(crate) use session::*;
pub(crate) use views::*;

/// The app on a computer: the launcher and its client (`computer`).
#[cfg(not(mobile))]
pub fn run() {
    computer::run()
}
