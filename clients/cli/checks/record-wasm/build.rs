//! Refuses to build while a pure module of `one serve` (`// @pure`, `clients/cli/src`) reaches the world: what the
//! check runs of it must be all of what it decides.
#[path = "../../../../tooling/explore/pure.rs"]
mod pure;

fn main() {
    let src = std::path::Path::new("../../src");
    println!("cargo:rerun-if-changed={}", src.display());
    let impure = pure::impure(src);
    assert!(impure.is_empty(), "a pure module reaches the world: {impure:?}");
}
