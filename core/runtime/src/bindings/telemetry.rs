//! `env.TELEMETRY.record`: converts server telemetry records into Cloudflare Basin Pipelines JSON rows
//! (`one_traces`, `one_logs`, `one_metrics`), matching the Iceberg table schemas.
//!
//! Names, sizes and outcomes only: what an app records says nothing anyone wrote, was given or answered.
use serde_json::{Map, Value, json};

/// The longest text kept of a name, an attribute or an error.
const LONGEST: usize = 1000;

fn short(text: &str) -> String {
    text.chars().take(LONGEST).collect()
}

/// Which server says it, as One Core's resource says: its key, its machine's name (the first 8 characters of its key
/// until it has one) and its build.
pub struct Server<'a> {
    pub key: &'a str,
    pub name: &'a str,
    pub build: &'a str,
}

/// JSON rows for Cloudflare Basin Pipelines (`one_traces`, `one_logs`, `one_metrics`), matching the Iceberg table
/// schemas, returned as `{ traces, logs, metrics }` or `None` if `records` produced nothing.
pub fn json_batch(
    records: &[Value],
    over: &Map<String, Value>,
    server: &Server,
    now_ns: u64,
    mut random: impl FnMut(&mut [u8]),
) -> Option<Value> {
    let resource = json!({
        "service.name": "one-server",
        "service.version": server.build,
        "one.server": server.key,
        "host.name": server.name,
    });
    let (mut traces, mut logs, mut metrics) = (vec![], vec![], vec![]);
    let now_us = (now_ns / 1_000) as i64;
    for record in records {
        let Some(name) = record["name"].as_str() else { continue };
        let mut attrs = record["attributes"].as_object().cloned().unwrap_or_default();
        attrs.extend(over.clone());
        let time_us = record["time"].as_u64().map_or(now_us, |ms| (ms * 1_000) as i64);
        let error = record["error"].as_str().map(short);
        let str_attr = |map: &Map<String, Value>, k: &str| map.get(k).and_then(Value::as_str).map(short);
        if let Some(value) = record["value"].as_f64() {
            metrics.push(json!({
                "timestamp": time_us,
                "metric_name": short(name),
                "value": value,
                "le": Value::Null,
                "service_name": "one-server",
                "host_name": server.name,
                "one_app": str_attr(&attrs, "one.app"),
                "one_tool": str_attr(&attrs, "one.tool"),
                "one_outcome": str_attr(&attrs, "one.outcome"),
                "one_for": str_attr(&attrs, "one.for"),
                "one_device": str_attr(&attrs, "one.device"),
                "attributes": attrs,
            }));
        } else if let Some(took) = record["took"].as_f64() {
            let mut span_id = [0u8; 8];
            random(&mut span_id);
            let given = |k: &str, len: usize| {
                record[k].as_str().filter(|h| h.len() == len * 2 && h.bytes().all(|b| b.is_ascii_hexdigit()))
            };
            let (trace_id, parent_span_id) = match (given("traceId", 16), given("spanId", 8)) {
                (Some(t), Some(p)) => (t.to_string(), p.to_string()),
                _ => {
                    let mut t = [0u8; 16];
                    random(&mut t);
                    (hex::encode(t), String::new())
                }
            };
            let kind = match record["kind"].as_str() {
                Some("client") => "SPAN_KIND_CLIENT",
                Some("server") => "SPAN_KIND_SERVER",
                _ => "SPAN_KIND_INTERNAL",
            };
            let duration_nano = (took * 1e6) as i64;
            let start_us = time_us.saturating_sub((took * 1_000.0) as i64);
            let status_code = attrs.get("http.response.status_code").and_then(Value::as_i64);
            traces.push(json!({
                "timestamp": start_us,
                "timestamp_end": time_us,
                "duration_nano": duration_nano,
                "trace_id": trace_id,
                "span_id": hex::encode(span_id),
                "parent_span_id": parent_span_id,
                "span_kind": kind,
                "span_name": short(name),
                "span_status_code": if error.is_some() { "STATUS_CODE_ERROR" } else { "STATUS_CODE_UNSET" },
                "span_status_message": error.unwrap_or_default(),
                "service_name": "one-server",
                "host_name": server.name,
                "service_version": server.build,
                "os_type": std::env::consts::OS,
                "one_app": str_attr(&attrs, "one.app"),
                "one_tool": str_attr(&attrs, "one.tool"),
                "one_outcome": str_attr(&attrs, "one.outcome"),
                "one_for": str_attr(&attrs, "one.for"),
                "one_device": str_attr(&attrs, "one.device"),
                "one_server": server.key,
                "http_status_code": status_code,
                "span_attributes": attrs,
                "resource_attributes": resource,
                "span_events": [],
            }));
        } else {
            attrs.insert("event.name".into(), json!(short(name)));
            let (severity, text) = match error {
                Some(e) => (17, e),
                None => (9, short(name)),
            };
            logs.push(json!({
                "timestamp": time_us,
                "observed_timestamp": now_us,
                "trace_id": record["traceId"].as_str().unwrap_or_default(),
                "span_id": record["spanId"].as_str().unwrap_or_default(),
                "severity_number": severity,
                "severity_text": if severity == 17 { "ERROR" } else { "INFO" },
                "body": text,
                "event_name": short(name),
                "service_name": "one-server",
                "host_name": server.name,
                "one_app": str_attr(&attrs, "one.app"),
                "one_for": str_attr(&attrs, "one.for"),
                "one_device": str_attr(&attrs, "one.device"),
                "log_attributes": attrs,
                "resource_attributes": resource,
            }));
        }
    }
    if traces.is_empty() && logs.is_empty() && metrics.is_empty() {
        return None;
    }
    Some(json!({ "traces": traces, "logs": logs, "metrics": metrics }))
}
