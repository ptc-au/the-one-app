//! MCP's `resources/list` and the UI library's files, as One Core lists them: each app's
//! built page and what it loads (`ui://<app>/<code>/client/<path>`), its first screen an MCP App's page with its name,
//! icon, category and whether it's trusted, and the UI library every page imports by name
//! (`ui://ui/<code>/client/solid.js`, at `/ui/client/` of the network's address). A client finds a page's version, and
//! the edge an app's files, only by what's listed here.
use super::{Server, icon};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::OnceLock;

/// The UI library's build: its id, as an app's code names its version, and each file by its path and SHA-256.
pub struct Library {
    pub folder: PathBuf,
    pub code: String,
    pub files: Vec<(String, String)>,
    /// The runtime version a native host needs to draw a page built with it (`RUNTIME_VERSION` in
    /// `core/ui/src/drawing-primitives/renderer.ts`), as its tables say (`client/tokens.json`'s `v`).
    pub runtime_version: Option<u64>,
}

/// What a client is told a file is: a page is an MCP App's.
pub fn kind(path: &str) -> String {
    match path.rsplit('.').next() {
        Some("html") => "text/html;profile=mcp-app".into(),
        Some("map") => "application/json".into(),
        _ => mime_guess::from_path(path).first_or_octet_stream().to_string(),
    }
}

/// Whether a page loads `path`: pages, scripts, stylesheets, the style
/// tables, pictures, sounds, videos and fonts; never TypeScript source or a source map.
fn loaded(path: &str) -> bool {
    let kind = kind(path);
    !path.ends_with(".ts")
        && (["html", "js", "css", "json"].contains(&path.rsplit('.').next().unwrap_or_default())
            || ["image/", "audio/", "video/", "font/"].iter().any(|k| kind.starts_with(k)))
}

impl Server {
    /// The UI library's build, read once.
    pub fn library(&self) -> &Library {
        static LIBRARY: OnceLock<Library> = OnceLock::new();
        LIBRARY.get_or_init(|| {
            let folder = self.config.tools.ui.clone();
            let files: Vec<(String, String)> = crate::apps::files(&folder)
                .into_iter()
                .filter_map(|path| {
                    Some((path.clone(), hex::encode(Sha256::digest(std::fs::read(folder.join(&path)).ok()?))))
                })
                .collect();
            let mut all = Sha256::new();
            for (path, hash) in &files {
                all.update(format!("{path}\0{hash}\n"));
            }
            let tokens = std::fs::read(folder.join("client/tokens.json")).ok().and_then(|t| serde_json::from_slice::<Value>(&t).ok());
            let runtime_version = tokens.and_then(|t| t["v"].as_u64());
            Library { code: hex::encode(all.finalize()), folder, files, runtime_version }
        })
    }

    /// `resources/list`: the UI library's files, then the built page and what it loads of each app that runs for
    /// whoever asks (`seen`).
    pub fn resources(&self, seen: &super::visible::Seen) -> Vec<Value> {
        let library = self.library();
        let mut out: Vec<Value> = library
            .files
            .iter()
            .filter(|(path, _)| path.starts_with("client/") && loaded(path))
            .map(|(path, _)| json!({ "uri": format!("ui://ui/{}/{path}", library.code), "name": path, "mimeType": kind(path) }))
            .collect();
        for app in self.apps.read().unwrap().values().filter(|a| seen.contains_key(&a.name)) {
            out.extend(app.listed.get_or_init(|| listed(app, library)).iter().cloned());
        }
        out
    }

    /// A file of the UI library's build, `ui://ui/<code>/<path>`, where `code` is its build's.
    pub fn library_file(&self, code: &str, path: &str) -> Option<(Vec<u8>, String)> {
        let library = self.library();
        (code == library.code && library.files.iter().any(|(p, _)| p == path))
            .then(|| Some((std::fs::read(library.folder.join(path)).ok()?, kind(path))))?
    }
}

/// What `resources/list` says of `app`'s page and the files it loads, with the UI library's runtime version a page
/// needs (`library`).
fn listed(app: &super::Served, library: &Library) -> Vec<Value> {
    let mut out = vec![];
    let Some(client) = &app.client else { return out };
    // The app's first screen is what it opens to, as an entrypoint is: under its category, where its route says one,
    // and otherwise its app's.
    let first = app.routes.iter().find(|r| r.path().trim_matches('/').is_empty());
    for path in crate::apps::files(client).into_iter().map(|p| format!("client/{p}")).filter(|p| loaded(p)) {
        let uri = format!("ui://{}/{}/{path}", app.name, app.code);
        if path == "client/index.html" {
            // Every app's page is written with the UI library alone, so a native host with its runtime version
            // draws it itself, as One Core's entrypoints say (`runtime_version`); a phone opens it no other way.
            let mut meta = json!({ "trusted": app.untrusted.is_none(), "runtimeVersion": library.runtime_version });
            if let Some(category) = first.and_then(|r| r.category.clone()) {
                meta["category"] = json!(category);
            }
            let icons: Vec<Value> = app.described["app"]["icon"]
                .as_str()
                .and_then(|i| icon(&app.folder, i))
                .map(|src| json!({ "src": src }))
                .into_iter()
                .collect();
            out.push(json!({ "uri": uri, "name": app.described["app"]["title"], "mimeType": kind(&path), "icons": icons, "_meta": meta }));
        } else {
            // What's in it, so a client that has it from before keeps that rather than read it again.
            let data = std::fs::read(client.join(&path["client/".len()..])).unwrap_or_default();
            let mime = kind(&path).replace(";profile=mcp-app", "");
            out.push(json!({ "uri": uri, "name": path, "mimeType": mime, "_meta": { "sha256": hex::encode(Sha256::digest(&data)) } }));
        }
    }
    out
}
