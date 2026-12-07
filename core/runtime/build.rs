//! deno_core reads its extensions' JavaScript from where Cargo unpacked them, unless the isolate starts from a
//! snapshot made on the machine that built it. A device doesn't have those files, and makes its own snapshot: so the
//! JavaScript of the extensions the runtime uses is put in the binary here (`sources.rs`), from where Cargo unpacked
//! each at the version Cargo.lock has. (`cargo metadata` would say where, but can't run while Cargo builds.) The
//! runtime's own (`js/runtime.js`, `js/one.js`) isn't here: a path this script writes is the folder it ran in, which a build shared
//! by worktrees doesn't run again in another, so `engine.rs` includes it where the crate itself is compiled.
use std::fmt::Write;

fn main() {
    let manifest = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    let lock = std::fs::read_to_string(format!("{manifest}/../../Cargo.lock")).expect("the workspace's Cargo.lock");
    let home = std::env::var("CARGO_HOME").unwrap_or_else(|_| format!("{}/.cargo", std::env::var("HOME").unwrap()));
    let registries: Vec<_> = std::fs::read_dir(format!("{home}/registry/src"))
        .expect("Cargo's registry")
        .map(|e| e.unwrap().path())
        .collect();
    let mut sources = String::from("pub static SOURCES: &[(&str, &str)] = &[\n");
    for name in ["deno_web", "deno_webidl", "deno_crypto"] {
        let at = lock
            .find(&format!("name = \"{name}\"\nversion = \""))
            .expect("a Deno extension the runtime uses is locked");
        let version = lock[at..].lines().nth(1).unwrap().trim_start_matches("version = ").trim_matches('"');
        let dir = registries
            .iter()
            .map(|r| r.join(format!("{name}-{version}")))
            .find(|d| d.exists())
            .expect("Cargo unpacked it");
        let mut files: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.extension().is_some_and(|x| x == "js"))
            .collect();
        files.sort();
        for f in files {
            writeln!(sources, "    ({:?}, include_str!({:?})),", f.display().to_string(), f.display().to_string())
                .unwrap();
        }
    }
    sources.push_str("];\n");
    std::fs::write(format!("{}/sources.rs", std::env::var("OUT_DIR").unwrap()), sources).unwrap();
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../../Cargo.lock");
}
