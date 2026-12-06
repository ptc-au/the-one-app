//! The last code this device's own camera, or the system that opened a link in the app, gave it, kept by the program
//! that holds the device's key, outside any page. A new device's code carries its public key (`?let_in=<code>&key=<64 hex>`),
//! and a page that lets it in hands it the person's key, encrypted to that one. The page is the network's, so that
//! key, which a page tells, could be any: where the camera read a code, the key it carried is the only one this device
//! hands the person's key to (`core/encryption`'s `device-key`), so a page the network changed can't steer it to another.

use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long a code read stands for what it carried: a new device's code ends in 30 minutes, but whoever scans it lets it in
/// at once.
const LASTS: Duration = Duration::from_secs(120);

static LAST: Mutex<Option<(Instant, String)>> = Mutex::new(None);

fn last() -> std::sync::MutexGuard<'static, Option<(Instant, String)>> {
    LAST.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The device's camera read `text`, or the system opened it as a link.
pub fn read(text: &str) {
    *last() = Some((Instant::now(), text.to_owned()));
}

/// The key the code read last carries (`key=<64 hex>`), if it was read in the last two minutes and carried one.
pub fn key() -> Option<String> {
    let last = last();
    let (at, text) = last.as_ref()?;
    if at.elapsed() > LASTS {
        return None;
    }
    text.split(['?', '&', '#']).find_map(|part| part.strip_prefix("key=")).filter(|key| key.len() == 64 && key.bytes().all(|byte| byte.is_ascii_hexdigit())).map(str::to_ascii_lowercase)
}

/// The code read last is used up: it has let its device in.
pub fn used() {
    *last() = None;
}
