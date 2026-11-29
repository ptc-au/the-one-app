//! What the device's code scanner read, told to the program that holds the device's key (`client::scanned`), which keeps
//! it outside any page: the page is the network's.

use std::sync::OnceLock;

static READ: OnceLock<Box<dyn Fn(&str) + Send + Sync>> = OnceLock::new();

/// `hook` is told the text of each code the scanner reads.
pub fn when_read(hook: impl Fn(&str) + Send + Sync + 'static) {
    let _ = READ.set(Box::new(hook));
}

/// The scanner read `text`.
pub(crate) fn read(text: &str) {
    if let Some(hook) = READ.get() {
        hook(text);
    }
}
