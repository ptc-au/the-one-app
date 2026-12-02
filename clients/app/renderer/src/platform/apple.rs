//! What an iPhone and a Mac do the same way, through Apple's frameworks.

use std::ffi::{c_char, c_void, CStr};

use serde_json::Value;

type Detected = Box<dyn FnOnce(Result<Value, String>) + Send>;

unsafe extern "C" {
    fn apple_detect_text(bytes: *const u8, length: usize, context: *mut c_void, done: extern "C" fn(*mut c_void, *const c_char, *const c_char));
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
