//! What an iPhone and a Mac do the same way, through Apple's frameworks.

use std::ffi::{c_char, c_void, CStr};

use serde_json::Value;

type Detected = Box<dyn FnOnce(Result<Value, String>) + Send>;
type Passkeyed = Box<dyn FnOnce(Result<Option<Value>, String>) + Send>;

unsafe extern "C" {
    fn apple_detect_text(bytes: *const u8, length: usize, context: *mut c_void, done: extern "C" fn(*mut c_void, *const c_char, *const c_char));
    fn apple_passkeys() -> bool;
    fn apple_passkey(view: *mut c_void, request: *const c_char, create: bool, context: *mut c_void, done: extern "C" fn(*mut c_void, *const c_char, *const c_char)) -> bool;
}

/// Finds where each word of the picture `image` is, with Vision's text recognition (`detect_text.mm`), and tells
/// `detected` the words (`Device::detect_text`), or why it couldn't, from a queue of its own.
pub(super) fn detect_text(image: &[u8], detected: Detected) {
    let context = Box::into_raw(Box::new(detected)) as *mut c_void;
    // The reader copies the picture, so it needn't outlive this call.
    unsafe { apple_detect_text(image.as_ptr(), image.len(), context, found) };
}

extern "C" fn found(context: *mut c_void, error: *const c_char, texts: *const c_char) {
    let detected = unsafe { Box::from_raw(context as *mut Detected) };
    let text = |text: *const c_char| unsafe { CStr::from_ptr(text) }.to_bytes();
    detected(if error.is_null() { serde_json::from_slice(text(texts)).map_err(|error| error.to_string()) } else { Err(String::from_utf8_lossy(text(error)).into_owned()) });
}

/// Whether the system's passkey sheet (`passkey.mm`) is there for this app to use (`Device::has_passkeys`).
pub(super) fn has_passkeys() -> bool {
    unsafe { apple_passkeys() }
}

/// Asks AuthenticationServices' passkey sheet (`passkey.mm`) for WebAuthn's options `request` (JSON) to use a passkey, or
/// with `create` make one, over `view`'s window on an iPhone and the key window on a Mac (`Device::passkey`). `done` is
/// told once: the passkey as WebAuthn's JSON, why it couldn't, or neither where its person cancelled. → whether it asked.
pub(super) fn passkey(view: *mut c_void, create: bool, request: &str, done: Passkeyed) -> bool {
    let context = Box::into_raw(Box::new(done)) as *mut c_void;
    let request = std::ffi::CString::new(request).unwrap_or_default();
    let asked = unsafe { apple_passkey(view, request.as_ptr(), create, context, passkeyed) };
    if !asked {
        drop(unsafe { Box::from_raw(context as *mut Passkeyed) });
    }
    asked
}

extern "C" fn passkeyed(context: *mut c_void, error: *const c_char, credential: *const c_char) {
    let done = unsafe { Box::from_raw(context as *mut Passkeyed) };
    let text = |text: *const c_char| (!text.is_null()).then(|| unsafe { CStr::from_ptr(text) }.to_string_lossy().into_owned());
    done(match (text(error), text(credential)) {
        (Some(error), _) => Err(error),
        (None, Some(credential)) => serde_json::from_str(&credential).map(Some).map_err(|error| error.to_string()),
        (None, None) => Ok(None),
    });
}
