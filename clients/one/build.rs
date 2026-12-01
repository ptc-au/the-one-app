include!("../../core/client/build_name.rs");

fn main() {
    name_build();
    if std::env::var("CARGO_CFG_TARGET_OS").is_ok_and(|target| target == "windows") {
        embed_manifest::embed_manifest_file("one.manifest").expect("the manifest is embedded");
    }
}
