include!("../../core/client/build_name.rs");

fn main() {
    let target = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let phone = target == "android" || target == "ios";
    println!("cargo::rustc-check-cfg=cfg(desktop)");
    println!("cargo::rustc-check-cfg=cfg(mobile)");
    if phone {
        println!("cargo::rustc-cfg=mobile");
    } else {
        println!("cargo::rustc-cfg=desktop");
    }
    // A phone's program is this library, which its system starts; a computer's is `one` (`clients/one`), which names its
    // build as it builds, so a new commit builds that and not this.
    if phone {
        name_build();
    }
    #[cfg(feature = "window")]
    {
        ui();
        demo();
    }
    #[cfg(feature = "window")]
    if !phone {
        phosphor();
    }
}

/// The UI library, as the client's own pages draw with it (`hosts::file`): built for this program from `core/ui` as it is
/// (`bun build.js <folder>`), so they show before the device is in its network, with no network, and while its
/// network's is newer than this program draws, as a system's own screens come with it. A newer one its network has
/// goes in its place once it's kept (`page`). What a native host loads of it: Solid, the UI library
/// built for one, and its tables.
#[cfg(feature = "window")]
fn ui() {
    use std::fmt::Write;
    let folder = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("cargo says"));
    // Not canonicalized: Cargo records a watched path that starts with this package's folder relative to it
    // (`../../core/ui/src`), the same in every checkout, so a build copied from another (`tooling/copy-build`) doesn't
    // run this again, and build the app again after it.
    let ui = folder.join("../../core/ui");
    for made_from in ["src", "build.js", "tables.ts", "package.json", "bun.lock"] {
        println!("cargo::rerun-if-changed={}", ui.join(made_from).display());
    }
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("cargo says")).join("ui");
    let bun = |args: &[&std::ffi::OsStr]| {
        let status = std::process::Command::new("bun").args(args).current_dir(&ui).status().expect("bun builds the UI library: `mise install` has it");
        assert!(status.success(), "the UI library didn't build: bun {args:?} in {}", ui.display());
    };
    bun(&["install".as_ref(), "--frozen-lockfile".as_ref()]);
    bun(&["build.js".as_ref(), out.as_os_str()]);
    // Its JS: Solid's (`solid.js`, `internal.js` and their chunks), and the UI library (`ui.js`, `web.js` and theirs) from
    // `native/`, where this app's renderer loads it (`Resolve` in the renderer's js/quickjs.rs), and not again beside it.
    let files = |folder: &'static str| std::fs::read_dir(out.join(folder)).expect("the UI library built").map(move |file| format!("{folder}{}", file.expect("a file").file_name().to_string_lossy()));
    let files = files("").filter(|file| file.ends_with(".js") && !file.starts_with("ui") && !file.starts_with("web")).chain(files("native/").filter(|file| file.ends_with(".js"))).chain(["tokens.json".to_owned(), "styles.json".to_owned()]);
    let mut table = "/// The UI library's files the client's own pages load, by the path each is served at.\npub const UI: &[(&str, &[u8])] = &[\n".to_owned();
    // Each by where Cargo says OUT_DIR is as it's compiled, not where this ran: a build copied from another checkout
    // (`tooling/copy-build`) runs this only when the UI library changed, and its files are this checkout's.
    for file in files {
        writeln!(table, "    (\"/ui/client/{file}\", include_bytes!(concat!(env!(\"OUT_DIR\"), \"/ui/{file}\"))),").expect("a String takes it");
    }
    table.push_str("];\n");
    std::fs::write(out.with_file_name("ui.rs"), table).expect("OUT_DIR takes it");
}

/// Phosphor's icons, regular and fill, from the UI library's `@phosphor-icons/core` (which `ui` installs), as a sorted
/// table of each one's SVG by its name there (`microphone`, `moon-fill`), for what an app's page puts in its menu bar
/// extra's icon's place (`computer::menu_bar`).
#[cfg(feature = "window")]
fn phosphor() {
    use std::fmt::Write;
    let folder = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("cargo says"));
    let installed = "../../core/ui/node_modules/@phosphor-icons/core/assets";
    let assets = folder.join(installed);
    let mut icons: Vec<(String, std::path::PathBuf)> = ["regular", "fill"]
        .iter()
        .flat_map(|weight| std::fs::read_dir(assets.join(weight)).expect("Phosphor has its weights"))
        .map(|file| file.expect("a file").path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "svg"))
        .map(|path| (path.file_stem().expect("a name").to_string_lossy().into_owned(), path))
        .collect();
    icons.sort();
    let mut table = "/// Phosphor's icons, regular and fill, by their names, sorted.\nstatic PHOSPHOR: &[(&str, &str)] = &[\n".to_owned();
    // Each by where this package is as it's compiled, as `ui`'s are.
    for (name, path) in icons {
        // With `/` on Windows too: its `\` would start an escape in the string literal.
        let file = path.strip_prefix(&assets).expect("read from there").components().map(|part| part.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/");
        writeln!(table, "    ({name:?}, include_str!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/{installed}/{file}\"))),").expect("a String takes it");
    }
    table.push_str("];\n");
    std::fs::write(std::path::PathBuf::from(std::env::var("OUT_DIR").expect("cargo says")).join("phosphor.rs"), table).expect("OUT_DIR takes it");
}

/// The apps a device shows in demo mode (`src/demo.rs`): Home Screen and the examples, built as a server builds an app
/// (`demo/build.ts`), as a table of each file by the path it's served at: `<app>/client/<path>`, `<app>/server/index.js`.
#[cfg(feature = "window")]
fn demo() {
    use std::fmt::Write;
    let folder = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("cargo says"));
    let (core, apps) = (folder.join("../../core"), folder.join("../../apps"));
    for made_from in ["runtime/examples", "runtime/check", "runtime/bundle", "ui/src", "ui/app.js"] {
        println!("cargo::rerun-if-changed={}", core.join(made_from).display());
    }
    println!("cargo::rerun-if-changed={}", apps.join("home-screen").display());
    println!("cargo::rerun-if-changed=demo/build.ts");
    let bun = |args: &[&std::ffi::OsStr], folder: &std::path::Path| {
        let status = std::process::Command::new("bun").args(args).current_dir(folder).status().expect("bun builds the demo's apps: `mise install` has it");
        assert!(status.success(), "the demo's apps didn't build: bun {args:?} in {}", folder.display());
    };
    // The check's parser, which makes an app's page, and the UI library's builder, which `ui` installed.
    bun(&["install".as_ref(), "--frozen-lockfile".as_ref()], &core.join("runtime/check"));
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("cargo says")).join("demo");
    bun(&["demo/build.ts".as_ref(), out.as_os_str()], &folder);
    let mut files: Vec<String> = files_under(&out)
        .into_iter()
        // With `/` on Windows too: its `\` would start an escape in the string literal.
        .map(|path| path.strip_prefix(&out).expect("under it").components().map(|part| part.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"))
        .filter(|path| !path.ends_with(".map"))
        .collect();
    files.sort();
    let mut table = "/// The demo's apps' files, by the path each is served at.\npub const APPS: &[(&str, &[u8])] = &[\n".to_owned();
    for file in files {
        writeln!(table, "    ({file:?}, include_bytes!(concat!(env!(\"OUT_DIR\"), \"/demo/{file}\"))),").expect("a String takes it");
    }
    table.push_str("];\n");
    std::fs::write(out.with_file_name("demo.rs"), table).expect("OUT_DIR takes it");
}

/// Every file under `folder`.
#[cfg(feature = "window")]
fn files_under(folder: &std::path::Path) -> Vec<std::path::PathBuf> {
    std::fs::read_dir(folder).expect("a folder").flat_map(|entry| {
        let path = entry.expect("a file").path();
        if path.is_dir() { files_under(&path) } else { vec![path] }
    }).collect()
}
