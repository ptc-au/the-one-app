//! App code as ES modules by content. A module is named by the hash of its source and of what each of its imports is,
//! so a version that changes one file makes new modules only of it and of what imports it; the rest are the ones the
//! old version runs. TypeScript has its types removed in place (swc's strip-only mode, Node's), so a stack trace's
//! lines and columns are the source's. These modules are kept here, not in deno_core's module map, which never
//! forgets one: a version's modules go when no process holds it.
#[cfg(feature = "v8")]
use deno_core::v8;
use sha2::{Digest, Sha256};
#[cfg(feature = "v8")]
use std::cell::RefCell;
#[cfg(feature = "v8")]
use std::collections::{BTreeMap, HashMap};

pub type Hash = [u8; 32];

#[cfg(feature = "v8")]
/// What an app imports from "one": the runtime's, from `js/runtime.js`.
const ONE: &str = "export const { query, mutation, fn, defineApp, Actor, schedule, onEvent, onHook, webhook, RefusedError, StatusError, ToolResult, CATEGORIES } = globalThis[Symbol.for(\"one.app\")];";

pub fn hex(h: &Hash) -> String {
    h.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn sha256(bytes: &[u8]) -> Hash {
    Sha256::digest(bytes).into()
}

/// TypeScript with its types replaced by spaces.
pub fn strip(path: &str, source: &str) -> anyhow::Result<String> {
    use swc_common::{GLOBALS, SourceMap, errors::Handler, sync::Lrc};
    let cm: Lrc<SourceMap> = Default::default();
    let options: swc_ts_fast_strip::Options =
        serde_json::from_value(serde_json::json!({ "mode": "strip-only", "module": true, "filename": path }))?;
    let errors = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    struct Sink(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);
    impl std::io::Write for Sink {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let handler = Handler::with_emitter_writer(Box::new(Sink(errors.clone())), Some(cm.clone()));
    GLOBALS
        .set(&Default::default(), || swc_ts_fast_strip::operate(&cm, &handler, source.to_string(), options))
        .map(|out| out.code)
        .map_err(|e| anyhow::anyhow!("{path}: {e:?} {}", String::from_utf8_lossy(&errors.lock().unwrap())))
}

#[cfg(feature = "v8")]
struct Linked {
    module: v8::Global<v8::Module>,
    url: String,
    imports: HashMap<String, v8::Global<v8::Module>>,
}

#[cfg(feature = "v8")]
thread_local! {
    /// Each module's imports and URL, by its identity hash, for V8's resolve and `import.meta` callbacks; one isolate
    /// per thread.
    static LINKS: RefCell<HashMap<i32, Vec<Linked>>> = RefCell::new(HashMap::new());
    /// Each `.wasm` file's compiled module, by its synthetic module's identity hash, which it exports as it's evaluated.
    static WASM: RefCell<HashMap<i32, Vec<(v8::Global<v8::Module>, v8::Global<v8::Value>)>>> = RefCell::new(HashMap::new());
}

#[cfg(feature = "v8")]
/// A `.wasm` file imported as Workers have it: its default export a `WebAssembly.Module`, compiled once per isolate.
fn wasm<'s>(scope: &mut v8::PinScope<'s, '_>, path: &str, bytes: &[u8]) -> anyhow::Result<v8::Local<'s, v8::Module>> {
    let compiled =
        v8::WasmModuleObject::compile(scope, bytes).ok_or_else(|| anyhow::anyhow!("{path} isn't WebAssembly"))?;
    let name = v8::String::new(scope, path).unwrap();
    let default = v8::String::new(scope, "default").unwrap();
    let module = v8::Module::create_synthetic_module(scope, name, &[default], wasm_exports);
    let value: v8::Local<v8::Value> = compiled.into();
    WASM.with(|w| {
        w.borrow_mut()
            .entry(module.get_identity_hash().get())
            .or_default()
            .push((v8::Global::new(scope, module), v8::Global::new(scope, value)))
    });
    Ok(module)
}

#[cfg(feature = "v8")]
fn wasm_exports<'s>(
    context: v8::Local<'s, v8::Context>,
    module: v8::Local<v8::Module>,
) -> Option<v8::Local<'s, v8::Value>> {
    v8::callback_scope!(unsafe scope, context);
    let value = WASM.with(|w| {
        let w = w.borrow();
        w.get(&module.get_identity_hash().get())?
            .iter()
            .find(|(m, _)| v8::Local::new(scope, m) == module)
            .map(|(_, v)| v8::Local::new(scope, v))
    })?;
    let default = v8::String::new(scope, "default").unwrap();
    module.set_synthetic_module_export(scope, default, value)?;
    Some(v8::undefined(scope).into())
}

#[cfg(feature = "v8")]
/// Populates `import.meta.url` (e.g. `app:///server/index.ts`) so `new URL("./heavy.ts", import.meta.url)` resolves
/// relative to the module's path in the app's files.
pub extern "C" fn import_meta(
    context: v8::Local<v8::Context>,
    module: v8::Local<v8::Module>,
    meta: v8::Local<v8::Object>,
) {
    v8::callback_scope!(unsafe scope, context);
    let url = LINKS.with(|links| {
        let links = links.borrow();
        links
            .get(&module.get_identity_hash().get())?
            .iter()
            .find(|l| v8::Local::new(scope, &l.module) == module)
            .map(|l| l.url.clone())
    });
    if let Some(url) = url {
        let key = v8::String::new(scope, "url").unwrap();
        let val = v8::String::new(scope, &url).unwrap();
        meta.create_data_property(scope, key.into(), val.into());
    }
}

#[cfg(feature = "v8")]
fn resolve<'s>(
    context: v8::Local<'s, v8::Context>,
    specifier: v8::Local<'s, v8::String>,
    _attributes: v8::Local<'s, v8::FixedArray>,
    referrer: v8::Local<'s, v8::Module>,
) -> Option<v8::Local<'s, v8::Module>> {
    v8::callback_scope!(unsafe scope, context);
    let specifier = specifier.to_rust_string_lossy(scope);
    let found = LINKS.with(|links| {
        let links = links.borrow();
        let linked = links
            .get(&referrer.get_identity_hash().get())?
            .iter()
            .find(|l| v8::Local::new(scope, &l.module) == referrer)?;
        linked.imports.get(&specifier).map(|m| v8::Local::new(scope, m))
    });
    if found.is_none() {
        let msg = v8::String::new(scope, &format!("no module {specifier}")).unwrap();
        let e = v8::Exception::error(scope, msg);
        scope.throw_exception(e);
    }
    found
}

#[cfg(feature = "v8")]
struct Module {
    global: v8::Global<v8::Module>,
    /// How many loaded versions' graphs hold it.
    held: usize,
}

#[cfg(feature = "v8")]
struct Version {
    entry: Hash,
    namespace: v8::Global<v8::Object>,
    /// Every module in its graph.
    graph: Vec<Hash>,
    fresh: bool,
}

/// V8 code caches by source hash: a module compiled once isn't parsed again.
pub trait CodeCache {
    fn get(&self, source: &Hash) -> Option<Vec<u8>>;
    fn put(&self, source: &Hash, cache: &[u8]);
}

#[cfg(feature = "v8")]
#[derive(Default)]
pub struct Modules {
    modules: HashMap<Hash, Module>,
    versions: BTreeMap<u32, Version>,
    by_entry: HashMap<Hash, u32>,
    next: u32,
    pub cache: Option<Box<dyn CodeCache>>,
    /// Modules compiled, and how many of those from a code cache V8 took.
    pub compiled: usize,
    pub cached: usize,
}

#[cfg(feature = "v8")]
impl Modules {
    /// Modules whose versions' ids start after `next`.
    pub fn after(next: u32) -> Self {
        Self { next, ..Default::default() }
    }

    /// Loads an app's files from `entry`, and returns its version's code id: the one it already has if nothing changed.
    pub fn load(
        &mut self,
        scope: &mut v8::PinScope,
        files: &BTreeMap<String, Vec<u8>>,
        entry: &str,
    ) -> anyhow::Result<u32> {
        self.next += 1;
        let mut graph = vec![];
        let mut memo = HashMap::new();
        let root = self.module(scope, files, entry, &mut memo, &mut graph)?;
        if let Some(&code) = self.by_entry.get(&root) {
            self.versions.get_mut(&code).unwrap().fresh = false;
            return Ok(code);
        }
        let module = v8::Local::new(scope, &self.modules[&root].global);
        v8::tc_scope!(let tc, scope);
        if module.get_status() == v8::ModuleStatus::Uninstantiated && module.instantiate_module(tc, resolve).is_none() {
            anyhow::bail!("{entry}: {}", tc.exception().map(|e| e.to_rust_string_lossy(tc)).unwrap_or_default());
        }
        if module.get_status() != v8::ModuleStatus::Evaluated {
            let done = module.evaluate(tc);
            tc.perform_microtask_checkpoint();
            if done.is_none() || module.get_status() == v8::ModuleStatus::Errored {
                let e = module.get_exception();
                anyhow::bail!("{entry}: {}", e.to_rust_string_lossy(tc));
            }
        }
        let namespace: v8::Local<v8::Object> = module.get_module_namespace().try_into()?;
        let code = self.next;
        for h in &graph {
            self.modules.get_mut(h).unwrap().held += 1;
        }
        self.versions
            .insert(code, Version { entry: root, namespace: v8::Global::new(tc, namespace), graph, fresh: true });
        self.by_entry.insert(root, code);
        Ok(code)
    }

    /// Whether a version was new when loaded, so its namespace is to be handed to the runtime.
    pub fn fresh(&self, code: u32) -> bool {
        self.versions[&code].fresh
    }

    pub fn namespace(&self, code: u32) -> v8::Global<v8::Object> {
        self.versions[&code].namespace.clone()
    }

    pub fn hash(&self, code: u32) -> String {
        self.versions.get(&code).map(|v| hex(&v.entry)).unwrap_or_default()
    }

    pub fn by_hash(&self, hash: &str) -> Option<u32> {
        self.versions.iter().find(|(_, v)| hex(&v.entry) == hash).map(|(&c, _)| c)
    }

    /// How many modules are loaded.
    pub fn len(&self) -> usize {
        self.modules.len()
    }

    pub fn is_empty(&self) -> bool {
        self.modules.is_empty()
    }

    /// Forgets a version, and each of its modules no other version holds, for V8 to collect.
    pub fn drop(&mut self, code: u32) {
        let Some(version) = self.versions.remove(&code) else { return };
        self.by_entry.remove(&version.entry);
        for h in version.graph {
            let m = self.modules.get_mut(&h).unwrap();
            m.held -= 1;
            if m.held == 0 {
                let m = self.modules.remove(&h).unwrap();
                LINKS.with(|links| {
                    for linked in links.borrow_mut().values_mut() {
                        linked.retain(|l| l.module != m.global);
                    }
                });
                WASM.with(|w| {
                    for compiled in w.borrow_mut().values_mut() {
                        compiled.retain(|(module, _)| *module != m.global);
                    }
                });
            }
        }
    }

    fn module(
        &mut self,
        scope: &mut v8::PinScope,
        files: &BTreeMap<String, Vec<u8>>,
        path: &str,
        memo: &mut HashMap<String, Hash>,
        graph: &mut Vec<Hash>,
    ) -> anyhow::Result<Hash> {
        if let Some(h) = memo.get(path) {
            return Ok(*h);
        }
        let bytes = match files.get(path) {
            Some(b) => b.as_slice(),
            None if path == "one" => ONE.as_bytes(),
            None => anyhow::bail!("no file {path}"),
        };
        let source_hash = sha256(bytes);
        if path.ends_with(".wasm") {
            let mut hasher = Sha256::new();
            hasher.update(path.as_bytes());
            hasher.update(b"\0");
            hasher.update(source_hash);
            let id: Hash = hasher.finalize().into();
            memo.insert(path.to_string(), id);
            graph.push(id);
            if !self.modules.contains_key(&id) {
                let module = wasm(scope, path, bytes)?;
                let global = v8::Global::new(scope, module);
                let url = format!("app:///{path}");
                LINKS.with(|links| {
                    links.borrow_mut().entry(module.get_identity_hash().get()).or_default().push(Linked {
                        module: global.clone(),
                        url,
                        imports: HashMap::new(),
                    })
                });
                self.modules.insert(id, Module { global, held: 0 });
            }
            return Ok(id);
        }
        let text = std::str::from_utf8(bytes)?;
        let js = if path.ends_with(".ts") || path.ends_with(".mts") { strip(path, text)? } else { text.to_string() };
        let module = self.compile(scope, path, &source_hash, &js)?;
        let requests = module.get_module_requests();
        let mut imports = vec![];
        for i in 0..requests.length() {
            let request: v8::Local<v8::ModuleRequest> = requests.get(scope, i).unwrap().try_into()?;
            let specifier = request.get_specifier().to_rust_string_lossy(scope);
            let child_path = if specifier == "one" { specifier.clone() } else { join(path, &specifier) };
            let child = self.module(scope, files, &child_path, memo, graph)?;
            imports.push((specifier, child));
        }
        let mut hasher = Sha256::new();
        hasher.update(path.as_bytes());
        hasher.update(b"\0");
        hasher.update(source_hash);
        for (specifier, child) in &imports {
            hasher.update(specifier.as_bytes());
            hasher.update(child);
        }
        let id: Hash = hasher.finalize().into();
        memo.insert(path.to_string(), id);
        graph.push(id);
        if !self.modules.contains_key(&id) {
            let global = v8::Global::new(scope, module);
            let imports = imports.into_iter().map(|(s, c)| (s, self.modules[&c].global.clone())).collect();
            let url = format!("app:///{path}");
            LINKS.with(|links| {
                links.borrow_mut().entry(module.get_identity_hash().get()).or_default().push(Linked {
                    module: global.clone(),
                    url,
                    imports,
                })
            });
            self.modules.insert(id, Module { global, held: 0 });
        }
        Ok(id)
    }

    fn compile<'s>(
        &mut self,
        scope: &mut v8::PinScope<'s, '_>,
        path: &str,
        source_hash: &Hash,
        js: &str,
    ) -> anyhow::Result<v8::Local<'s, v8::Module>> {
        let name = v8::String::new(scope, path).unwrap();
        let text = v8::String::new(scope, js).ok_or_else(|| anyhow::anyhow!("{path} is too long"))?;
        let origin = v8::ScriptOrigin::new(scope, name.into(), 0, 0, false, 0, None, false, false, true, None);
        let cached = self.cache.as_ref().and_then(|c| c.get(source_hash));
        v8::tc_scope!(let tc, scope);
        self.compiled += 1;
        let module = match &cached {
            Some(data) => {
                let mut source =
                    v8::script_compiler::Source::new_with_cached_data(text, Some(&origin), v8::CachedData::new(data));
                let m = v8::script_compiler::compile_module2(
                    tc,
                    &mut source,
                    v8::script_compiler::CompileOptions::ConsumeCodeCache,
                    v8::script_compiler::NoCacheReason::NoReason,
                );
                if source.get_cached_data().is_some_and(|d| !d.rejected()) {
                    self.cached += 1;
                }
                m
            }
            None => {
                let mut source = v8::script_compiler::Source::new(text, Some(&origin));
                v8::script_compiler::compile_module(tc, &mut source)
            }
        };
        let Some(module) = module else {
            anyhow::bail!("{path}: {}", tc.exception().map(|e| e.to_rust_string_lossy(tc)).unwrap_or_default());
        };
        if cached.is_none()
            && let Some(cache) = &self.cache
            && let Some(data) = module.get_unbound_module_script(tc).create_code_cache()
        {
            cache.put(source_hash, &data);
        }
        Ok(module)
    }
}

#[cfg(feature = "v8")]
/// `specifier` from the file at `from`, as a path among an app's files.
fn join(from: &str, specifier: &str) -> String {
    let mut parts: Vec<&str> = from.split('/').collect();
    parts.pop();
    for part in specifier.split('/') {
        match part {
            "." | "" => {}
            ".." => {
                parts.pop();
            }
            p => parts.push(p),
        }
    }
    parts.join("/")
}
