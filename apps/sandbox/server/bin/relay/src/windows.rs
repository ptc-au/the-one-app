//! Starting the program on Windows, which knows two more things than a Mac or Linux does.
//!
//! The shell's folders: a program asks the shell where `LocalAppData` and `RoamingAppData` are, and in the wall the shell
//! builds them under the run's own folder and answers with an error until they exist. Chrome takes that error to mean it's
//! using the default data directory, and refuses to open its DevTools port. So both are made first, as the shell makes a
//! known folder (`KF_FLAG_CREATE`).
//!
//! A library loaded first (`--preload`): the program starts suspended, and loading the library is queued on its first
//! thread, which runs it after the program's own imports are loaded and before its entry point (an "early bird" APC).
use std::ffi::{OsStr, c_void};
use std::os::windows::ffi::OsStrExt;
use std::{mem, ptr};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::Diagnostics::Debug::WriteProcessMemory;
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows_sys::Win32::System::Memory::{MEM_COMMIT, MEM_RESERVE, PAGE_READWRITE, VirtualAllocEx};
use windows_sys::Win32::System::Threading::{
    CREATE_SUSPENDED, CreateProcessW, GetExitCodeProcess, INFINITE, PROCESS_INFORMATION, QueueUserAPC, ResumeThread, STARTF_USESTDHANDLES,
    STARTUPINFOW, TerminateProcess, WaitForSingleObject,
};
use windows_sys::Win32::UI::Shell::{FOLDERID_LocalAppData, FOLDERID_RoamingAppData, KF_FLAG_CREATE, SHGetKnownFolderPath};

fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain([0]).collect()
}

/// A command line as Windows' own `CommandLineToArgvW` reads it back.
fn command_line(words: &[String]) -> Vec<u16> {
    let mut line = String::new();
    for word in words {
        if !line.is_empty() {
            line.push(' ');
        }
        if !word.is_empty() && !word.contains([' ', '\t', '"']) {
            line.push_str(word);
            continue;
        }
        line.push('"');
        let mut slashes = 0;
        for c in word.chars() {
            match c {
                '\\' => slashes += 1,
                '"' => {
                    line.push_str(&"\\".repeat(slashes * 2 + 1));
                    line.push('"');
                    slashes = 0;
                }
                c => {
                    line.push_str(&"\\".repeat(slashes));
                    line.push(c);
                    slashes = 0;
                }
            }
        }
        line.push_str(&"\\".repeat(slashes * 2));
        line.push('"');
    }
    wide(line)
}

pub fn run(program: &str, args: Vec<String>, preload: Option<&str>) -> i32 {
    unsafe {
        for folder in [&FOLDERID_LocalAppData, &FOLDERID_RoamingAppData] {
            let mut path = ptr::null_mut();
            SHGetKnownFolderPath(folder, KF_FLAG_CREATE as u32, ptr::null_mut(), &mut path);
            CoTaskMemFree(path as *const c_void);
        }
    }
    let Some(library) = preload else {
        return match std::process::Command::new(program).args(args).status() {
            Ok(status) => status.code().unwrap_or(1),
            Err(why) => {
                eprintln!("relay: couldn't start {program}: {why}");
                126
            }
        };
    };
    match unsafe { started(program, args, library) } {
        Ok(code) => code,
        Err(why) => {
            eprintln!("relay: {why}");
            126
        }
    }
}

unsafe fn started(program: &str, args: Vec<String>, library: &str) -> Result<i32, String> {
    let mut words = vec![program.to_string()];
    words.extend(args);
    let mut line = command_line(&words);
    let mut startup: STARTUPINFOW = unsafe { mem::zeroed() };
    startup.cb = size_of::<STARTUPINFOW>() as u32;
    startup.dwFlags = STARTF_USESTDHANDLES;
    unsafe {
        startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    }
    let mut process: PROCESS_INFORMATION = unsafe { mem::zeroed() };
    // It inherits this program's token, which in the wall is the AppContainer's.
    if unsafe { CreateProcessW(wide(program).as_ptr(), line.as_mut_ptr(), ptr::null(), ptr::null(), 1, CREATE_SUSPENDED, ptr::null(), ptr::null(), &startup, &mut process) } == 0 {
        return Err(format!("couldn't start {program}: error {}", unsafe { GetLastError() }));
    }
    let stop = |why: String| {
        unsafe { TerminateProcess(process.hProcess, 1) };
        Err(why)
    };
    let name = wide(library);
    let bytes = name.len() * size_of::<u16>();
    let remote = unsafe { VirtualAllocEx(process.hProcess, ptr::null(), bytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE) };
    if remote.is_null() || unsafe { WriteProcessMemory(process.hProcess, remote, name.as_ptr() as *const c_void, bytes, ptr::null_mut()) } == 0 {
        return stop(format!("couldn't put {library}'s name in {program}: error {}", unsafe { GetLastError() }));
    }
    let kernel32 = wide("kernel32.dll");
    let load = unsafe { GetProcAddress(GetModuleHandleW(kernel32.as_ptr()), c"LoadLibraryW".as_ptr() as *const u8) };
    let Some(load) = load else { return stop("no LoadLibraryW".into()) };
    // `LoadLibraryW(<the name>)`, run on the program's first thread once it starts, before anything of its own.
    if unsafe { QueueUserAPC(Some(mem::transmute::<unsafe extern "system" fn() -> isize, unsafe extern "system" fn(usize)>(load)), process.hThread, remote as usize) } == 0 {
        return stop(format!("couldn't queue {library} to load into {program}: error {}", unsafe { GetLastError() }));
    }
    unsafe {
        ResumeThread(process.hThread);
        WaitForSingleObject(process.hProcess, INFINITE);
    }
    let mut code = 0;
    unsafe {
        GetExitCodeProcess(process.hProcess, &mut code);
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess as HANDLE);
    }
    Ok(code as i32)
}
