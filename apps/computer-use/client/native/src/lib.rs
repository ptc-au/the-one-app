//! Computer Use's native code in the app: the screen of the device it runs on, which a server
//! uses through the app while it runs, as `computer-use_<tool>` asked of the device (`client::DeviceTools`). On a
//! computer it's Cua Driver, which the app runs (`desktop`). A phone's screen isn't used.

use std::sync::Arc;

use client::DeviceTools;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop;

/// The tools of this device's own that Computer Use answers: its screen, where an app may use it.
pub fn tools() -> Vec<Arc<dyn DeviceTools>> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    return Vec::new();
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    return vec![Arc::new(desktop::Desktop::default())];
}
