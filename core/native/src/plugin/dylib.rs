use std::ffi::{CStr, c_char};
use std::mem::ManuallyDrop;

use libloading::Library;

use crate::error::{Code, Error, Result};
use crate::handles::Table;

static IMAGES: Table<Image> = Table::new("dynamic library");

type Entry = unsafe extern "C" fn(*const u8, usize, *mut u8, usize) -> u64;

struct Image {
    library: ManuallyDrop<Library>,
    entry: Entry,
    runtime: Option<OwnRuntime>,
}

/// What a library built with `blood build --emit cdylib` exports about its own Blood runtime. One
/// built with `--emit dylib` uses the app's runtime instead, and has none of these.
#[derive(Clone, Copy)]
struct OwnRuntime {
    thread_leave: unsafe extern "C" fn(),
    trapped: unsafe extern "C" fn() -> i32,
    trap_message: unsafe extern "C" fn() -> *const c_char,
}

impl Drop for Image {
    fn drop(&mut self) {
        // A library with its own runtime registers a hook that runs when a thread that called it
        // ends, so unloading it would crash that thread. It stays mapped until the app ends.
        if self.runtime.is_none() {
            unsafe { ManuallyDrop::drop(&mut self.library) }
        }
    }
}

pub fn open(path: &str, entry: &str) -> Result<u64> {
    let library = load(path).map_err(|e| Error::invalid(with_source(&e)))?;
    let entry = unsafe { library.get::<Entry>(entry.as_bytes()) }
        .map(|symbol| *symbol)
        .map_err(|e| Error::invalid(with_source(&e)))?;
    let runtime = own_runtime(&library);
    Ok(IMAGES.insert(Image {
        library: ManuallyDrop::new(library),
        entry,
        runtime,
    }))
}

/// Resolves every symbol now. A library built for another Blood runtime then fails to load, and not
/// in the middle of a call.
#[cfg(unix)]
fn load(path: &str) -> std::result::Result<Library, libloading::Error> {
    use libloading::os::unix;
    unsafe { unix::Library::open(Some(path), unix::RTLD_NOW | unix::RTLD_LOCAL) }.map(Into::into)
}

#[cfg(windows)]
fn load(path: &str) -> std::result::Result<Library, libloading::Error> {
    unsafe { Library::new(path) }
}

fn own_runtime(library: &Library) -> Option<OwnRuntime> {
    unsafe {
        Some(OwnRuntime {
            thread_leave: *library.get(b"blood_thread_leave").ok()?,
            trapped: *library.get(b"blood_cdylib_last_trap").ok()?,
            trap_message: *library.get(b"blood_last_trap_msg").ok()?,
        })
    }
}

fn with_source(error: &libloading::Error) -> String {
    match std::error::Error::source(error) {
        Some(source) => format!("{error}: {source}"),
        None => error.to_string(),
    }
}

/// Returns the output's length, which can be more than `out` holds.
pub fn call(image: u64, input: &[u8], out: &mut [u8]) -> Result<u64> {
    let image = IMAGES.get(image)?;
    let len = unsafe { (image.entry)(input.as_ptr(), input.len(), out.as_mut_ptr(), out.len()) };
    if let Some(runtime) = image.runtime
        && unsafe { (runtime.trapped)() } != 0
    {
        let message = unsafe { trap_text((runtime.trap_message)()) };
        return Err(Error::new(Code::Trapped, message));
    }
    Ok(len)
}

/// # Safety
/// `message` must be a C string, unless it is null.
unsafe fn trap_text(message: *const c_char) -> String {
    if message.is_null() {
        return "trapped".into();
    }
    unsafe { CStr::from_ptr(message) }
        .to_string_lossy()
        .into_owned()
}

pub fn close(image: u64) {
    if let Some(image) = IMAGES.remove(image)
        && let Some(runtime) = image.runtime
    {
        // Gives back the memory the library's runtime holds for this thread.
        unsafe { (runtime.thread_leave)() }
    }
}

pub fn live_handles() -> usize {
    IMAGES.len()
}

#[test]
fn a_trap_without_a_message_is_still_a_trap() {
    assert_eq!(unsafe { trap_text(std::ptr::null()) }, "trapped");
    assert_eq!(unsafe { trap_text(c"overflow".as_ptr()) }, "overflow");
}
