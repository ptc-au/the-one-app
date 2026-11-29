//! The sandbox app's preload for Windows, which the relay (`../relay`) loads into a program before it runs, behind the
//! wall (`--preload`). Chrome's crash handler (Crashpad) makes its pipe in the browser process as
//! `\\.\pipe\crashpad_<pid>_<random>`, and an AppContainer may make a pipe only under `\\.\pipe\LOCAL\`. Chrome has no
//! switch to keep the handler from starting (`--disable-crash-reporter`, `CHROME_CRASHPAD_PIPE_NAME` and a policy were all
//! tried: the browser process always starts it), so every Crashpad pipe name is put under `LOCAL\` in this process: in
//! the imports of `CreateNamedPipeW`, `CreateFileW` and `WaitNamedPipeW` of each module that's loaded (Crashpad is
//! linked into `chrome_elf.dll` and `chrome.dll`, which are loaded later: `LoadLibraryExW` is patched to patch those),
//! and in the value Chrome sets `CHROME_CRASHPAD_PIPE_NAME` to for the processes it starts. Nothing of Chrome's own
//! files is changed, and only its imports in memory: what it depends on is Windows' own API and Crashpad's pipe name,
//! both upstream's protocol.
#![cfg(windows)]

use std::ffi::c_void;
use std::sync::atomic::{AtomicUsize, Ordering};
use windows_sys::Win32::Foundation::{HANDLE, HMODULE, TRUE};

/// Windows' BOOL.
type BOOL = i32;
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::System::Diagnostics::Debug::{IMAGE_DIRECTORY_ENTRY_IMPORT, IMAGE_NT_HEADERS64};
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleHandleW, GetProcAddress, LOAD_LIBRARY_AS_DATAFILE, LOAD_LIBRARY_AS_DATAFILE_EXCLUSIVE, LOAD_LIBRARY_AS_IMAGE_RESOURCE,
};
use windows_sys::Win32::System::Memory::{PAGE_READWRITE, VirtualProtect};
use windows_sys::Win32::System::ProcessStatus::K32EnumProcessModules;
use windows_sys::Win32::System::SystemServices::{DLL_PROCESS_ATTACH, IMAGE_DOS_HEADER, IMAGE_DOS_SIGNATURE, IMAGE_IMPORT_DESCRIPTOR, IMAGE_IMPORT_BY_NAME};
use windows_sys::Win32::System::Threading::GetCurrentProcess;

/// What Windows' own functions were, by their address, kept as numbers so they can be statics.
static CREATE_NAMED_PIPE: AtomicUsize = AtomicUsize::new(0);
static CREATE_FILE: AtomicUsize = AtomicUsize::new(0);
static WAIT_NAMED_PIPE: AtomicUsize = AtomicUsize::new(0);
static SET_ENVIRONMENT_VARIABLE: AtomicUsize = AtomicUsize::new(0);
static LOAD_LIBRARY_EX: AtomicUsize = AtomicUsize::new(0);

const PIPES: &str = r"\\.\pipe\";

unsafe fn text<'a>(name: *const u16) -> &'a [u16] {
    if name.is_null() {
        return &[];
    }
    let mut length = 0;
    while unsafe { *name.add(length) } != 0 {
        length += 1;
    }
    unsafe { std::slice::from_raw_parts(name, length) }
}

fn lower(c: u16) -> u16 {
    if (b'A' as u16..=b'Z' as u16).contains(&c) { c + 32 } else { c }
}

/// Whether `name` starts with `prefix` (lower case), whatever the case.
fn starts(name: &[u16], prefix: &str) -> bool {
    let mut name = name.iter();
    prefix.encode_utf16().all(|p| name.next().is_some_and(|c| lower(*c) == p))
}

/// `\\.\pipe\crashpad_…` as `\\.\pipe\LOCAL\crashpad_…`, null-terminated; `None` for any other name, which is left alone.
fn moved(name: &[u16]) -> Option<Vec<u16>> {
    if !starts(name, PIPES) || !starts(&name[PIPES.len()..], "crashpad_") {
        return None;
    }
    let mut out = name[..PIPES.len()].to_vec();
    out.extend(r"LOCAL\".encode_utf16());
    out.extend(&name[PIPES.len()..]);
    out.push(0);
    Some(out)
}

macro_rules! real {
    ($static:ident, $type:ty) => {
        std::mem::transmute::<usize, $type>($static.load(Ordering::Relaxed))
    };
}

type CreateNamedPipeW = unsafe extern "system" fn(*const u16, u32, u32, u32, u32, u32, u32, *const SECURITY_ATTRIBUTES) -> HANDLE;
type CreateFileW = unsafe extern "system" fn(*const u16, u32, u32, *const SECURITY_ATTRIBUTES, u32, u32, HANDLE) -> HANDLE;
type WaitNamedPipeW = unsafe extern "system" fn(*const u16, u32) -> BOOL;
type SetEnvironmentVariableW = unsafe extern "system" fn(*const u16, *const u16) -> BOOL;
type LoadLibraryExW = unsafe extern "system" fn(*const u16, HANDLE, u32) -> HMODULE;

unsafe extern "system" fn create_named_pipe(name: *const u16, a: u32, b: u32, c: u32, d: u32, e: u32, f: u32, g: *const SECURITY_ATTRIBUTES) -> HANDLE {
    let fixed = moved(unsafe { text(name) });
    let name = fixed.as_ref().map_or(name, |fixed| fixed.as_ptr());
    unsafe { real!(CREATE_NAMED_PIPE, CreateNamedPipeW)(name, a, b, c, d, e, f, g) }
}

unsafe extern "system" fn create_file(name: *const u16, a: u32, b: u32, c: *const SECURITY_ATTRIBUTES, d: u32, e: u32, f: HANDLE) -> HANDLE {
    let fixed = moved(unsafe { text(name) });
    let name = fixed.as_ref().map_or(name, |fixed| fixed.as_ptr());
    unsafe { real!(CREATE_FILE, CreateFileW)(name, a, b, c, d, e, f) }
}

unsafe extern "system" fn wait_named_pipe(name: *const u16, milliseconds: u32) -> BOOL {
    let fixed = moved(unsafe { text(name) });
    let name = fixed.as_ref().map_or(name, |fixed| fixed.as_ptr());
    unsafe { real!(WAIT_NAMED_PIPE, WaitNamedPipeW)(name, milliseconds) }
}

/// Chrome tells the processes it starts where the handler's pipe is by this variable.
unsafe extern "system" fn set_environment_variable(name: *const u16, value: *const u16) -> BOOL {
    const VARIABLE: &str = "CHROME_CRASHPAD_PIPE_NAME";
    let is_pipe = unsafe { text(name) }.iter().copied().eq(VARIABLE.encode_utf16());
    let fixed = if is_pipe { moved(unsafe { text(value) }) } else { None };
    let value = fixed.as_ref().map_or(value, |fixed| fixed.as_ptr());
    unsafe { real!(SET_ENVIRONMENT_VARIABLE, SetEnvironmentVariableW)(name, value) }
}

/// Each module loaded from now on is patched as it comes in, as Chrome's own are.
unsafe extern "system" fn load_library_ex(name: *const u16, file: HANDLE, flags: u32) -> HMODULE {
    let module = unsafe { real!(LOAD_LIBRARY_EX, LoadLibraryExW)(name, file, flags) };
    let data = LOAD_LIBRARY_AS_DATAFILE | LOAD_LIBRARY_AS_IMAGE_RESOURCE | LOAD_LIBRARY_AS_DATAFILE_EXCLUSIVE;
    if !module.is_null() && flags & data == 0 {
        unsafe { patch(module) };
    }
    module
}

/// Puts ours where `module` imports the functions above, by name.
unsafe fn patch(module: HMODULE) {
    let base = module as *const u8;
    let dos = base as *const IMAGE_DOS_HEADER;
    if unsafe { (*dos).e_magic } != IMAGE_DOS_SIGNATURE {
        return;
    }
    let nt = unsafe { &*(base.offset((*dos).e_lfanew as isize) as *const IMAGE_NT_HEADERS64) };
    let directory = nt.OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT as usize];
    if directory.VirtualAddress == 0 {
        return;
    }
    let mut import = unsafe { base.add(directory.VirtualAddress as usize) } as *const IMAGE_IMPORT_DESCRIPTOR;
    while unsafe { (*import).Name } != 0 {
        let names = unsafe { (*import).Anonymous.OriginalFirstThunk };
        let mut name = unsafe { base.add(if names != 0 { names } else { (*import).FirstThunk } as usize) } as *const usize;
        let mut slot = unsafe { base.add((*import).FirstThunk as usize) } as *mut usize;
        while unsafe { *name } != 0 {
            // An import by ordinal has the top bit set.
            if unsafe { *name } & (1 << (usize::BITS - 1)) == 0 {
                let function = unsafe { std::ffi::CStr::from_ptr((*(base.add(*name) as *const IMAGE_IMPORT_BY_NAME)).Name.as_ptr() as *const _) };
                let ours = match function.to_bytes() {
                    b"CreateNamedPipeW" => create_named_pipe as *const () as usize,
                    b"CreateFileW" => create_file as *const () as usize,
                    b"WaitNamedPipeW" => wait_named_pipe as *const () as usize,
                    b"SetEnvironmentVariableW" => set_environment_variable as *const () as usize,
                    b"LoadLibraryExW" => load_library_ex as *const () as usize,
                    _ => 0,
                };
                if ours != 0 {
                    let mut was = 0;
                    if unsafe { VirtualProtect(slot as *const c_void, size_of::<usize>(), PAGE_READWRITE, &mut was) } != 0 {
                        unsafe {
                            *slot = ours;
                            VirtualProtect(slot as *const c_void, size_of::<usize>(), was, &mut was);
                        }
                    }
                }
            }
            name = unsafe { name.add(1) };
            slot = unsafe { slot.add(1) };
        }
        import = unsafe { import.add(1) };
    }
}

unsafe fn windows_function(module: &str, function: &[u8]) -> usize {
    let module: Vec<u16> = module.encode_utf16().chain([0]).collect();
    unsafe { GetProcAddress(GetModuleHandleW(module.as_ptr()), function.as_ptr()) }.map_or(0, |f| f as usize)
}

#[unsafe(no_mangle)]
pub unsafe extern "system" fn DllMain(this: HMODULE, reason: u32, _reserved: *mut c_void) -> BOOL {
    if reason == DLL_PROCESS_ATTACH {
        unsafe {
            CREATE_NAMED_PIPE.store(windows_function("kernelbase.dll", b"CreateNamedPipeW\0"), Ordering::Relaxed);
            CREATE_FILE.store(windows_function("kernelbase.dll", b"CreateFileW\0"), Ordering::Relaxed);
            WAIT_NAMED_PIPE.store(windows_function("kernelbase.dll", b"WaitNamedPipeW\0"), Ordering::Relaxed);
            SET_ENVIRONMENT_VARIABLE.store(windows_function("kernelbase.dll", b"SetEnvironmentVariableW\0"), Ordering::Relaxed);
            LOAD_LIBRARY_EX.store(windows_function("kernelbase.dll", b"LoadLibraryExW\0"), Ordering::Relaxed);
            let mut modules = [std::ptr::null_mut(); 1024];
            let mut needed = 0;
            if K32EnumProcessModules(GetCurrentProcess(), modules.as_mut_ptr(), size_of_val(&modules) as u32, &mut needed) != 0 {
                for loaded in modules.iter().take(needed as usize / size_of::<HMODULE>()) {
                    if *loaded != this {
                        patch(*loaded);
                    }
                }
            }
        }
    }
    TRUE
}
