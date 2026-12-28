//! The C functions `one.core.wasm_host` needs: they compile a Plugin's WebAssembly and run its functions in a sandbox.
//!
//! # What the guest sees
//!
//! An exported function has the type `(input_len: i32) -> i32`. It returns 0, or anything else when it failed. The guest
//! imports these from `env`, and nothing else:
//!
//! - `one_read(ptr, len)` copies out the message that is waiting: the input at first, and later the answer to `one_call`.
//! - `one_write(ptr, len)` sets the output, or says why the function failed. The last one counts.
//! - `one_call(name_ptr, name_len, input_ptr, input_len) -> i32` asks the host for something, such as `db_query`. It
//!   returns the length of the answer `n`, or `-n - 1` when the answer is an error message of `n` bytes.
//!
//! Every call gets an instance of its own, so nothing in the guest's memory outlasts it.
//!
//! # What the host does
//!
//! `one_wasm_start` runs until the guest is done or asks for something. The host answers with `one_wasm_resume`, as often
//! as it says `ASKED`, and frees the call with `one_wasm_end`. No thread waits meanwhile. `one_wasm_call` does all of that
//! with a callback, for a host whose C callbacks can reach what it needs. Blood's can't: they may not use services.
//!
//! # Safety
//!
//! Every pointer must be valid for the length passed with it, and may be null when that's 0. What's written must not
//! overlap what's read. Handles are numbers that are looked up, so an old or made-up one is refused.
#![allow(clippy::missing_safety_doc)]

use std::collections::BTreeMap;
use std::ffi::c_void;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use wasmi::errors::ErrorKind;
use wasmi::{
    Caller, CompilationMode, Config, EnforcedLimits, Engine, Error, Extern, ExternType, Instance, Linker, Memory, Module,
    ResumableCall, ResumableCallHostTrap, Store, StoreLimits, StoreLimitsBuilder, TrapCode, Val,
};

/// The function returned 0. The text is its output.
const DONE: i32 = 0;
/// The guest asks for `name` with the text as input.
const ASKED: i32 = 1;
/// The code crashed. This text, and that of every status below, says why.
const TRAPPED: i32 = -1;
const OUT_OF_FUEL: i32 = -2;
const OUT_OF_MEMORY: i32 = -3;
/// The function returned something other than 0. The text is what it wrote.
const FAILED: i32 = -4;
const BAD_HANDLE: i32 = -5;
/// The module has no function with that name.
const NO_FUNCTION: i32 = -6;
/// Only from `one_wasm_call`: the output is longer than the room for it.
const TOO_LONG: i32 = -7;

const DROPPED: &str = "this module was dropped";

/// What asking the host costs on top of the bytes, so that a loop of requests ends soon.
const ASK_FUEL: u64 = 10_000;
/// The most elements of a guest's tables, which take memory outside its own.
const MAX_TABLE_ELEMENTS: usize = 100_000;

/// Things that C knows by number. 0 is never one.
struct Handles<T> {
    last: u64,
    open: BTreeMap<u64, T>,
}

impl<T> Handles<T> {
    const fn new() -> Self { Handles { last: 0, open: BTreeMap::new() } }

    fn add(&mut self, item: T) -> u64 {
        self.last += 1;
        self.open.insert(self.last, item);
        self.last
    }
}

static MODULES: Mutex<Handles<Arc<Compiled>>> = Mutex::new(Handles::new());
static CALLS: Mutex<Handles<Call>> = Mutex::new(Handles::new());

fn lock<T>(handles: &Mutex<T>) -> MutexGuard<'_, T> { handles.lock().unwrap_or_else(PoisonError::into_inner) }

/// A module and its imports, ready to start. It has an engine of its own because an engine keeps the code of every module
/// it ever compiled, so this way dropping the module frees it.
struct Compiled {
    module: Module,
    linker: Linker<Guest>,
}

/// The host's side of one instance.
struct Guest {
    instance: Option<Instance>,
    limits: StoreLimits,
    /// What `one_read` gives.
    message: Vec<u8>,
    output: Vec<u8>,
    asked: Request,
}

#[derive(Default)]
struct Request {
    name: Vec<u8>,
    input: Vec<u8>,
}

/// One call of a guest's function, and what C can read about it.
#[derive(Default)]
struct Call {
    /// Only while the guest waits for an answer.
    waiting: Option<(Store<Guest>, ResumableCallHostTrap)>,
    name: Vec<u8>,
    text: Vec<u8>,
}

/// Why `one_call` stops the guest: the host has something to answer.
#[derive(Debug)]
struct Asked;

impl std::fmt::Display for Asked {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("it asked the host for something too early") }
}

impl wasmi::errors::HostError for Asked {}

fn compile(wasm: &[u8]) -> Result<Compiled, Error> {
    let mut config = Config::default();
    config
        .consume_fuel(true)
        .compilation_mode(CompilationMode::Eager)
        .enforced_limits(EnforcedLimits::strict())
        // `instantiate` runs constructors itself, so a module needs no start function.
        .allow_start_fn(false)
        // Keeps no stacks around between calls.
        .set_max_cached_stacks(0);
    let engine = Engine::new(&config);
    let module = Module::new(&engine, wasm)?;
    let mut linker = Linker::new(&engine);
    linker.func_wrap("env", "one_read", one_read)?;
    linker.func_wrap("env", "one_write", one_write)?;
    linker.func_wrap("env", "one_call", one_call)?;
    for import in module.imports() {
        let known = matches!((import.module(), import.name()), ("env", "one_read" | "one_write" | "one_call"));
        if !known || !matches!(import.ty(), ExternType::Func(_)) {
            return Err(Error::new(format!("it imports {}.{}, which the host doesn't have", import.module(), import.name())));
        }
    }
    Ok(Compiled { module, linker })
}

fn memory(caller: &Caller<'_, Guest>) -> Result<Memory, Error> {
    caller.get_export("memory").and_then(Extern::into_memory).ok_or_else(|| Error::new("it exports no memory"))
}

/// Takes fuel for work the host does for the guest.
fn spend(caller: &mut Caller<'_, Guest>, fuel: u64) -> Result<(), Error> {
    let left = caller.get_fuel()?.checked_sub(fuel).ok_or(TrapCode::OutOfFuel)?;
    caller.set_fuel(left)
}

fn copy_in(caller: &mut Caller<'_, Guest>, ptr: u32, len: u32) -> Result<Vec<u8>, Error> {
    spend(caller, len.into())?;
    let (at, len) = (ptr as usize, len as usize);
    let data = memory(caller)?.data(&*caller).get(at..at.saturating_add(len)).ok_or(TrapCode::MemoryOutOfBounds)?;
    Ok(data.to_vec())
}

fn one_read(mut caller: Caller<'_, Guest>, ptr: u32, len: u32) -> Result<(), Error> {
    spend(&mut caller, len.into())?;
    let message = std::mem::take(&mut caller.data_mut().message);
    let message = &message[..message.len().min(len as usize)];
    memory(&caller)?.write(&mut caller, ptr as usize, message)?;
    Ok(())
}

fn one_write(mut caller: Caller<'_, Guest>, ptr: u32, len: u32) -> Result<(), Error> {
    let output = copy_in(&mut caller, ptr, len)?;
    caller.data_mut().output = output;
    Ok(())
}

fn one_call(mut caller: Caller<'_, Guest>, name: u32, name_len: u32, input: u32, input_len: u32) -> Result<i32, Error> {
    spend(&mut caller, ASK_FUEL)?;
    let asked = Request { name: copy_in(&mut caller, name, name_len)?, input: copy_in(&mut caller, input, input_len)? };
    caller.data_mut().asked = asked;
    Err(Error::host(Asked))
}

/// Starts `function` with `input` in a new instance, and runs it as far as it gets.
fn start(compiled: &Compiled, function: &str, input: &[u8], fuel: u64, max_memory: usize) -> (i32, Call) {
    let limits = StoreLimitsBuilder::new()
        .memory_size(max_memory)
        .table_elements(MAX_TABLE_ELEMENTS)
        .trap_on_grow_failure(true)
        .build();
    let guest = Guest { instance: None, limits, message: input.to_vec(), output: Vec::new(), asked: Request::default() };
    let mut store = Store::new(compiled.module.engine(), guest);
    store.limiter(|guest| &mut guest.limits);
    let ran = (|| {
        let input_len = i32::try_from(input.len()).map_err(|_| Error::new("the input is too long"))?;
        store.set_fuel(fuel)?;
        let instance = compiled.linker.instantiate_and_start(&mut store, &compiled.module)?;
        store.data_mut().instance = Some(instance);
        if let Ok(construct) = instance.get_typed_func::<(), ()>(&store, "__wasm_call_ctors") { construct.call(&mut store, ())? }
        let Some(function) = instance.get_func(&store, function) else { return Ok(None) };
        let mut returned = [Val::I32(0)];
        let call = function.call_resumable(&mut store, &[Val::I32(input_len)], &mut returned)?;
        Ok(Some((call, returned)))
    })();
    match ran {
        Ok(Some((call, returned))) => settle(store, Ok((call, returned))),
        Ok(None) => (NO_FUNCTION, Call { text: format!("it has no function '{function}'").into_bytes(), ..Call::default() }),
        Err(error) => settle(store, Err(error)),
    }
}

/// Goes on with a call that waits for an answer, and gives any other back as it is.
fn resume(call: Call, answer: &[u8], ok: bool) -> (i32, Call) {
    let Some((mut store, paused)) = call.waiting else { return (BAD_HANDLE, call) };
    let ran = (|| {
        let len = i32::try_from(answer.len()).map_err(|_| Error::new("the host's answer is too long"))?;
        store.data_mut().message = answer.to_vec();
        let mut returned = [Val::I32(0)];
        let call = paused.resume(&mut store, &[Val::I32(if ok { len } else { -len - 1 })], &mut returned)?;
        Ok((call, returned))
    })();
    settle(store, ran)
}

/// What a guest that stopped came to. Its memory goes here, unless it waits for an answer.
fn settle(mut store: Store<Guest>, ran: Result<(ResumableCall, [Val; 1]), Error>) -> (i32, Call) {
    let ended = |status, text| (status, Call { text, ..Call::default() });
    match ran {
        Ok((ResumableCall::Finished, [Val::I32(0)])) => ended(DONE, std::mem::take(&mut store.data_mut().output)),
        Ok((ResumableCall::Finished, _)) => ended(FAILED, std::mem::take(&mut store.data_mut().output)),
        Ok((ResumableCall::HostTrap(paused), _)) if paused.host_error().downcast_ref::<Asked>().is_some() => {
            let Request { name, input } = std::mem::take(&mut store.data_mut().asked);
            (ASKED, Call { waiting: Some((store, paused)), name, text: input })
        }
        Ok((ResumableCall::HostTrap(paused), _)) => trapped(&mut store, &paused.into_host_error()),
        Ok((ResumableCall::OutOfFuel(_), _)) => trapped(&mut store, &TrapCode::OutOfFuel.into()),
        Err(error) => trapped(&mut store, &error),
    }
}

/// Why Blood code crashed, as `blood` says it: `blood trap: bounds_check`. Its modules keep `{ kind, expr, name_ptr,
/// name_len }`, 4 bytes each, at `__blood_last_trap_ptr`. Only a module built with `--symbols` has the function's name.
fn blood_trap(store: &mut Store<Guest>) -> Option<String> {
    let instance = store.data().instance?;
    let memory = instance.get_memory(&*store, "memory")?;
    let find = instance.get_typed_func::<(), u32>(&*store, "__blood_last_trap_ptr").ok()?;
    store.set_fuel(1000).ok()?;
    let at = find.call(&mut *store, ()).ok()? as usize;
    let data = memory.data(&*store);
    let word = |at: usize| Some(u32::from_le_bytes(data.get(at..at + 4)?.try_into().ok()?) as usize);
    let kind = match word(at)? {
        0 => return None,
        1 => "integer_overflow",
        2 => "division_by_zero",
        3 => "shift_out_of_bounds",
        4 => "bounds_check",
        5 => "requires_violation",
        6 => "ensures_violation",
        7 => "arena_out_of_memory",
        9 => "assertion_failed",
        10 => "utf8_boundary",
        other => &format!("kind {other}"),
    };
    match (word(at + 8)?, word(at + 12)?) {
        (_, 0) => Some(format!("blood trap: {kind}")),
        (name, len) => Some(format!("blood trap: {kind} in {}", String::from_utf8_lossy(data.get(name..name + len.min(200))?))),
    }
}

fn trapped(store: &mut Store<Guest>, error: &Error) -> (i32, Call) {
    use wasmi::errors::{FuelError, InstantiationError, MemoryError, TableError};
    let (status, text) = match error.kind() {
        ErrorKind::TrapCode(TrapCode::OutOfFuel) | ErrorKind::Fuel(FuelError::OutOfFuel { .. }) => (OUT_OF_FUEL, "it ran for too long".into()),
        ErrorKind::TrapCode(TrapCode::GrowthOperationLimited)
        | ErrorKind::Table(TableError::ResourceLimiterDeniedAllocation)
        | ErrorKind::Instantiation(
            InstantiationError::FailedToInstantiateMemory(MemoryError::ResourceLimiterDeniedAllocation)
            | InstantiationError::FailedToInstantiateTable(TableError::ResourceLimiterDeniedAllocation),
        ) => (OUT_OF_MEMORY, "it needs too much memory".into()),
        _ => (TRAPPED, blood_trap(store).unwrap_or_else(|| error.to_string())),
    };
    (status, Call { text: text.into_bytes(), ..Call::default() })
}

unsafe fn bytes<'a>(at: *const u8, len: usize) -> &'a [u8] {
    if len == 0 { &[] } else { unsafe { std::slice::from_raw_parts(at, len) } }
}

/// Copies as much of `data` as fits, and sets `len`, which may be null, to how long all of it is.
unsafe fn put(data: &[u8], out: *mut u8, cap: usize, len: *mut usize) {
    let fits = data.len().min(cap);
    unsafe {
        if fits > 0 { std::ptr::copy_nonoverlapping(data.as_ptr(), out, fits) }
        if let Some(len) = len.as_mut() { *len = data.len() }
    }
}

/// Checks and compiles a module, and gives its handle. That's 0 when it can't be used, and then `err` says why.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_wasm_compile(
    wasm: *const u8,
    wasm_len: usize,
    err: *mut u8,
    err_cap: usize,
    err_len: *mut usize,
) -> u64 {
    match compile(unsafe { bytes(wasm, wasm_len) }) {
        Ok(compiled) => lock(&MODULES).add(Arc::new(compiled)),
        Err(error) => {
            unsafe { put(error.to_string().as_bytes(), err, err_cap, err_len) }
            0
        }
    }
}

/// Frees a module. Calls that still run finish first. Says whether there was one.
#[unsafe(no_mangle)]
pub extern "C" fn one_wasm_drop(module: u64) -> i32 { lock(&MODULES).open.remove(&module).is_some().into() }

/// Calls a function of a module, with `fuel` for about as many instructions and at most `max_memory` bytes of memory.
/// Gives a status, and in `call` a handle that `one_wasm_end` has to free, whatever the status is.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_wasm_start(
    module: u64,
    function: *const u8,
    function_len: usize,
    input: *const u8,
    input_len: usize,
    fuel: u64,
    max_memory: usize,
    call: *mut u64,
) -> i32 {
    let compiled = lock(&MODULES).open.get(&module).cloned();
    let (status, made) = match compiled {
        Some(compiled) => {
            let (function, input) = unsafe { (bytes(function, function_len), bytes(input, input_len)) };
            start(&compiled, &String::from_utf8_lossy(function), input, fuel, max_memory)
        }
        None => (BAD_HANDLE, Call { text: DROPPED.into(), ..Call::default() }),
    };
    unsafe { *call = lock(&CALLS).add(made) }
    status
}

/// Answers what the guest asked for, with an error message unless `ok` is 1, and runs it further. Gives a status.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_wasm_resume(call: u64, answer: *const u8, answer_len: usize, ok: i32) -> i32 {
    let Some(taken) = lock(&CALLS).open.remove(&call) else { return BAD_HANDLE };
    let (status, made) = resume(taken, unsafe { bytes(answer, answer_len) }, ok == 1);
    lock(&CALLS).open.insert(call, made);
    status
}

/// Copies the text of a call, or with `name` 1 the name of what the guest asks for. Gives the length of all of it, which
/// may be more than `cap`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_wasm_text(call: u64, name: i32, out: *mut u8, cap: usize) -> usize {
    let calls = lock(&CALLS);
    let Some(call) = calls.open.get(&call) else { return 0 };
    let text = if name == 1 { &call.name } else { &call.text };
    unsafe { put(text, out, cap, std::ptr::null_mut()) }
    text.len()
}

/// Frees a call. A guest that waits for an answer never runs again.
#[unsafe(no_mangle)]
pub extern "C" fn one_wasm_end(call: u64) { drop(lock(&CALLS).open.remove(&call)) }

/// Answers a guest's request. It gives the answer to `one_wasm_answer` with this `reply`, and returns 1, or 0 when the
/// answer is an error message.
type HostCallback = unsafe extern "C" fn(
    ctx: *mut c_void,
    name: *const u8,
    name_len: usize,
    input: *const u8,
    input_len: usize,
    reply: *mut c_void,
) -> i32;

/// Sets the answer to the request a `HostCallback` got `reply` for.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_wasm_answer(reply: *mut c_void, answer: *const u8, answer_len: usize) {
    unsafe { *reply.cast::<Vec<u8>>() = bytes(answer, answer_len).to_vec() }
}

/// Calls a function of a module and gives its status, never `ASKED`: `host` answers what the guest asks for. When the
/// output is longer than `out_cap`, the status is `TOO_LONG` and the output is lost, with what `out_len` says it needs.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_wasm_call(
    module: u64,
    function: *const u8,
    function_len: usize,
    input: *const u8,
    input_len: usize,
    host: HostCallback,
    ctx: *mut c_void,
    fuel: u64,
    max_memory: usize,
    out: *mut u8,
    out_cap: usize,
    out_len: *mut usize,
    err: *mut u8,
    err_cap: usize,
    err_len: *mut usize,
) -> i32 {
    let Some(compiled) = lock(&MODULES).open.get(&module).cloned() else {
        unsafe { put(DROPPED.as_bytes(), err, err_cap, err_len) }
        return BAD_HANDLE;
    };
    let (function, input) = unsafe { (bytes(function, function_len), bytes(input, input_len)) };
    let (mut status, mut call) = start(&compiled, &String::from_utf8_lossy(function), input, fuel, max_memory);
    while status == ASKED {
        let mut answer = Vec::new();
        let ok = unsafe {
            host(ctx, call.name.as_ptr(), call.name.len(), call.text.as_ptr(), call.text.len(), (&raw mut answer).cast())
        };
        (status, call) = resume(call, &answer, ok == 1);
    }
    if status != DONE {
        unsafe { put(&call.text, err, err_cap, err_len) }
        return status;
    }
    unsafe { put(&call.text, out, out_cap, out_len) }
    if call.text.len() > out_cap { TOO_LONG } else { DONE }
}

#[cfg(test)]
mod tests;
