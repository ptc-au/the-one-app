//! What a device's program gives the runtime's device bindings beyond files and a shell (`device::Native`): Chrome
//! over the DevTools Protocol (`chrome`), the screen through Cua Driver (`desktop`), an Android phone's through its
//! accessibility service (`accessibility`), and the native windows of whatever program draws them (`inspector`).
pub mod accessibility;
pub mod chrome;
pub mod desktop;
pub mod inspector;

use crate::bindings::{PlatformAnswer, PlatformCall};
use crate::device::Native;
use futures::future::BoxFuture;
use std::path::PathBuf;
use std::sync::Arc;

/// Every native binding a device has: its apps' folders are in `folder`, and `windows` are its program's own, if it
/// draws any.
pub struct Natives {
    name: String,
    folder: PathBuf,
    windows: Option<Arc<dyn inspector::Windows>>,
    chrome: Arc<chrome::Chrome>,
    desktop: Arc<desktop::Desktop>,
}

impl Natives {
    pub fn new(name: String, folder: PathBuf, windows: Option<Arc<dyn inspector::Windows>>) -> Self {
        Self { name, folder, windows, chrome: Arc::default(), desktop: Arc::default() }
    }
}

impl Native for Natives {
    fn call(&self, call: PlatformCall) -> BoxFuture<'static, PlatformAnswer> {
        let base = self.folder.join(&call.app);
        match call.what.split('.').next().unwrap_or_default() {
            "chrome" => Box::pin(self.chrome.clone().call(base, call)),
            "desktop" => Box::pin(self.desktop.clone().call(base, call)),
            "accessibility" => Box::pin(accessibility::call(call)),
            _ => {
                let (name, windows) = (self.name.clone(), self.windows.clone());
                Box::pin(async move { inspector::call(&name, windows.as_deref(), call).await })
            }
        }
    }
}
