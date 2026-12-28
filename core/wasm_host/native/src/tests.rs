use std::ffi::c_void;
use std::ptr::{null, null_mut};

use super::*;

const FUEL: u64 = 1_000_000;
const MEMORY: usize = 1 << 20;

const GUEST: &str = r#"(module
    (import "env" "one_read" (func $read (param i32 i32)))
    (import "env" "one_write" (func $write (param i32 i32)))
    (import "env" "one_call" (func $call (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (global $calls (mut i32) (i32.const 0))
    (data (i32.const 0) "db_query")
    (func (export "echo") (param $n i32) (result i32)
        (call $read (i32.const 100) (local.get $n))
        (call $write (i32.const 100) (local.get $n))
        (i32.const 0))
    ;; Asks the host with its input, and gives back the answer. An error message makes it fail.
    (func (export "ask") (param $n i32) (result i32)
        (local $got i32) (local $failed i32)
        (call $read (i32.const 100) (local.get $n))
        (local.set $got (call $call (i32.const 0) (i32.const 8) (i32.const 100) (local.get $n)))
        (if (i32.lt_s (local.get $got) (i32.const 0)) (then
            (local.set $got (i32.sub (i32.const -1) (local.get $got)))
            (local.set $failed (i32.const 1))))
        (call $read (i32.const 100) (local.get $got))
        (call $write (i32.const 100) (local.get $got))
        (local.get $failed))
    ;; Fails when anything is left from an earlier call.
    (func (export "count") (param i32) (result i32)
        (global.set $calls (i32.add (global.get $calls) (i32.const 1)))
        (i32.sub (global.get $calls) (i32.const 1)))
    (func (export "spin") (param i32) (result i32) (loop (br 0)) (unreachable))
    (func (export "ask_forever") (param i32) (result i32)
        (loop (drop (call $call (i32.const 0) (i32.const 8) (i32.const 0) (i32.const 0))) (br 0)) (unreachable))
    (func (export "write_forever") (param i32) (result i32)
        (loop (call $write (i32.const 0) (i32.const 65536)) (br 0)) (unreachable))
    (func (export "hoard") (param i32) (result i32)
        (loop (drop (memory.grow (i32.const 1))) (br 0)) (unreachable))
    (func $deep (export "deep") (param i32) (result i32) (i32.add (i32.const 1) (call $deep (local.get 0))))
    (func (export "outside") (param i32) (result i32) (call $write (i32.const 65530) (i32.const 10)) (i32.const 0))
    (func (export "crash") (param i32) (result i32) (unreachable))
    (func (export "wrong_type") (param i64))
)"#;

/// Compiles without C in between, and gives the error.
fn compile_error(wat: &str) -> String { compile(&wat::parse_str(wat).unwrap()).err().unwrap().to_string() }

struct Loaded(u64);

impl Loaded {
    fn new() -> Self {
        let wasm = wat::parse_str(GUEST).unwrap();
        let handle = unsafe { one_wasm_compile(wasm.as_ptr(), wasm.len(), null_mut(), 0, null_mut()) };
        assert_ne!(handle, 0);
        Loaded(handle)
    }

    /// Calls through the callback, which answers `db_query` with its input twice, and `no` with an error.
    fn call(&self, function: &str, input: &str) -> (i32, String) { self.call_into(function, input, &mut [0; 256]) }

    fn call_into(&self, function: &str, input: &str, out: &mut [u8]) -> (i32, String) {
        let (mut out_len, mut err, mut err_len) = (0, [0; 256], 0);
        let mut asked = 0u32;
        let status = unsafe {
            one_wasm_call(
                self.0, function.as_ptr(), function.len(), input.as_ptr(), input.len(), twice, (&raw mut asked).cast(), FUEL,
                MEMORY, out.as_mut_ptr(), out.len(), &mut out_len, err.as_mut_ptr(), err.len(), &mut err_len,
            )
        };
        let said = if status == DONE { &out[..out_len] } else { &err[..err_len] };
        (status, String::from_utf8_lossy(said).into_owned())
    }

    fn start(&self, function: &str, input: &str) -> (i32, u64) {
        let mut call = 0;
        let (function, input) = (function.as_bytes(), input.as_bytes());
        let status = unsafe {
            one_wasm_start(self.0, function.as_ptr(), function.len(), input.as_ptr(), input.len(), FUEL, MEMORY, &mut call)
        };
        (status, call)
    }
}

impl Drop for Loaded {
    fn drop(&mut self) { one_wasm_drop(self.0); }
}

unsafe extern "C" fn twice(
    ctx: *mut c_void, name: *const u8, name_len: usize, input: *const u8, input_len: usize, reply: *mut c_void,
) -> i32 {
    unsafe {
        *ctx.cast::<u32>() += 1;
        assert_eq!(bytes(name, name_len), b"db_query");
        let input = bytes(input, input_len);
        if input == b"no" {
            one_wasm_answer(reply, b"not allowed".as_ptr(), 11);
            return 0;
        }
        let answer = [input, input].concat();
        one_wasm_answer(reply, answer.as_ptr(), answer.len());
    }
    1
}

fn text(call: u64, name: i32) -> String {
    let len = unsafe { one_wasm_text(call, name, null_mut(), 0) };
    let mut out = vec![0; len];
    assert_eq!(unsafe { one_wasm_text(call, name, out.as_mut_ptr(), len) }, len);
    String::from_utf8(out).unwrap()
}

#[test]
fn input_goes_in_and_output_comes_out() {
    let guest = Loaded::new();
    assert_eq!(guest.call("echo", "hello"), (DONE, "hello".into()));
    assert_eq!(guest.call("echo", ""), (DONE, "".into()));
}

#[test]
fn the_callback_answers_the_guest() {
    let guest = Loaded::new();
    assert_eq!(guest.call("ask", "ab"), (DONE, "abab".into()));
    assert_eq!(guest.call("ask", "no"), (FAILED, "not allowed".into()));
}

#[test]
fn a_call_waits_for_its_answer() {
    let guest = Loaded::new();
    let (status, call) = guest.start("ask", "select");
    assert_eq!((status, text(call, 1), text(call, 0)), (ASKED, "db_query".into(), "select".into()));
    // Dropping the module doesn't end what runs.
    assert_eq!(one_wasm_drop(guest.0), 1);
    assert_eq!(unsafe { one_wasm_resume(call, b"rows".as_ptr(), 4, 1) }, DONE);
    assert_eq!(text(call, 0), "rows");
    assert_eq!(unsafe { one_wasm_resume(call, null(), 0, 1) }, BAD_HANDLE);
    one_wasm_end(call);
    assert_eq!(unsafe { one_wasm_resume(call, null(), 0, 1) }, BAD_HANDLE);
    assert_eq!(unsafe { one_wasm_text(call, 0, null_mut(), 0) }, 0);
}

#[test]
fn a_dropped_module_is_refused() {
    let guest = Loaded::new();
    assert_eq!(one_wasm_drop(guest.0), 1);
    assert_eq!(one_wasm_drop(guest.0), 0);
    assert_eq!(guest.call("echo", "").0, BAD_HANDLE);
    let (status, call) = guest.start("echo", "");
    assert_eq!(status, BAD_HANDLE);
    one_wasm_end(call);
}

#[test]
fn nothing_outlasts_a_call() {
    let guest = Loaded::new();
    for _ in 0..3 { assert_eq!(guest.call("count", ""), (DONE, "".into())) }
}

#[test]
fn the_limits_hold() {
    let guest = Loaded::new();
    for function in ["spin", "ask_forever", "write_forever"] { assert_eq!(guest.call(function, "").0, OUT_OF_FUEL, "{function}") }
    assert_eq!(guest.call("hoard", ""), (OUT_OF_MEMORY, "it needs too much memory".into()));
    for function in ["deep", "outside", "crash", "wrong_type"] {
        let (status, why) = guest.call(function, "");
        assert_eq!(status, TRAPPED, "{function}");
        assert_ne!(why, "", "{function}");
    }
    assert_eq!(guest.call("nope", ""), (NO_FUNCTION, "it has no function 'nope'".into()));
}

#[test]
fn a_module_that_starts_too_big_runs_out_of_memory() {
    let wasm = wat::parse_str(r#"(module (memory (export "memory") 17) (func (export "f") (param i32) (result i32) (i32.const 0)))"#).unwrap();
    assert_eq!(start(&compile(&wasm).unwrap(), "f", b"", FUEL, MEMORY).0, OUT_OF_MEMORY);
}

#[test]
fn output_that_does_not_fit_says_how_long_it_is() {
    let guest = Loaded::new();
    let mut out = [0; 2];
    assert_eq!(guest.call_into("echo", "hello", &mut out).0, TOO_LONG);
    assert_eq!(&out, b"he");
}

#[test]
fn bad_modules_are_refused() {
    assert!(compile(b"not wasm").is_err());
    assert!(compile_error(r#"(module (import "env" "open_file" (func)))"#).contains("env.open_file"));
    assert!(compile_error(r#"(module (import "env" "one_read" (memory 1)))"#).contains("env.one_read"));
    let mut err = [0; 8];
    let mut len = 0;
    assert_eq!(unsafe { one_wasm_compile(b"no".as_ptr(), 2, err.as_mut_ptr(), err.len(), &mut len) }, 0);
    assert!(len > 8);
}
