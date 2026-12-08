use std::process::ExitCode;

/// One program: asked nothing, it's the app, and asked anything, it's the CLI and MCP. Built without its window, it's
/// only those. A `one:` link alone is the app's: Linux and Windows open a link with its program by giving it as the
/// only argument.
fn main() -> ExitCode {
    client::set_build(env!("ONE_BUILD"));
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
