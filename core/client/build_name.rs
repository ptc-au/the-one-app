// What a program that names its build has in its build script (`include!`d by it): the build it is, as `tooling/version`
// names it from the commit checked out, which a server and a phone's app are named by too, as `ONE_BUILD` for the
// program to give `client::set_build`. It isn't `client`'s own build script, which would build `client` and everything
// built on it again for every commit: only the program that names itself builds again, as Cargo's own `version` and
// `rustc -vV` are the binary's. It's named again whenever the commit does: git's HEAD, or the branch it's on. Not when
// git's index does, which git writes whenever it looks at the files (`git status`), and every program would be built
// again for nothing: its `.dirty` is what was uncommitted when the commit last changed. Nor when `packed-refs` does,
// which a `git fetch` in any worktree of the repo rewrites: a branch that's only in it has no file of its own, which
// Cargo takes as changed every build.
fn name_build() {
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git").args(args).output().expect("git is there");
        String::from_utf8(output.stdout).expect("git says text").trim().to_owned()
    };
    let branch = git(&["symbolic-ref", "-q", "HEAD"]);
    for watched in ["HEAD", branch.as_str()].into_iter().filter(|path| !path.is_empty()) {
        println!("cargo:rerun-if-changed={}", git(&["rev-parse", "--path-format=absolute", "--git-path", watched]));
    }
    // A release names it itself where it builds from files a build changes, as a phone's Xcode project is
    // (`tooling/testflight`), from the commit before they're changed: otherwise every such build is `.dirty`.
    println!("cargo:rerun-if-env-changed=ONE_BUILD");
    let build = std::env::var("ONE_BUILD").unwrap_or_else(|_| {
        let version = format!("{}/tooling/version", git(&["rev-parse", "--show-toplevel"]));
        let named = std::process::Command::new("sh").arg(version).output().expect("tooling/version names the build");
        String::from_utf8(named.stdout).expect("a build's name is text").trim().to_owned()
    });
    println!("cargo:rustc-env=ONE_BUILD={build}");
}
