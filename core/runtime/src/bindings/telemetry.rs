//! `env.TELEMETRY.record`: records, as GreptimeDB's tool `record` takes them, made OTLP as One Core's SDK exports
//! what it gathers (`OneCore.Otlp`), and told to the apps that observe `exported`, as One Core's servers tell them. Each
//! record is
//! - with a `value`, a number: a histogram's point, by its name and attributes, as `gen_ai.client.token.usage` is;
//! - with `took`, in milliseconds, something that ended at its `time`: a span, in the trace its `traceId` says if it
//!   says one, with an `error` if it failed;
//! - otherwise a log line, an error if it has an `error`.
//!
//! Names, sizes and outcomes only: what an app records says nothing anyone wrote, was given or answered.
use base64::Engine as _;
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{AnyValue, InstrumentationScope, KeyValue, any_value};
use opentelemetry_proto::tonic::logs::v1::{LogRecord, ResourceLogs, ScopeLogs};
use opentelemetry_proto::tonic::metrics::v1::{
    AggregationTemporality, Histogram, HistogramDataPoint, Metric, ResourceMetrics, ScopeMetrics, metric,
};
use opentelemetry_proto::tonic::resource::v1::Resource;
use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Span, Status, span, status};
use prost::Message;
use serde_json::{Map, Value, json};

/// The longest text kept of a name, an attribute or an error.
const LONGEST: usize = 1000;

fn short(text: &str) -> String {
    text.chars().take(LONGEST).collect()
}

fn attribute(key: &str, value: &Value) -> Option<KeyValue> {
    let value = match value {
        Value::String(s) => any_value::Value::StringValue(short(s)),
        Value::Bool(b) => any_value::Value::BoolValue(*b),
        Value::Number(n) => match n.as_i64() {
            Some(i) => any_value::Value::IntValue(i),
            None => any_value::Value::DoubleValue(n.as_f64()?),
        },
        _ => return None,
    };
    Some(KeyValue { key: key.into(), value: Some(AnyValue { value: Some(value) }), ..Default::default() })
}

fn attributes(of: &Map<String, Value>) -> Vec<KeyValue> {
    of.iter().filter_map(|(k, v)| attribute(k, v)).collect()
}

fn scope() -> Option<InstrumentationScope> {
    Some(InstrumentationScope { name: "one.runtime".into(), ..Default::default() })
}

/// Which server says it, as One Core's resource says: its key, its machine's name (the first 8 characters of its key
/// until it has one) and its build.
pub struct Server<'a> {
    pub key: &'a str,
    pub name: &'a str,
    pub build: &'a str,
}

/// The `exported` hook's payloads, one for each signal there's something of: `{ signal, otlp }`, OTLP's protobuf in
/// base64. `now` is in nanoseconds since 1970, and `random` gives ids for spans that need them.
pub fn exported(
    records: &[Value],
    over: &Map<String, Value>,
    server: &Server,
    now: u64,
    mut random: impl FnMut(&mut [u8]),
) -> Vec<Value> {
    let resource = Some(Resource {
        attributes: [
            ("service.name", json!("one-server")),
            ("service.version", json!(server.build)),
            ("one.server", json!(server.key)),
            ("host.name", json!(server.name)),
        ]
        .iter()
        .filter_map(|(k, v)| attribute(k, v))
        .collect(),
        ..Default::default()
    });
    let (mut spans, mut points, mut logs) = (vec![], vec![], vec![]);
    for record in records {
        let Some(name) = record["name"].as_str() else { continue };
        let mut attrs = record["attributes"].as_object().cloned().unwrap_or_default();
        attrs.extend(over.clone());
        let time = record["time"].as_u64().map_or(now, |ms| ms * 1_000_000);
        let error = record["error"].as_str().map(short);
        if let Some(value) = record["value"].as_f64() {
            let point = HistogramDataPoint {
                attributes: attributes(&attrs),
                time_unix_nano: time,
                count: 1,
                sum: Some(value),
                bucket_counts: vec![1],
                min: Some(value),
                max: Some(value),
                ..Default::default()
            };
            points.push((short(name), point));
        } else if let Some(took) = record["took"].as_f64() {
            let mut span_id = vec![0; 8];
            random(&mut span_id);
            let given =
                |k: &str, len: usize| record[k].as_str().and_then(|h| hex::decode(h).ok()).filter(|b| b.len() == len);
            let (trace_id, parent) = match (given("traceId", 16), given("spanId", 8)) {
                (Some(t), Some(p)) => (t, p),
                _ => {
                    let mut t = vec![0; 16];
                    random(&mut t);
                    (t, vec![])
                }
            };
            let kind = match record["kind"].as_str() {
                Some("client") => span::SpanKind::Client,
                Some("server") => span::SpanKind::Server,
                _ => span::SpanKind::Internal,
            };
            spans.push(Span {
                trace_id,
                span_id,
                parent_span_id: parent,
                name: short(name),
                kind: kind as i32,
                start_time_unix_nano: time.saturating_sub((took * 1e6) as u64),
                end_time_unix_nano: time,
                attributes: attributes(&attrs),
                status: error.map(|e| Status { message: e, code: status::StatusCode::Error as i32 }),
                ..Default::default()
            });
        } else {
            attrs.insert("event.name".into(), json!(short(name)));
            let (severity, text) = match error {
                Some(e) => (17, e),
                None => (9, short(name)),
            };
            logs.push(LogRecord {
                time_unix_nano: time,
                observed_time_unix_nano: now,
                severity_number: severity,
                severity_text: if severity == 17 { "ERROR" } else { "INFO" }.into(),
                body: Some(AnyValue { value: Some(any_value::Value::StringValue(text)) }),
                attributes: attributes(&attrs),
                ..Default::default()
            });
        }
    }
    let mut out = vec![];
    let mut tell = |signal: &str, bytes: Vec<u8>| {
        out.push(json!({ "signal": signal, "otlp": base64::engine::general_purpose::STANDARD.encode(bytes) }));
    };
    if !spans.is_empty() {
        let scope_spans = vec![ScopeSpans { scope: scope(), spans, ..Default::default() }];
        let request = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans { resource: resource.clone(), scope_spans, ..Default::default() }],
        };
        tell("traces", request.encode_to_vec());
    }
    if !points.is_empty() {
        let metrics = points
            .into_iter()
            .map(|(name, point)| Metric {
                name,
                data: Some(metric::Data::Histogram(Histogram {
                    data_points: vec![point],
                    aggregation_temporality: AggregationTemporality::Delta as i32,
                })),
                ..Default::default()
            })
            .collect();
        let scope_metrics = vec![ScopeMetrics { scope: scope(), metrics, ..Default::default() }];
        let request = ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics { resource: resource.clone(), scope_metrics, ..Default::default() }],
        };
        tell("metrics", request.encode_to_vec());
    }
    if !logs.is_empty() {
        let scope_logs = vec![ScopeLogs { scope: scope(), log_records: logs, ..Default::default() }];
        let request = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs { resource, scope_logs, ..Default::default() }],
        };
        tell("logs", request.encode_to_vec());
    }
    out
}
