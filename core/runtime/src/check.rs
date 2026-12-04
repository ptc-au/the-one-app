//! Whether an app's code keeps to the subset of TypeScript the runtime runs, as a deploy checks it: TypeScript's own
//! compiler (`tsc` 7) type-checks it with only erasable syntax (`erasableSyntaxOnly`, as its types are stripped in
//! place) and that its state and messages are plain data; and a few rules it can't say are checked here. Every
//! process of every app shares an isolate, so nothing at a module's top level may change; and an app reaches the world
//! only through its needs, not Node's or Deno's.
use std::path::Path;
use swc_common::{FileName, SourceMap, Spanned, sync::Lrc};
use swc_ecma_ast::{Decl, EsVersion, Expr, Ident, ModuleDecl, ModuleItem, Stmt, VarDeclKind};
use swc_ecma_parser::{Syntax, TsSyntax, parse_file_as_module};
use swc_ecma_visit::{Visit, VisitWith};

/// Modules an app may not import: the world, other than through its needs.
const FORBIDDEN: &[&str] = &["fs", "net", "child_process", "dgram", "cluster", "worker_threads", "http", "https", "os", "process"];

/// Each way a file breaks the rules, as `<path>:<line>: <what>`.
pub fn lint(path: &str, source: &str) -> Vec<String> {
    let cm: Lrc<SourceMap> = Default::default();
    let fm = cm.new_source_file(FileName::Custom(path.into()).into(), source.to_string());
    let mut errors = vec![];
    let syntax = Syntax::Typescript(TsSyntax { tsx: path.ends_with(".tsx"), ..Default::default() });
    let module = match parse_file_as_module(&fm, syntax, EsVersion::latest(), None, &mut errors) {
        Ok(m) => m,
        Err(e) => return vec![format!("{path}: {}", e.kind().msg())],
    };
    let mut found = vec![];
    let at = |span: swc_common::Span| cm.lookup_char_pos(span.lo).line;
    for item in &module.body {
        let decl = match item {
            ModuleItem::Stmt(Stmt::Decl(d)) => Some(d),
            ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(e)) => Some(&e.decl),
            ModuleItem::ModuleDecl(ModuleDecl::Import(i)) => {
                let src = i.src.value.to_string_lossy().to_string();
                let bare = src.strip_prefix("node:").unwrap_or(&src);
                if src.starts_with("node:") || FORBIDDEN.contains(&bare) {
                    found.push(format!("{path}:{}: imports {src}: an app reaches the world only through its needs", at(i.span)));
                }
                None
            }
            _ => None,
        };
        if let Some(Decl::Var(v)) = decl {
            for d in &v.decls {
                let line = at(d.span);
                if v.kind != VarDeclKind::Const {
                    found.push(format!("{path}:{line}: a module-level `{}` is state every process shares: keep it in a process's state", if v.kind == VarDeclKind::Let { "let" } else { "var" }));
                } else if let Some(init) = &d.init
                    && let Some(what) = mutable(init)
                {
                    found.push(format!("{path}:{line}: a module-level {what} can be changed by any process: freeze it (Object.freeze) or make it in a step"));
                }
            }
        }
    }
    struct Globals<'a>(Vec<(swc_common::Span, &'a str)>);
    impl<'a> Visit for Globals<'a> {
        fn visit_ident(&mut self, i: &Ident) {
            for name in ["Deno", "process", "require"] {
                if i.sym == name {
                    self.0.push((i.span(), name));
                }
            }
        }
    }
    let mut globals = Globals(vec![]);
    module.visit_with(&mut globals);
    for (span, name) in globals.0 {
        found.push(format!("{path}:{}: uses {name}: an app reaches the world only through its needs", at(span)));
    }
    found
}

/// What's mutable about a module-level constant's value, if anything.
fn mutable(e: &Expr) -> Option<&'static str> {
    match e {
        Expr::Array(_) => Some("array"),
        Expr::Object(_) => Some("object"),
        Expr::New(_) => Some("object made with `new`"),
        Expr::Lit(swc_ecma_ast::Lit::Regex(r)) if r.flags.contains('g') || r.flags.contains('y') => Some("regular expression with a lastIndex (/g or /y)"),
        Expr::Paren(p) => mutable(&p.expr),
        Expr::TsAs(a) => mutable(&a.expr),
        Expr::TsConstAssertion(a) => mutable(&a.expr),
        Expr::TsSatisfies(s) => mutable(&s.expr),
        _ => None,
    }
}

/// The TypeScript options an app's code is checked with.
pub const TSCONFIG: &str = r#"{
  "compilerOptions": {
    "target": "ES2024",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2024", "DOM"],
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "skipLibCheck": true
  }
}"#;

/// Checks an app's code in `dir` from `entry`: the lint rules on each file, then `tsc` (TypeScript 7) on all, with a
/// file that says its state and messages are plain data. Each problem, as a line.
pub fn check(dir: &Path, entry: &str, tsc: &Path) -> anyhow::Result<Vec<String>> {
    let mut found = vec![];
    let mut files = vec![];
    for e in std::fs::read_dir(dir)? {
        let p = e?.path();
        if p.extension().is_some_and(|x| x == "ts") {
            found.extend(lint(&p.display().to_string(), &std::fs::read_to_string(&p)?));
            files.push(p);
        }
    }
    let work = std::env::temp_dir().join(format!("runtime-check-{}", std::process::id()));
    std::fs::create_dir_all(&work)?;
    let entry = dir.join(entry).canonicalize()?;
    std::fs::write(work.join("needs.d.ts"), include_str!("../types/needs.d.ts"))?;
    std::fs::write(
        work.join("plain.ts"),
        format!(
            r#"import type {{ Plain }} from "./needs.d.ts";
import type * as app from "{entry}";
type IsPlain<T> = [T] extends [Plain] ? true : false;
export const state: IsPlain<Awaited<ReturnType<typeof app.step>>> = true;
export const message: IsPlain<Parameters<typeof app.step>[1]> = true;
"#,
            entry = entry.display()
        ),
    )?;
    let mut config: serde_json::Value = serde_json::from_str(TSCONFIG)?;
    let mut list: Vec<String> = files.iter().map(|f| f.canonicalize().map(|f| f.display().to_string())).collect::<Result<_, _>>()?;
    list.push(work.join("plain.ts").display().to_string());
    config["files"] = serde_json::json!(list);
    std::fs::write(work.join("tsconfig.json"), serde_json::to_string_pretty(&config)?)?;
    let out = std::process::Command::new(tsc).arg("-p").arg(work.join("tsconfig.json")).arg("--pretty").arg("false").output()?;
    let text = String::from_utf8_lossy(&out.stdout).to_string() + &String::from_utf8_lossy(&out.stderr);
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        found.push(if line.contains("plain.ts") && line.contains("type 'false'") {
            format!("{line} (its state or messages aren't plain data)")
        } else {
            line.to_string()
        });
    }
    let _ = std::fs::remove_dir_all(&work);
    Ok(found)
}
