//! Checks an app's code for the runtime, as a deploy does: `check <dir> [entry]`, with TypeScript 7's `tsc` on the
//! PATH or at `$TSC`. Each problem on a line, and a failing exit if there's one.
fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let dir = std::path::PathBuf::from(args.next().ok_or_else(|| anyhow::anyhow!("check <dir> [entry]"))?);
    let entry = args.next().unwrap_or_else(|| "main.ts".into());
    let tsc = std::env::var_os("TSC").unwrap_or_else(|| "tsc".into());
    let found = runtime::check::check(&dir, &entry, std::path::Path::new(&tsc))?;
    for f in &found {
        println!("{f}");
    }
    if !found.is_empty() {
        std::process::exit(1);
    }
    println!("{}: keeps to the subset", dir.display());
    Ok(())
}
