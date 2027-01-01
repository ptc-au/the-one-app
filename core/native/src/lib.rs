//! Every native library that Blood code calls, in one Rust library: each Rust static library brings
//! its own copy of Rust's `std`, and a program can't link two.
//!
//! Objects are `u64` handles and 0 is never valid. Calls that return a handle return 0 on failure,
//! calls that return a length or a status return a negative `error::Code`, and
//! `one_native_last_error` has the message. Errors are per thread. A pointer must be valid for the
//! length passed with it.

#![allow(clippy::missing_safety_doc)]

mod abi;
mod error;
mod handles;
mod mesh;
mod plugin;
