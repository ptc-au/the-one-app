use serde_json::Value;

fn main() {
    // What the app is to the system it's on, out of a Mac's bundle, is its identifier (`clients/app/app.json`),
    // and its name that file's `productName` (`identifier` and `app_name`). The identifier names the folder a client on a
    // computer is kept in, so the CLI keeps what the app does.
    println!("cargo:rerun-if-changed=../../clients/app/app.json");
    let config = std::fs::read_to_string("../../clients/app/app.json").expect("clients/app/app.json is there");
    let config = serde_json::from_str::<Value>(&config).expect("app.json is JSON");
    let identifier = config["identifier"].as_str().expect("app.json has an identifier").to_owned();
    println!("cargo:rustc-env=ONE_APP_NAME={}", config["productName"].as_str().expect("app.json has the app's name"));
    // A debug build is a different app to the system, as Chrome Canary and Electron's and Expo's development builds
    // are: its own folder, never the installed one's, so a build tried from a checkout can't open its person's own
    // client. `ONE_HOME` still says where it's kept instead.
    let identifier = if std::env::var("PROFILE").is_ok_and(|profile| profile == "debug") { format!("{identifier}.dev") } else { identifier };
    println!("cargo:rustc-env=ONE_IDENTIFIER={identifier}");
}
