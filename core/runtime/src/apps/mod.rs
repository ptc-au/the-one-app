//! An app as the runtime serves it: its `apps/<app>/v8/` folder at a commit, its server code and its
//! `v8/package.json` dependencies bundled into one ES module by esbuild (types stripped), kept by the hash of its
//! bytes, and its screens (`client/routes/`) listed from their literal exports (`check/routes.ts`), so no app code
//! runs to list them. The manifest, tools and triggers come from the loaded code itself (`Engine::describe`).
//!
//! A server builds an app once, when it's deployed (`build_unpacked`), and keeps the build in the bucket beside its
//! source (`Built::archive`), so every other server, and every start, only loads it (`Built::open`).
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The runtime's own files, which a server build ships beside its binaries: `bun` is the Bun it runs everything with
/// (`v8/bun`, or the one on a checkout's PATH), `runtime` holds the bundler (`bundle/`) and
/// the route lister (`check/`), code mode's interpreter (`codemode/`), and `ui` the UI library's build (`client/`, which a page imports, and `build/`, which
/// builds a page: `app.js`).
#[derive(Clone, Debug)]
pub struct Tools {
    pub bun: PathBuf,
    pub runtime: PathBuf,
    pub ui: PathBuf,
}

impl Tools {
    /// Where a server build has them: `v8/` is the folder the binary is in, and `ui/` is beside it.
    pub fn beside(exe: &Path) -> Tools {
        let runtime = exe.parent().map(Path::to_path_buf).unwrap_or_default();
        Tools { bun: runtime.join("bun"), ui: runtime.join("../ui"), runtime }
    }

    /// A server build's, or with `runtime` and `ui` given (`--runtime`, `--ui`), a checkout's folders, which run the
    /// Bun on its PATH.
    pub fn given(exe: &Path, runtime: Option<PathBuf>, ui: Option<PathBuf>) -> Tools {
        let beside = Tools::beside(exe);
        let bun = if runtime.is_none() && ui.is_none() { beside.bun } else { "bun".into() };
        Tools { bun, runtime: runtime.unwrap_or(beside.runtime), ui: ui.unwrap_or(beside.ui) }
    }

    /// Where a checkout has them, the UI library as `bun core/ui/build.js` builds it.
    pub fn checkout(repo: &Path) -> Tools {
        Tools { bun: "bun".into(), runtime: repo.join("core/runtime"), ui: repo.join("core/ui/dist") }
    }

    /// Installs the bundler, the route lister, code mode's interpreter and the page builder where they aren't yet (a server
    /// build ships them installed).
    pub fn install(&self) -> Result<()> {
        for dir in [self.runtime.join("bundle"), self.runtime.join("check"), self.runtime.join("codemode"), self.ui.join("build")] {
            if !dir.join("node_modules").is_dir() {
                run(
                    Command::new(&self.bun).args(["install", "--frozen-lockfile"]).current_dir(&dir),
                    &format!("the tools in {}", dir.display()),
                )?;
            }
        }
        Ok(())
    }
}

/// A screen: a file route in `client/routes/`, and an MCP Apps tool.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Route {
    /// Its file, from `client/routes/`: `[app]/[section].tsx`.
    pub file: String,
    pub description: Option<String>,
    pub args: Option<Value>,
    /// The query or mutation it is the screen of, by the name its tool is listed under (`export const tool = "inbox"`),
    /// where that isn't its path's: the tool keeps its name and gets this page, as MCP Apps' `resourceUri` ties one.
    #[serde(rename = "tool")]
    pub named: Option<String>,
    /// An entrypoint's category on the Home Screen (`launcher`, `settings`, `app-store`), and its badge's query.
    pub category: Option<String>,
    pub badge: Option<String>,
}

impl Route {
    /// Its route path without its file's extension, as SolidStart's: `[app]/[section]`, `` for `index`.
    pub fn route(&self) -> String {
        let parts: Vec<&str> = self.stem().split('/').filter(|p| *p != "index").collect();
        parts.join("/")
    }

    /// Its file without its extension: `receipts/[id]`, `receipts/index`.
    fn stem(&self) -> &str {
        self.file.rsplit_once('.').map_or(self.file.as_str(), |(s, _)| s)
    }

    /// Its tool's name after `<app>_`: the one it names, else its route's words, `[param]` as `param`, `index` for the
    /// app's first screen.
    pub fn tool(&self) -> String {
        if let Some(named) = &self.named {
            return named.clone();
        }
        let route = self.route();
        if route.is_empty() {
            return "index".into();
        }
        route.replace(['[', ']'], "").replace(['/', '-'], "_")
    }

    /// Its path as OpenAPI's paths say it, its params in braces: `{app}/{section}`.
    pub fn path(&self) -> String {
        self.route().replace('[', "{").replace(']', "}")
    }

    /// Its path with `args` filled in, the rest after `?`, as its app's page is opened at it: `/vault/accounts`, the
    /// path its `Router` has (relative to the app, as a base path is), `/` for the first screen.
    pub fn link(&self, args: &serde_json::Map<String, Value>) -> String {
        let mut used = vec![];
        let mut out = String::new();
        for part in self.route().split('/').filter(|p| !p.is_empty()) {
            let value = match part.strip_prefix('[').and_then(|p| p.strip_suffix(']')) {
                Some(param) => {
                    used.push(param.to_string());
                    match &args.get(param) {
                        Some(Value::String(s)) => s.clone(),
                        Some(v) => v.to_string(),
                        None => String::new(),
                    }
                }
                None => part.to_string(),
            };
            out.push('/');
            out.push_str(&url::form_urlencoded::byte_serialize(value.as_bytes()).collect::<String>());
        }
        let query: Vec<String> = args
            .iter()
            .filter(|(k, _)| !used.contains(k))
            .map(|(k, v)| {
                let v = match v {
                    Value::String(s) => s.clone(),
                    v => v.to_string(),
                };
                url::form_urlencoded::Serializer::new(String::new()).append_pair(k, &v).finish()
            })
            .collect();
        if out.is_empty() {
            out.push('/');
        }
        if !query.is_empty() {
            out.push('?');
            out.push_str(&query.join("&"));
        }
        out
    }
}

/// An app's version, built: its server code by path, its entry, its screens and their page.
pub struct Built {
    pub app: String,
    pub commit: String,
    pub files: BTreeMap<String, Vec<u8>>,
    pub entry: String,
    pub routes: Vec<Route>,
    /// The bindings each function names on its `env`, by its export (`check/bindings.ts`).
    pub bindings: BTreeMap<String, Vec<String>>,
    /// Its screens' page (`page`), its files by path under `client/`; none where it has no screens.
    pub client: BTreeMap<String, Vec<u8>>,
    /// Its `v8/` folder in the checkout the build was made from.
    pub folder: PathBuf,
}

/// What a kept build says of itself beside its files (`build.json`).
#[derive(Deserialize, Serialize)]
struct Described {
    entry: String,
    routes: Vec<Route>,
    bindings: BTreeMap<String, Vec<String>>,
}

impl Built {
    /// The build as one zip, as the bucket keeps it: `build.json`, its server code under `server/` and its page under
    /// `client/`.
    pub fn archive(&self) -> Result<Vec<u8>> {
        use std::io::Write;
        let mut out = std::io::Cursor::new(Vec::new());
        let mut zip = zip::ZipWriter::new(&mut out);
        let options = zip::write::SimpleFileOptions::default();
        let described = Described { entry: self.entry.clone(), routes: self.routes.clone(), bindings: self.bindings.clone() };
        zip.start_file("build.json", options)?;
        zip.write_all(&serde_json::to_vec(&described)?)?;
        let client = self.client.iter().map(|(path, bytes)| (format!("client/{path}"), bytes));
        for (path, bytes) in self.files.iter().map(|(p, b)| (p.clone(), b)).chain(client) {
            zip.start_file(path, options)?;
            zip.write_all(bytes)?;
        }
        zip.finish()?;
        Ok(out.into_inner())
    }

    /// A build kept as `archive` makes it, of `app` at `commit`, whose source is unpacked at `folder` (its `v8/`).
    pub fn open(app: &str, commit: &str, archive: &[u8], folder: PathBuf) -> Result<Built> {
        use std::io::Read;
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(archive)).context("the kept build")?;
        let (mut described, mut files, mut client) = (None, BTreeMap::new(), BTreeMap::new());
        for i in 0..zip.len() {
            let mut file = zip.by_index(i)?;
            let name = file.name()?.into_owned();
            let mut bytes = vec![];
            file.read_to_end(&mut bytes)?;
            if name == "build.json" {
                described = Some(serde_json::from_slice::<Described>(&bytes).context("the kept build's build.json")?);
            } else if let Some(page) = name.strip_prefix("client/") {
                client.insert(page.to_string(), bytes);
            } else {
                files.insert(name, bytes);
            }
        }
        let Described { entry, routes, bindings } = described.context("the kept build has no build.json")?;
        Ok(Built { app: app.into(), commit: commit.into(), files, entry, routes, bindings, client, folder })
    }
}

/// Every file under `folder`, by its path from it.
pub fn files(folder: &Path) -> Vec<String> {
    fn walk(root: &Path, at: &Path, out: &mut Vec<String>) {
        for entry in std::fs::read_dir(at).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(root, &path, out);
            } else if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_string_lossy().into_owned());
            }
        }
    }
    let mut out = vec![];
    walk(folder, folder, &mut out);
    out.sort();
    out
}

fn run(command: &mut Command, what: &str) -> Result<Vec<u8>> {
    let out = command.output().with_context(|| format!("{what}: couldn't run {:?}", command.get_program()))?;
    if !out.status.success() {
        bail!("{what}: {}{}", String::from_utf8_lossy(&out.stderr), String::from_utf8_lossy(&out.stdout));
    }
    Ok(out.stdout)
}

/// The commit `rev` names in `repo`.
pub fn commit(repo: &Path, rev: &str) -> Result<String> {
    let out = run(
        Command::new("git").arg("-C").arg(repo).args(["rev-parse", "--verify", &format!("{rev}^{{commit}}")]),
        "the commit",
    )?;
    Ok(String::from_utf8(out)?.trim().to_string())
}

/// Every app's `v8/` folder at `commit` in `repo`, once, under `work/<commit>`: an app's code may import another's
/// (the Google apps share `google-account`'s).
fn checkout(repo: &Path, commit: &str, work: &Path) -> Result<PathBuf> {
    let folder = work.join(commit);
    if folder.is_dir() {
        return Ok(folder);
    }
    let writing = work.join(format!("{commit}.writing"));
    let _ = std::fs::remove_dir_all(&writing);
    std::fs::create_dir_all(&writing)?;
    let archive = run(
        Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(["archive", commit, "--"])
            .args([":(glob)apps/*/v8/**", ":(glob)apps/*/SKILL.md"])
            .args([
                ":(glob)apps/*/*.svg",
                ":(glob)apps/*/*.png",
                ":(glob)apps/*/client/*.svg",
                ":(glob)apps/*/client/*.png",
            ]),
        "the apps' code at the commit",
    )?;
    let mut tar = Command::new("tar").arg("-x").arg("-C").arg(&writing).stdin(std::process::Stdio::piped()).spawn()?;
    std::io::Write::write_all(tar.stdin.as_mut().expect("piped"), &archive)?;
    anyhow::ensure!(tar.wait()?.success(), "unpacking the apps' code failed");
    if std::fs::rename(&writing, &folder).is_err() {
        let _ = std::fs::remove_dir_all(&writing);
    }
    Ok(folder)
}

/// Builds `app` at `commit` of `repo`, in `work`: installs its `v8/package.json` dependencies, as npm's deploys do,
/// bundles its `server/index.ts` with them into one ES
/// module, and each Worker it starts (`server/*.worker.ts`) into one of its own, beside the `.wasm` files they import,
/// and lists its screens and each function's bindings. Each file keeps its source's path, so `import.meta.url` and a
/// Worker's URL lead where they did.
pub fn build(tools: &Tools, repo: &Path, commit: &str, app: &str, work: &Path) -> Result<Built> {
    tools.install()?;
    let root = checkout(repo, commit, work)?;
    bundle(tools, &root.join("apps").join(app).join("v8"), Some(&root.join("apps/images/v8")), commit, app, work)
}

/// Unpacks the app's source, the zip One Core keeps of what it was deployed from (`Store.source_key`), as `app`'s folder
/// among the others under `work/apps/`, in place of what's there of another commit: apps import each other's code
/// by where they sit in the repo they're from (`../../../google-account/v8/server/google.ts`), so every app listed is
/// one folder of the same `apps/`.
pub fn unpack(work: &Path, app: &str, commit: &str, source: impl FnOnce() -> Result<Vec<u8>>) -> Result<PathBuf> {
    let root = work.join("apps").join(app);
    let marker = root.join(".commit");
    if std::fs::read_to_string(&marker).is_ok_and(|c| c == commit) {
        return Ok(root);
    }
    let writing = work.join("apps").join(format!("{app}.writing"));
    let _ = std::fs::remove_dir_all(&writing);
    std::fs::create_dir_all(&writing)?;
    zip::ZipArchive::new(std::io::Cursor::new(source()?))?.extract(&writing).context("unpacking the app's source")?;
    std::fs::write(writing.join(".commit"), commit)?;
    let _ = std::fs::remove_dir_all(&root);
    std::fs::rename(&writing, &root)?;
    Ok(root)
}

/// Builds `app` from its source unpacked at `root` (`unpack`): its server and its screens' page. `None` where it has
/// no `v8/server/index.ts`, as an app that's only One Core's isn't the runtime's to serve.
pub fn build_unpacked(
    tools: &Tools,
    root: &Path,
    commit: &str,
    app: &str,
    images: Option<&Path>,
    work: &Path,
) -> Result<Option<Built>> {
    if !root.join("v8/server/index.ts").is_file() {
        return Ok(None);
    }
    tools.install()?;
    let mut built = bundle(tools, &root.join("v8"), images, commit, app, work)?;
    built.client = page(tools, (app, commit, &built.folder, &built.routes), work)?;
    Ok(Some(built))
}

/// An app's `v8/` folder made ready to bundle: its `package.json` dependencies installed, once, as npm's deploys do.
/// What an app builds from other languages (Images' WebAssembly) is committed built, so no server compiles it.
fn prepare(tools: &Tools, folder: &Path, app: &str) -> Result<()> {
    let manifest: Value = std::fs::read(folder.join("package.json"))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let has_dependencies = manifest["dependencies"].as_object().is_some_and(|d| !d.is_empty());
    if has_dependencies && !folder.join("node_modules").is_dir() {
        run(
            Command::new(&tools.bun).args(["install", "--production", "--ignore-scripts"]).current_dir(folder),
            &format!("{app}'s packages"),
        )?;
    }
    Ok(())
}

/// An app's `v8/` folder built: its packages installed, its server bundled, its screens listed.
fn bundle(tools: &Tools, folder: &Path, images: Option<&Path>, commit: &str, app: &str, work: &Path) -> Result<Built> {
    let folder = folder.to_path_buf();
    let server = folder.join("server");
    anyhow::ensure!(server.join("index.ts").is_file(), "{app} has no v8/server/index.ts at {commit}");
    prepare(tools, &folder, app)?;
    let runtime = &tools.runtime;
    let out = work.join(format!("{commit}-{app}"));
    let mut entries = vec!["index.ts".to_string()];
    let mut wasm = vec![];
    for file in std::fs::read_dir(&server)? {
        let name = file?.file_name().to_string_lossy().into_owned();
        if name.ends_with(".worker.ts") {
            entries.push(name);
        } else if name.ends_with(".wasm") {
            wasm.push(name);
        }
    }
    run(
        Command::new(runtime.join("bundle/node_modules/.bin/esbuild"))
            .args(entries.iter().map(|e| server.join(e)))
            .args([
                "--bundle",
                "--format=esm",
                "--platform=neutral",
                "--main-fields=module,main",
                "--external:one",
                "--external:*.wasm",
                "--log-level=warning",
                "--legal-comments=none",
            ])
            .args(images.map(|images| format!("--alias:images={}", images.join("server/index.ts").display())))
            .arg(format!("--outdir={}", out.display())),
        &format!("bundling {app}"),
    )?;
    // An app that imports Images' raster code (`images`) starts its Worker beside its own code, as Images does.
    let images = images.filter(|_| {
        app != "images" && std::fs::read_to_string(out.join("index.js")).is_ok_and(|js| js.contains("raster.worker.ts"))
    });
    if let Some(images) = images {
        prepare(tools, images, "images")?;
        run(
            Command::new(runtime.join("bundle/node_modules/.bin/esbuild"))
                .arg(images.join("server/raster.worker.ts"))
                .args([
                    "--bundle",
                    "--format=esm",
                    "--platform=neutral",
                    "--external:*.wasm",
                    "--log-level=warning",
                    "--legal-comments=none",
                ])
                .arg(format!("--outdir={}", out.display())),
            "bundling Images' raster code",
        )?;
    }
    let routes =
        run(Command::new(&tools.bun).arg(runtime.join("check/routes.ts")).arg(&folder), &format!("{app}'s screens"))?;
    let routes: Vec<Route> = serde_json::from_slice(&routes).context("the screens' list")?;
    let bindings =
        run(Command::new(&tools.bun).arg(runtime.join("check/bindings.ts")).arg(&folder), &format!("{app}'s bindings"))?;
    let bindings = serde_json::from_slice(&bindings).context("the bindings' list")?;
    let mut files = BTreeMap::new();
    for entry in &entries {
        let js = out.join(entry.replace(".ts", ".js"));
        files.insert(format!("server/{entry}"), std::fs::read(&js).with_context(|| format!("{}", js.display()))?);
    }
    for name in wasm {
        files.insert(format!("server/{name}"), std::fs::read(server.join(&name))?);
    }
    if let Some(images) = images {
        files.insert("server/raster.worker.ts".into(), std::fs::read(out.join("raster.worker.js"))?);
        files.insert("server/raster.wasm".into(), std::fs::read(images.join("server/raster.wasm"))?);
    }
    Ok(Built {
        app: app.into(),
        commit: commit.into(),
        files,
        entry: "server/index.ts".into(),
        routes,
        bindings,
        client: BTreeMap::new(),
        folder,
    })
}

/// Its screens' page, built in `work`: `client/index.html`, made by `check/page.ts` (a route table from `client/routes/`,
/// and a `server/index.ts` whose exports call the app's tools) and built by the UI library's builder (`core/ui/app.js`)
/// as One Core builds an app's pages. Its files by path, none where it has no screens.
fn page(tools: &Tools, built: (&str, &str, &Path, &[Route]), work: &Path) -> Result<BTreeMap<String, Vec<u8>>> {
    let (app, commit, folder, routes) = built;
    if routes.is_empty() {
        return Ok(BTreeMap::new());
    }
    let out = work.join(format!("{commit}-{app}-client"));
    let source = work.join(format!("{commit}-{app}-page"));
    run(
        Command::new(&tools.bun).arg(tools.runtime.join("check/page.ts")).arg(folder).arg(&source).arg(app),
        "making the screens' page",
    )?;
    run(
        Command::new(&tools.bun)
            .arg(tools.ui.join("build/app.js"))
            .arg(source.join("client"))
            .arg(&out)
            .arg(format!("apps/{app}/v8/client")),
        &format!("building {app}'s screens"),
    )?;
    let page = files(&out).into_iter().map(|path| Ok((path.clone(), std::fs::read(out.join(&path))?))).collect();
    let _ = std::fs::remove_dir_all(&source);
    let _ = std::fs::remove_dir_all(&out);
    page
}
