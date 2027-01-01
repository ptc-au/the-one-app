use std::ptr::{null, null_mut};

use super::*;
use crate::abi::{one_native_last_error, one_native_last_error_code};
use crate::error::Code;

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
    let len = unsafe { one_native_last_error(null_mut(), 0) };
    let mut out = vec![0; len as usize];
    assert_eq!(
        unsafe { one_native_last_error(out.as_mut_ptr(), out.len()) },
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
    assert_eq!(one_native_last_error_code(), Code::Invalid as i32);
    assert_eq!(engine(r#"(module (import "env" "now" (func)))"#), 0);
    assert!(last_error().contains("env.now"));
    let empty = engine("(module)");
    let guest = one_wasm_instance_new(empty, PAGE, 1000);
    assert_eq!(call(guest, "echo", b"", &mut []), Code::Invalid as i64);
    assert!(last_error().contains("no memory"));
    one_wasm_instance_free(guest);
    one_wasm_engine_free(empty);
}

/// The guest, with further declarations before its own memory.
fn guest_with(declarations: &str) -> i64 {
    let engine = engine(&GUEST.replacen("(module", &format!("(module {declarations}"), 1));
    assert_ne!(engine, 0, "{}", last_error());
    let guest = one_wasm_instance_new(engine, 4 * PAGE, 100_000);
    let status = call(guest, "count", b"", &mut []);
    one_wasm_instance_free(guest);
    one_wasm_engine_free(engine);
    status
}

#[test]
fn more_memories_or_tables_do_not_get_around_the_limits() {
    assert_eq!(guest_with("(table 1 funcref)"), 1001);
    let memories = "(memory 1024)".repeat(31);
    assert_eq!(guest_with(&memories), Code::OutOfMemory as i64);
    let tables = "(table 100000 funcref)".repeat(5);
    assert_eq!(guest_with(&tables), Code::OutOfMemory as i64);

    // Each of these is within the size limit, but there is one too many.
    let guest = GUEST.replacen("(func (export", "(memory 1) (func (export", 1);
    let engine = engine(&guest);
    let guest = one_wasm_instance_new(engine, 4 * PAGE, 100_000);
    assert_eq!(call(guest, "count", b"", &mut []), Code::OutOfMemory as i64);
    one_wasm_instance_free(guest);
    one_wasm_engine_free(engine);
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
    assert_eq!(one_native_last_error_code(), Code::NotFound as i32);
}

#[test]
fn bad_pointers_are_refused() {
    assert_eq!(unsafe { one_wasm_engine_new(null(), 1) }, 0);
    assert_eq!(last_error(), "null pointer");
    let byte = [0u8];
    assert_eq!(unsafe { one_wasm_engine_new(byte.as_ptr(), usize::MAX) }, 0);
    assert_eq!(last_error(), "length is too large");
    assert_eq!(
        unsafe { one_native_last_error(null_mut(), 1) },
        Code::Invalid as i32
    );
}

#[test]
fn a_library_that_cannot_load_is_an_error() {
    assert_eq!(open_library("/nonexistent/plugin.so"), 0);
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

fn open_library(path: &str) -> u64 {
    let entry = "one_plugin_call";
    unsafe { one_dylib_open(path.as_ptr(), path.len(), entry.as_ptr(), entry.len()) }
}

#[cfg(unix)]
#[test]
fn a_library_that_was_cut_off_is_refused() {
    let dir = std::env::temp_dir().join(format!("one-native-cut-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (source, library) = (dir.join("plugin.c"), dir.join("plugin.so"));
    // The data makes the library larger than the pages that loading it touches.
    let code = "#include <stdint.h>\n#include <stddef.h>\n\
        const char padding[1 << 20] = {1};\n\
        uint64_t one_plugin_call(const uint8_t *in, size_t len, uint8_t *out, size_t cap) { return len + padding[0]; }\n";
    std::fs::write(&source, code).unwrap();
    let built = std::process::Command::new("cc")
        .args(["-shared", "-fPIC", "-o"])
        .args([&library, &source])
        .status()
        .unwrap();
    assert!(built.success());

    let image = open_library(library.to_str().unwrap());
    assert_ne!(image, 0, "{}", last_error());
    assert_eq!(
        unsafe { one_dylib_call(image, null(), 0, null_mut(), 0) },
        1
    );
    one_dylib_close(image);

    let whole = std::fs::read(&library).unwrap();
    for percent in 1..=95 {
        let cut = dir.join(format!("cut-{percent}.so"));
        std::fs::write(&cut, &whole[..whole.len() * percent / 100]).unwrap();
        assert_eq!(open_library(cut.to_str().unwrap()), 0, "{percent}%");
        assert_eq!(one_native_last_error_code(), Code::Invalid as i32);
        assert!(last_error().contains("incomplete"), "{}", last_error());
    }
    std::fs::remove_dir_all(&dir).unwrap();
}
