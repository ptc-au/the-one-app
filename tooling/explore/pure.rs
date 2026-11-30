//! That each pure module of a crate does no I/O itself, as a crate's checks run it (`#[path]` to this file). A pure
//! module holds an area's decisions as step functions: it's handed what happened (an event, with the time and any
//! random values it needs) and returns what to do, so a check can give it every order of events. It starts with a
//! `// @pure` line, and uses nothing that reaches the world: files, sockets, processes, threads, locks, the
//! environment, a clock, randomness, async, logging or printing. This reads each module's own text, so it doesn't see
//! into the crate's other functions it calls: a pure module calls only those of other pure modules.
use std::fs;
use std::path::Path;

/// What reaches the world, as code names it.
const WORLD: &[&str] = &[
    "std::fs", "std::io", "std::net", "std::process", "std::thread", "std::env", "std::sync", "std::os", "Instant",
    "SystemTime", "UNIX_EPOCH", "tokio::", "futures::", "futures_util::", "reqwest::", "rand::", "getrandom::", "iroh::",
    "quinn::", "hyper::", "windows::", "libc::", "nix::", "log::", "tracing::", "static mut", "thread_local!",
    "println!", "print!", "eprintln!", "eprint!", "dbg!", "async ", ".await",
];

/// Each way a pure module under `src` reaches the world, as `<file>: <what>`.
pub fn impure(src: &Path) -> Vec<String> {
    let mut found = Vec::new();
    for entry in fs::read_dir(src).expect("a crate's src is a folder") {
        let path = entry.expect("a folder's entry").path();
        if path.is_dir() {
            found.extend(impure(&path));
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else { continue };
        if path.extension().is_none_or(|e| e != "rs") || !text.lines().take_while(|l| l.starts_with("//")).any(|l| l.trim() == "// @pure") {
            continue;
        }
        let code = code(&text);
        found.extend(WORLD.iter().filter(|w| named(&code, w)).map(|w| format!("{}: {w}", path.display())));
    }
    found
}

/// Whether `code` names `what` as a word or path of its own, not as part of a longer name.
fn named(code: &str, what: &str) -> bool {
    code.match_indices(what).any(|(at, _)| {
        let before = code[..at].chars().next_back();
        let after = code[at + what.len()..].chars().next();
        let word = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric() || c == '_');
        !word(before) && (what.ends_with([':', '!', ' ']) || what.starts_with('.') || !word(after))
    })
}

/// `text` without its comments and string literals, which name what code doesn't run.
fn code(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match (c, chars.peek()) {
            ('/', Some('/')) => {
                for c in chars.by_ref() {
                    if c == '\n' {
                        out.push('\n');
                        break;
                    }
                }
            }
            ('/', Some('*')) => {
                let mut last = ' ';
                for c in chars.by_ref() {
                    if last == '*' && c == '/' {
                        break;
                    }
                    last = c;
                }
            }
            ('"', _) => {
                let mut escaped = false;
                for c in chars.by_ref() {
                    if c == '"' && !escaped {
                        break;
                    }
                    escaped = c == '\\' && !escaped;
                }
                out.push_str("\"\"");
            }
            // A char literal, as `'"'` or `'\''`, where a lifetime, as `'a`, has no second quote.
            ('\'', Some(&next)) => {
                if next == '\\' {
                    chars.next();
                    chars.next();
                    chars.by_ref().find(|&c| c == '\'');
                } else if chars.clone().nth(1) == Some('\'') {
                    chars.nth(1);
                } else {
                    out.push(c);
                }
            }
            _ => out.push(c),
        }
    }
    out
}
