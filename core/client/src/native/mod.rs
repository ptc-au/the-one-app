//! What a device's program gives the runtime's device bindings beyond files and a shell (`device::Native`): Chrome
//! over the DevTools Protocol (`chrome`), the screen through Cua Driver (`desktop`), an Android phone's through its
//! accessibility service (`accessibility`), and the native windows of whatever program draws them (`inspector`).
pub mod accessibility;
pub mod chrome;
pub mod desktop;
pub mod inspector;

/// A binding the server that runs the runtime gives, which the runtime alone can't: `env.APPS`, `env.BLOBS`,
/// `env.HOOKS`, `env.DEVICES`, `env.NETWORK.servers()`, `ctx.owns` and a Vault item's `env.FETCH`; and what a device
/// answers of its own (`Native`).
pub struct PlatformCall {
    /// The app whose code asks.
    pub app: String,
    pub subject: Option<String>,
    /// Who made the call, as JSON (`one.d.ts`'s `Caller`).
    pub caller: Option<String>,
    /// Which binding: `apps.call`, `blobs.get`, `fetch` and so on.
    pub what: String,
    pub args: serde_json::Value,
    /// A request's or a blob's body, from the host.
    pub body: Option<bytes::Bytes>,
}

/// Its answer, and bytes kept in the host as a blob for the task (`blob` in the answer names it).
pub type PlatformAnswer = Result<(serde_json::Value, Option<bytes::Bytes>), String>;

/// What of the device goes beyond its files and shell: its native windows (`inspector.call`, the renderer's inspector
/// protocol), its Chrome over the DevTools Protocol (`chrome.*`), its screen through Cua Driver (`desktop.*`) and a
/// phone's through Android's AccessibilityService (`accessibility.*`), as `one.d.ts` says each. A call is the binding's
/// `what` and its args, with a request's body; its answer is a platform call's.
pub trait Native: Send + Sync {
    fn call(&self, call: PlatformCall) -> BoxFuture<'static, PlatformAnswer>;
}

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
