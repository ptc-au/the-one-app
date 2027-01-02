use std::cell::RefCell;
use std::ffi::{CStr, c_char};
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::mem::ManuallyDrop;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use libloading::Library;
use object::read::elf::{FileHeader, ProgramHeader};
use object::read::macho::{FatArch, MachHeader, MachOFatFile32, MachOFatFile64, Segment};
use object::{Endianness, FileKind, elf, macho};

use crate::error::{Code, Error, Result};
use crate::handles::Table;

static IMAGES: Table<Image> = Table::new("dynamic library");

/// Blood's `core.plugin_host` has the same limit.
pub const MAX_PLUGIN_BINARY_BYTES: u64 = 32 * 1024 * 1024;

thread_local! {
    /// Libraries with their own runtime that this thread called, and that still hold memory for it.
    static ENTERED: RefCell<Vec<Arc<Image>>> = const { RefCell::new(Vec::new()) };
}

type Entry = unsafe extern "C" fn(*const u8, usize, *mut u8, usize) -> u64;

struct Image {
    library: ManuallyDrop<Library>,
    entry: Entry,
    runtime: Option<OwnRuntime>,
    closed: AtomicBool,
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
    leave_closed();
    check_complete(path)?;
    let library = load(path).map_err(|e| Error::invalid(with_source(&e)))?;
    let entry = unsafe { library.get::<Entry>(entry.as_bytes()) }
        .map(|symbol| *symbol)
        .map_err(|e| Error::invalid(with_source(&e)))?;
    let runtime = own_runtime(&library);
    Ok(IMAGES.insert(Image {
        library: ManuallyDrop::new(library),
        entry,
        runtime,
        closed: AtomicBool::new(false),
    }))
}

/// Refuses a library that was only partly downloaded. The system maps one without complaint, and the
/// app dies of `SIGBUS` once it touches a part that isn't there.
fn check_complete(path: &str) -> Result<()> {
    // The loader would look for any other path in `LD_LIBRARY_PATH` and the system's directories.
    if !Path::new(path).is_absolute() {
        return Err(Error::invalid(format!("{path} is not an absolute path")));
    }
    let file = read_library(path)?;
    is_complete(&file).ok_or_else(|| Error::invalid(format!("{path} is incomplete or damaged")))
}

fn read_library(path: &str) -> Result<Vec<u8>> {
    let unreadable = |e| Error::invalid(format!("{path}: {e}"));
    let file = open_nofollow(path).map_err(unreadable)?;
    let metadata = file.metadata().map_err(unreadable)?;
    if !metadata.is_file() {
        return Err(Error::invalid(format!("{path} is not a regular file")));
    }
    let too_large = || {
        Error::invalid(format!(
            "{path} is over the {MAX_PLUGIN_BINARY_BYTES} byte limit"
        ))
    };
    if metadata.len() > MAX_PLUGIN_BINARY_BYTES {
        return Err(too_large());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    // The file may have grown since.
    file.take(MAX_PLUGIN_BINARY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(unreadable)?;
    if bytes.len() as u64 > MAX_PLUGIN_BINARY_BYTES {
        return Err(too_large());
    }
    Ok(bytes)
}

/// Fails on a symlink, and doesn't wait for a writer when the path is a pipe.
#[cfg(unix)]
fn open_nofollow(path: &str) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

/// Opens a symlink itself, which then isn't a regular file.
#[cfg(windows)]
fn open_nofollow(path: &str) -> std::io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

fn is_complete(file: &[u8]) -> Option<()> {
    match FileKind::parse(file) {
        Ok(FileKind::Elf64) => is_complete_elf(file),
        Ok(FileKind::MachO64) => is_complete_macho(file),
        Ok(FileKind::MachOFat32) => has_slices(file, MachOFatFile32::parse(file).ok()?.arches()),
        Ok(FileKind::MachOFat64) => has_slices(file, MachOFatFile64::parse(file).ok()?.arches()),
        _ => Some(()),
    }
}

fn is_complete_elf(file: &[u8]) -> Option<()> {
    let header = elf::FileHeader64::<Endianness>::parse(file).ok()?;
    let endian = header.endian().ok()?;
    // Linkers put the section headers last, so this alone notices most cuts.
    header.section_headers(endian, file).ok()?;
    for segment in header.program_headers(endian, file).ok()? {
        segment.data(endian, file).ok()?;
    }
    Some(())
}

fn is_complete_macho(file: &[u8]) -> Option<()> {
    let header = macho::MachHeader64::<Endianness>::parse(file, 0).ok()?;
    let endian = header.endian().ok()?;
    let mut commands = header.load_commands(endian, file, 0).ok()?;
    while let Some(command) = commands.next().ok()? {
        if let Some((segment, _)) = command.segment_64().ok()? {
            segment.data(endian, file).ok()?;
        }
    }
    Some(())
}

fn has_slices(file: &[u8], slices: &[impl FatArch]) -> Option<()> {
    for slice in slices {
        is_complete(slice.data(file).ok()?)?;
    }
    Some(())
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
    if image.runtime.is_some() {
        enter(&image);
    }
    let result = call_image(&image, input, out);
    // The library may have been closed during the call.
    leave_closed();
    result
}

fn call_image(image: &Image, input: &[u8], out: &mut [u8]) -> Result<u64> {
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
    if let Some(image) = IMAGES.remove(image) {
        image.closed.store(true, Ordering::Release);
    }
    leave_closed();
}

fn enter(image: &Arc<Image>) {
    ENTERED.with_borrow_mut(|entered| {
        if !entered.iter().any(|one| Arc::ptr_eq(one, image)) {
            entered.push(image.clone());
        }
    });
}

/// Gives back the memory that closed libraries' runtimes hold for this thread. Each thread has to do
/// that for itself, outside of any call, so a library closed on another thread waits for this one's
/// next use of any library. If there is none, the runtime's own hook does it when the thread ends.
fn leave_closed() {
    let closed: Vec<_> = ENTERED.with_borrow_mut(|entered| {
        entered
            .extract_if(.., |image| image.closed.load(Ordering::Acquire))
            .collect()
    });
    for runtime in closed.iter().filter_map(|image| image.runtime) {
        // SAFETY: this thread called the library, is in no call of it now, and it is never unmapped.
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

/// A Mach-O library with one segment of 100 bytes after its headers.
#[cfg(test)]
fn tiny_macho() -> Vec<u8> {
    const HEADERS: u32 = 32 + 72;
    let mut file = Vec::new();
    // Magic, CPU and its subtype, MH_DYLIB, one command of 72 bytes, flags, reserved.
    for word in [0xfeed_facf, 0x0100_000c, 0, 6, 1, 72, 0, 0] {
        file.extend_from_slice(&u32::to_le_bytes(word));
    }
    // LC_SEGMENT_64 and its size.
    for word in [0x19, 72] {
        file.extend_from_slice(&u32::to_le_bytes(word));
    }
    file.extend_from_slice(b"__TEXT\0\0\0\0\0\0\0\0\0\0");
    // Address, size, file offset, file size.
    for long in [0, 4096, HEADERS.into(), 100] {
        file.extend_from_slice(&u64::to_le_bytes(long));
    }
    // Protections, no sections, flags.
    file.extend_from_slice(&[0; 16]);
    file.extend_from_slice(&[7; 100]);
    file
}

#[test]
fn a_cut_macho_library_is_noticed_also_inside_a_universal_one() {
    let whole = tiny_macho();
    assert!(is_complete(&whole).is_some());
    for len in 32..whole.len() {
        assert!(is_complete(&whole[..len]).is_none(), "{len} bytes");
    }

    // Magic, one slice: CPU, subtype, offset, size, alignment.
    let mut universal = Vec::new();
    for word in [0xcafe_babe, 1, 0x0100_000c, 0, 28, whole.len() as u32, 0] {
        universal.extend_from_slice(&u32::to_be_bytes(word));
    }
    universal.extend_from_slice(&whole);
    assert!(is_complete(&universal).is_some());
    assert!(is_complete(&universal[..universal.len() - 1]).is_none());
}
