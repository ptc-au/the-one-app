//! Code mode's `execute`: a script run by OpenCode's interpreter (`core/runtime/codemode/run.js`, bundled) in an isolate of its own
//! on a thread of its own (`runner`), reaching the world only through tool calls it asks its host for (`__say`). `run` is
//! what the host does with what the script says, as plain functions checked in every order it may come in
//! (`checks/code_mode.rs`); `serve/execute.rs` is the host.
pub mod run;
pub mod runner;

use anyhow::{Context, Result};
use std::sync::OnceLock;

/// The interpreter as one script: `codemode.js` beside the runtime's tools, which a server build ships bundled, or in a
/// checkout bundled once from `codemode/` by Bun.
pub fn bundle(tools: &crate::apps::Tools) -> Result<&'static str> {
    static BUNDLE: OnceLock<String> = OnceLock::new();
    if let Some(bundle) = BUNDLE.get() {
        return Ok(bundle);
    }
    let shipped = tools.runtime.join("codemode.js");
    if shipped.is_file() {
        let built = std::fs::read_to_string(&shipped).with_context(|| format!("{}", shipped.display()))?;
        return Ok(BUNDLE.get_or_init(|| built));
    }
    let dir = tools.runtime.join("codemode");
    let run = |args: &[&str]| -> Result<Vec<u8>> {
        let out = std::process::Command::new(&tools.bun).args(args).current_dir(&dir).output().context("code mode's bundler: couldn't run bun")?;
        anyhow::ensure!(out.status.success(), "code mode's {args:?}: {}{}", String::from_utf8_lossy(&out.stderr), String::from_utf8_lossy(&out.stdout));
        Ok(out.stdout)
    };
    if !dir.join("node_modules").is_dir() {
        run(&["install", "--frozen-lockfile"])?;
    }
    let built = run(&["build", "run.js", "--target=browser", "--format=iife", "--minify"])?;
    Ok(BUNDLE.get_or_init(|| String::from_utf8_lossy(&built).into_owned()))
}
