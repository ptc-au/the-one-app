use std::process::ExitCode;

/// One program: asked nothing, it's the app, and asked anything, it's the CLI and MCP. Built without its window, it's
/// only those. A `one:` link alone is the app's: Linux and Windows open a link with its program by giving it as the
/// only argument.
fn main() -> ExitCode {
    client::set_build(env!("ONE_BUILD"));
    // A Mac's malloc keeps every small block's page it frees, unless the process starts with `MallocSpaceEfficient`
    // set, which it reads only as it starts. A Mac's app held 69 MB of freed pages beside 62 MB in use (16 Dec), and a
    // test there kept 137 MB after freeing 80% of its blocks, 76 MB space efficient. It makes malloc and free slower
    // (32 to 180 ns), which the app's ~35,000 a second barely feel. So the app starts itself again with it.
    #[cfg(all(feature = "window", target_os = "macos"))]
    if std::env::args().len() == 1 && std::env::var_os("MallocSpaceEfficient").is_none() {
        use std::os::unix::process::CommandExt;
        if let Ok(program) = std::env::current_exe() {
            let error = std::process::Command::new(program).env("MallocSpaceEfficient", "1").exec();
            eprintln!("the app didn't start again space efficient: {error}");
        }
    }
    // App window or macOS app shim started from its shortcut bundle (`app::host`).
    #[cfg(feature = "window")]
    if std::env::args().len() == 1 {
        let entrypoint = std::env::var("ONE_APP").ok();
        #[cfg(target_os = "macos")]
        let entrypoint = entrypoint.or_else(|| client::shim_info().map(|(entrypoint, _)| entrypoint));
        if let Some(entrypoint) = entrypoint {
            return app::host::run(entrypoint.clone(), std::env::var("ONE_SUBJECT").ok(), entrypoint);
        }
    }
    #[cfg(feature = "window")]
    if std::env::args().len() == 1 || std::env::args().len() == 2 && std::env::args().nth(1).is_some_and(|arg| arg.starts_with("one:")) {
        app::run();
        return ExitCode::SUCCESS;
    }
    cli::main()
}
