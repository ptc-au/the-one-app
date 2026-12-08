//! Scoped home-folder filesystem operations (`files.agent.*`) for system apps that sync
//! agent instructions and skills. Every path is confined to the user's known agent-tool
//! configuration roots (`$CLAUDE_CONFIG_DIR`, `$CODEX_HOME`, `~/.agents`, `~/.claude`,
//! `~/.codex`, `~/.config/opencode`, `~/.config/amp`, `~/.fx`, `~/.gemini`) with no path
//! traversal allowed.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::{env, fs, io};

use serde_json::{Map, Value, json};

use super::{beside, home, refused, said, text};

/// Allowed relative roots under the user's home directory.
const ALLOWED_ROOTS: [&str; 7] = [
    ".agents",
    ".claude",
    ".codex",
    ".config/opencode",
    ".config/amp",
    ".fx",
    ".gemini",
];

/// Rejects absolute paths, backslashes, and empty, `.`, or `..` segments.
fn outside(path: &str) -> bool {
    path.is_empty()
        || path.starts_with('/')
        || path.contains('\\')
        || path.split('/').any(|part| matches!(part, "" | "." | ".."))
}

/// Resolves `raw` inside one of the allowed agent-tool roots.
/// When `require_child` is true, rejects the root directory itself so callers cannot delete or overwrite it.
pub(crate) fn resolve_at(
    home: &Path,
    claude: &Path,
    codex: &Path,
    raw: &str,
    require_child: bool,
) -> Result<PathBuf, String> {
    if outside(raw) {
        return Err(refused(format!("{raw} is outside the allowed agent folders.")));
    }
    let (base, rest): (PathBuf, Option<&str>) = if raw == "$CLAUDE_CONFIG_DIR" {
        (claude.to_path_buf(), None)
    } else if let Some(rest) = raw.strip_prefix("$CLAUDE_CONFIG_DIR/") {
        (claude.to_path_buf(), Some(rest))
    } else if raw == "$CODEX_HOME" {
        (codex.to_path_buf(), None)
    } else if let Some(rest) = raw.strip_prefix("$CODEX_HOME/") {
        (codex.to_path_buf(), Some(rest))
    } else if let Some((root, rest)) = match_allowed_root(raw) {
        (home.join(root), rest)
    } else {
        return Err(refused(format!("{raw} is outside the allowed agent folders.")));
    };

    if require_child && rest.is_none() {
        return Err(refused(format!("{raw} is an agent root folder and cannot be modified directly.")));
    }
    Ok(match rest {
        Some(child) => base.join(child),
        None => base,
    })
}

fn match_allowed_root(raw: &str) -> Option<(&'static str, Option<&str>)> {
    for root in ALLOWED_ROOTS {
        if raw == root {
            return Some((root, None));
        }
        if let Some(rest) = raw.strip_prefix(root).and_then(|s| s.strip_prefix('/')) {
            return Some((root, Some(rest)));
        }
    }
    None
}

fn resolve(raw: &str, require_child: bool) -> Result<PathBuf, String> {
    let home = home()?;
    let claude = env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or_else(|| home.join(".claude"));
    let codex = env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".codex"));
    resolve_at(&home, &claude, &codex, raw, require_child)
}

/// Dispatches a `files.agent.*` platform call.
pub(crate) fn run(what: &str, args: &Value) -> Result<Value, String> {
    match what {
        "files.agent.stat" => stat(args),
        "files.agent.readText" => read_text(args),
        "files.agent.writeText" => write_text(args),
        "files.agent.symlink" => symlink(args),
        "files.agent.listDir" => list_dir(args),
        "files.agent.readTree" => read_tree(args),
        "files.agent.replaceTree" => replace_tree(args),
        "files.agent.removeDir" => remove_dir(args),
        _ => Err(refused(format!("Unknown agent file operation: {what}."))),
    }
}

fn stat(args: &Value) -> Result<Value, String> {
    let raw = text(args, "path")?;
    let path = resolve(raw, false)?;
    let display = path.to_string_lossy().into_owned();
    match fs::symlink_metadata(&path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(json!({ "kind": "missing", "path": display })),
        Err(err) => Err(said("stat", raw, err)),
        Ok(meta) => {
            let ft = meta.file_type();
            if ft.is_symlink() {
                let target = fs::read_link(&path).ok().map(|t| t.to_string_lossy().into_owned());
                Ok(json!({ "kind": "symlink", "path": display, "target": target }))
            } else if ft.is_dir() {
                Ok(json!({ "kind": "dir", "path": display }))
            } else if ft.is_file() {
                Ok(json!({ "kind": "file", "path": display }))
            } else {
                Ok(json!({ "kind": "other", "path": display }))
            }
        }
    }
}

fn read_text(args: &Value) -> Result<Value, String> {
    let raw = text(args, "path")?;
    let path = resolve(raw, true)?;
    match fs::read_to_string(&path) {
        Ok(content) => Ok(Value::String(content)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(Value::Null),
        Err(err) => Err(said("read", raw, err)),
    }
}

fn write_text(args: &Value) -> Result<Value, String> {
    let raw = text(args, "path")?;
    let content = text(args, "text")?;
    let path = resolve(raw, true)?;
    let parent = path.parent().ok_or_else(|| refused("A file must have a parent folder."))?;
    fs::create_dir_all(parent).map_err(|err| said("create folder for", raw, err))?;
    let tmp = beside(parent, "agent");
    fs::write(&tmp, content).map_err(|err| said("write", raw, err))?;
    if let Err(err) = fs::rename(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(said("write", raw, err));
    }
    Ok(Value::Null)
}

fn symlink(args: &Value) -> Result<Value, String> {
    let raw_target = text(args, "target")?;
    let raw_link = text(args, "link")?;
    let target = resolve(raw_target, true)?;
    let link = resolve(raw_link, true)?;
    let linking = link.with_extension("linking");
    let _ = fs::remove_file(&linking);
    create_symlink_or_copy(&target, &linking, raw_link)?;
    if let Err(err) = fs::rename(&linking, &link) {
        let _ = fs::remove_file(&linking);
        return Err(said("link", raw_link, err));
    }
    Ok(Value::Null)
}

#[cfg(unix)]
fn create_symlink_or_copy(target: &Path, linking: &Path, raw_link: &str) -> Result<(), String> {
    std::os::unix::fs::symlink(target, linking).map_err(|err| said("link", raw_link, err))
}

#[cfg(windows)]
fn create_symlink_or_copy(target: &Path, linking: &Path, raw_link: &str) -> Result<(), String> {
    match std::os::windows::fs::symlink_file(target, linking) {
        Ok(()) => Ok(()),
        // ERROR_PRIVILEGE_NOT_HELD (1314) when Windows Developer Mode is off: fall back to a regular file copy.
        Err(err) if err.raw_os_error() == Some(1314) || err.kind() == io::ErrorKind::PermissionDenied => {
            fs::copy(target, linking).map(|_| ()).map_err(|copy_err| said("write", raw_link, copy_err))
        }
        Err(err) => Err(said("link", raw_link, err)),
    }
}

fn list_dir(args: &Value) -> Result<Value, String> {
    let raw = text(args, "path")?;
    let path = resolve(raw, false)?;
    let entries = match fs::read_dir(&path) {
        Ok(rd) => rd,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(json!([])),
        Err(err) => return Err(said("list", raw, err)),
    };
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|err| said("list", raw, err))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let ft = entry.file_type().map_err(|err| said("list", raw, err))?;
        let kind = if ft.is_symlink() {
            "symlink"
        } else if ft.is_dir() {
            "dir"
        } else if ft.is_file() {
            "file"
        } else {
            "other"
        };
        out.push((name, kind));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(Value::Array(out.into_iter().map(|(name, kind)| json!({ "name": name, "kind": kind })).collect()))
}

fn read_tree(args: &Value) -> Result<Value, String> {
    let raw = text(args, "path")?;
    let root = resolve(raw, true)?;
    let meta = match fs::symlink_metadata(&root) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(err) => return Err(said("read", raw, err)),
    };
    if !meta.file_type().is_dir() {
        return Ok(Value::Null);
    }
    let mut found = Map::new();
    walk_tree(&root, &root, &mut found).map_err(|err| said("read", raw, err))?;
    Ok(Value::Object(found))
}

fn walk_tree(root: &Path, dir: &Path, out: &mut Map<String, Value>) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let ft = entry.file_type()?;
        if ft.is_dir() {
            walk_tree(root, &path, out)?;
        } else {
            let rel = path
                .strip_prefix(root)
                .map_err(io::Error::other)?
                .iter()
                .map(|part| part.to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            if ft.is_file() {
                match fs::read(&path) {
                    Ok(bytes) => match String::from_utf8(bytes) {
                        Ok(text) => out.insert(rel, Value::String(text)),
                        Err(_) => out.insert(rel, Value::Null),
                    },
                    Err(_) => out.insert(rel, Value::Null),
                };
            } else {
                out.insert(rel, Value::Null);
            }
        }
    }
    Ok(())
}

fn replace_tree(args: &Value) -> Result<Value, String> {
    let raw = text(args, "path")?;
    let folder = resolve(raw, true)?;
    let Some(map) = args["files"].as_object() else {
        return Err(refused("No files object was given."));
    };
    let mut files = BTreeMap::new();
    for (rel, val) in map {
        if outside(rel) {
            return Err(refused(format!("{rel} is not a valid path inside the skill.")));
        }
        let Some(text) = val.as_str() else {
            return Err(refused(format!("File {rel} content must be text.")));
        };
        files.insert(rel.as_str(), text);
    }
    let parent = folder.parent().ok_or_else(|| refused("A skill folder must have a parent folder."))?;
    fs::create_dir_all(parent).map_err(|err| said("create folder for", raw, err))?;
    let writing = folder.with_extension("writing");
    let _ = fs::remove_dir_all(&writing);
    fs::create_dir_all(&writing).map_err(|err| said("create folder for", raw, err))?;
    for (rel, text) in files {
        let at = writing.join(rel);
        if let Some(p) = at.parent() {
            fs::create_dir_all(p).map_err(|err| said("create folder for", raw, err))?;
        }
        fs::write(&at, text).map_err(|err| said("write", raw, err))?;
    }
    let _ = fs::remove_dir_all(&folder);
    if let Err(err) = fs::rename(&writing, &folder) {
        let _ = fs::remove_dir_all(&writing);
        return Err(said("write", raw, err));
    }
    Ok(Value::Null)
}

fn remove_dir(args: &Value) -> Result<Value, String> {
    let raw = text(args, "path")?;
    let folder = resolve(raw, true)?;
    match fs::remove_dir_all(&folder) {
        Ok(()) => Ok(Value::Null),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(Value::Null),
        Err(err) => Err(said("remove", raw, err)),
    }
}
