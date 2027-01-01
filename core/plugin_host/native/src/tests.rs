use std::ptr::{null, null_mut};

use super::*;
use error::Code;

const PAGE: u64 = 65_536;

// `blood_alloc` only ever moves forward, and grows the memory for a large request.
const GUEST: &str = r#"(module
    (memory (export "memory") 2)
    (global $next (mut i32) (i32.const 1024))
    (global $calls (mut i32) (i32.const 0))
    (func (export "blood_alloc") (param $len i32) (param $align i32) (result i32)
        (local $at i32)
        (local.set $at (global.get $next))
        (if (i32.gt_u (local.get $len) (i32.const 60000))
            (then (drop (memory.grow (i32.const 16)))))
        (global.set $next (i32.add (local.get $at) (local.get $len)))
        (local.get $at))
    (func (export "blood_free") (param i32 i32))
    (func (export "echo") (param $in i32) (param $len i32) (param $out i32) (param $cap i32) (result i64)
        (if (i32.le_u (local.get $len) (local.get $cap))
            (then (memory.copy (local.get $out) (local.get $in) (local.get $len))))
        (i64.extend_i32_u (local.get $len)))
    (func (export "count") (param i32 i32 i32 i32) (result i64)
        (global.set $calls (i32.add (global.get $calls) (i32.const 1)))
        (i64.extend_i32_u (i32.add (global.get $calls) (i32.const 1000))))
    (func (export "spin") (param i32 i32 i32 i32) (result i64) (loop $again (br $again)) (unreachable))
    (func (export "trap") (param i32 i32 i32 i32) (result i64) (unreachable)))"#;

fn engine(wat: &str) -> u64 {
    let wasm = wat::parse_str(wat).unwrap();
    unsafe { one_wasm_engine_new(wasm.as_ptr(), wasm.len()) }
}

fn instance(max_memory: u64, fuel: u64) -> u64 {
    let engine = engine(GUEST);
    let instance = one_wasm_instance_new(engine, max_memory, fuel);
    one_wasm_engine_free(engine);
    assert_ne!(instance, 0);
    instance
}

fn call(instance: u64, name: &str, input: &[u8], out: &mut [u8]) -> i64 {
    unsafe {
        one_wasm_instance_call(
            instance,
            name.as_ptr(),
            name.len(),
            input.as_ptr(),
            input.len(),
            out.as_mut_ptr(),
            out.len(),
        )
    }
}

fn last_error() -> String {
    let len = unsafe { one_wasm_last_error(null_mut(), 0) };
    let mut out = vec![0; len as usize];
    assert_eq!(
        unsafe { one_wasm_last_error(out.as_mut_ptr(), out.len()) },
        len
    );
    String::from_utf8(out).unwrap()
}

#[test]
fn output_is_copied_only_when_it_fits() {
    let guest = instance(4 * PAGE, 100_000);
    let mut out = [0; 5];
    assert_eq!(call(guest, "echo", b"hello", &mut out), 5);
    assert_eq!(&out, b"hello");
    assert_eq!(call(guest, "echo", b"longer", &mut out), 6);
    assert_eq!(&out, b"hello");
    assert_eq!(call(guest, "echo", b"", &mut []), 0);
    one_wasm_instance_free(guest);
}

#[test]
fn a_guest_that_fails_is_replaced() {
    let guest = instance(4 * PAGE, 100_000);
    assert_eq!(call(guest, "count", b"", &mut []), 1001);
    assert_eq!(call(guest, "count", b"", &mut []), 1002);
    assert_eq!(call(guest, "trap", b"", &mut []), Code::Trapped as i64);
    assert_eq!(call(guest, "count", b"", &mut []), 1001);
    assert_eq!(call(guest, "spin", b"", &mut []), Code::OutOfFuel as i64);
    assert_eq!(call(guest, "count", b"", &mut []), 1001);
    let large = vec![0; 70_000];
    assert_eq!(
        call(guest, "echo", &large, &mut []),
        Code::OutOfMemory as i64
    );
    assert_eq!(call(guest, "count", b"", &mut []), 1001);
    one_wasm_instance_free(guest);
}

#[test]
fn limits_apply_from_the_start() {
    let guest = instance(PAGE, 100_000);
    assert_eq!(call(guest, "echo", b"", &mut []), Code::OutOfMemory as i64);
    one_wasm_instance_free(guest);
    let guest = instance(4 * PAGE, 1);
    assert_eq!(call(guest, "echo", b"", &mut []), Code::OutOfFuel as i64);
    one_wasm_instance_free(guest);
}

#[test]
fn unusable_modules_are_refused() {
    assert_eq!(unsafe { one_wasm_engine_new(b"not wasm".as_ptr(), 8) }, 0);
    assert_eq!(one_wasm_last_error_code(), Code::Invalid as i32);
    assert_eq!(engine(r#"(module (import "env" "now" (func)))"#), 0);
    assert!(last_error().contains("env.now"));
    let empty = engine("(module)");
    let guest = one_wasm_instance_new(empty, PAGE, 1000);
    assert_eq!(call(guest, "echo", b"", &mut []), Code::Invalid as i64);
    assert!(last_error().contains("no memory"));
    one_wasm_instance_free(guest);
    one_wasm_engine_free(empty);
}

#[test]
fn a_missing_function_is_an_error() {
    let guest = instance(4 * PAGE, 100_000);
    assert_eq!(call(guest, "nope", b"", &mut []), Code::Invalid as i64);
    one_wasm_instance_free(guest);
}

#[test]
fn freed_handles_are_refused() {
    let engine = engine(GUEST);
    let guest = one_wasm_instance_new(engine, 4 * PAGE, 100_000);
    one_wasm_instance_free(guest);
    one_wasm_instance_free(guest);
    assert_eq!(call(guest, "echo", b"", &mut []), Code::NotFound as i64);
    one_wasm_engine_free(engine);
    assert_eq!(one_wasm_instance_new(engine, PAGE, 1), 0);
    assert_eq!(one_wasm_last_error_code(), Code::NotFound as i32);
}

#[test]
fn bad_pointers_are_refused() {
    assert_eq!(unsafe { one_wasm_engine_new(null(), 1) }, 0);
    assert_eq!(last_error(), "null pointer");
    let byte = [0u8];
    assert_eq!(unsafe { one_wasm_engine_new(byte.as_ptr(), usize::MAX) }, 0);
    assert_eq!(last_error(), "length is too large");
    assert_eq!(
        unsafe { one_wasm_last_error(null_mut(), 1) },
        Code::Invalid as i32
    );
}

#[test]
fn a_panic_becomes_an_error() {
    assert_eq!(handle(|| panic!("boom")), 0);
    assert_eq!(one_wasm_last_error_code(), Code::Native as i32);
    assert_eq!(last_error(), "panic: boom");
}

#[test]
fn a_library_that_cannot_load_is_an_error() {
    let (path, entry) = ("/nonexistent/plugin.so", "one_plugin_call");
    let image = unsafe { one_dylib_open(path.as_ptr(), path.len(), entry.as_ptr(), entry.len()) };
    assert_eq!(image, 0);
    assert!(
        last_error().contains("/nonexistent/plugin.so"),
        "{}",
        last_error()
    );
    assert_eq!(
        unsafe { one_dylib_call(1, null(), 0, null_mut(), 0) },
        Code::NotFound as i64
    );
}
