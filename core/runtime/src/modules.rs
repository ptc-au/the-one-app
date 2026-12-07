//! Strips TypeScript types in place so QuickJS can load `.ts` modules while keeping original line numbers.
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
