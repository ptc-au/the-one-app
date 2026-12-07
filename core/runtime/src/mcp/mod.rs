//! What crosses MCP for an app the runtime serves, in the shapes One Core's server gives today,
//! so today's clients take it unchanged: a tool as `tools/list` lists it, its
//! inputs checked against its `args` and its answer against its `returns` (each said as a sentence a person reads),
//! and an answer or a failure as a `tools/call` result.
use serde_json::{Map, Value, json};

/// The page an assistant shows every app's screen in, the network's router (`core/edge/mcp/mcp.ts`).
pub fn router(build: &str) -> String {
    format!("ui://one/{build}/app.html")
}

/// A query or mutation as `tools/list` lists it: its name, `args` as its `inputSchema`, `returns` as its
/// `outputSchema`, whether it only reads, and its app.
pub fn listed_tool(app: &str, tool: &Value) -> Value {
    let name = format!("{app}_{}", tool["name"].as_str().or(tool["export"].as_str()).unwrap_or_default());
    // A tool that names no properties takes none, as One Core lists it.
    let mut args = tool["args"].clone();
    if args.is_object() && !args["properties"].is_object() {
        args["properties"] = json!({});
    }
    let mut listed = json!({
        "name": name,
        "description": tool["description"],
        "inputSchema": args,
        "annotations": { "readOnlyHint": tool["kind"] == "query", "idempotentHint": tool["idempotent"] == true },
        "_meta": { "app": app },
    });
    if tool["returns"].is_object() {
        listed["outputSchema"] = tool["returns"].clone();
    }
    if let Some(changes) = tool["changes"].as_array() {
        listed["_meta"]["changes"] =
            json!(changes.iter().filter_map(|c| c.as_str()).map(|c| format!("{app}_{c}")).collect::<Vec<_>>());
    }
    listed
}

/// A screen as `tools/list` lists it: an MCP Apps tool, drawn in the router page, at its path.
pub fn listed_route(app: &str, route: &crate::apps::Route, build: &str) -> Value {
    let mut args = route.args.clone().unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
    if !args["properties"].is_object() {
        args["properties"] = json!({});
    }
    args["properties"]["show"] = json!({
        "type": "boolean",
        "description": "Whether the person sees this call's screen in the chat. Set it true when they asked to see it or must act in it (a sign-in, a form to fill in); leave it out when you call it for yourself.",
    });
    let router = router(build);
    json!({
        "name": format!("{app}_{}", route.tool()),
        "description": route.description,
        "inputSchema": args,
        "annotations": { "readOnlyHint": true, "idempotentHint": false },
        "_meta": { "app": app, "ui": { "resourceUri": router }, "openai/outputTemplate": router, "path": route.path() },
    })
}

/// What a tool answered, as MCP's `tools/call` result: an object is its `structuredContent` and its JSON as text,
/// an answer of only `text` is that text, and a file (`$file`) is an image or a resource inside the answer.
pub fn answered(answer: Value) -> Value {
    if let Some(result) = answer.get("$result") {
        let structured = &result["structuredContent"];
        let mut content = vec![json!({ "type": "text", "text": structured.to_string() })];
        for image in result["images"].as_array().into_iter().flatten() {
            content.push(json!({ "type": "image", "mimeType": image["mimeType"], "data": image["data"] }));
        }
        return json!({ "content": content, "structuredContent": structured });
    }
    if let Some(file) = answer.get("$file") {
        let kind = file["mimeType"].as_str().unwrap_or("application/octet-stream").to_string();
        let data = file["base64"].clone();
        let content = if kind.starts_with("image/") {
            json!({ "type": "image", "mimeType": kind, "data": data })
        } else {
            json!({ "type": "resource", "resource": { "uri": "one://file", "mimeType": kind, "blob": data } })
        };
        return json!({ "content": [content], "structuredContent": { "mimeType": kind, "size": file["size"] } });
    }
    if let Value::String(text) = &answer {
        return json!({ "content": [{ "type": "text", "text": text }] });
    }
    if let Some(Value::String(text)) = answer.as_object().filter(|o| o.len() == 1).and_then(|o| o.get("text")) {
        return json!({ "content": [{ "type": "text", "text": text }], "structuredContent": answer });
    }
    let mut result = json!({ "content": [{ "type": "text", "text": answer.to_string() }] });
    if answer.is_object() {
        result["structuredContent"] = answer;
    }
    result
}

/// A status, as AIP-193 has it: its code and, where known, why.
pub fn status(code: u32, message: &str, reason: Option<&str>) -> Value {
    let mut details = vec![];
    if let Some(reason) = reason {
        details.push(json!({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", "domain": "core", "metadata": {}, "reason": reason }));
    }
    details.push(json!({ "@type": "type.googleapis.com/google.rpc.RequestInfo", "requestId": request_id() }));
    json!({ "code": code, "message": message, "details": details })
}

fn request_id() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    hex::encode(b)
}

/// A tool's answer that's an error, saying `why`, with the status it is in `_meta.error`.
pub fn failed(why: &str, code: u32, reason: Option<&str>) -> Value {
    json!({ "content": [{ "type": "text", "text": why }], "isError": true, "_meta": { "error": status(code, why, reason) } })
}

/// A task's failure (`failure` in `js/runtime.js`, or the runtime's own words) as a `tools/call` result. A refusal
/// is said as any error is (code 2, UNKNOWN), as the server today does: only telemetry tells them apart.
pub fn failure(why: &str) -> Value {
    let parsed: Option<Value> = serde_json::from_str(why).ok().filter(|v: &Value| v["name"].is_string());
    let Some(why) = parsed else { return failed(why, 2, None) };
    let message = why["message"].as_str().unwrap_or_default();
    match why["name"].as_str() {
        Some("StatusError") | Some("RefusedError") if why["code"].is_string() => {
            let code = match why["code"].as_str() {
                Some("failed_precondition") => 9,
                Some("permission_denied") => 7,
                Some("resource_exhausted") => 8,
                Some("deadline_exceeded") => 4,
                Some("unavailable") => 14,
                _ => 2,
            };
            failed(message, code, why["reason"].as_str())
        }
        Some("RefusedError") => failed(message, 2, None),
        // What the app threw as an `Error` says itself, as a `raise` of a message does in One Core; anything else (a
        // `TypeError`, a `ReferenceError`) is a fault, said only to an agent.
        Some("Error") => failed(message, 2, None),
        _ => {
            eprintln!("runtime: {}", why["stack"].as_str().unwrap_or(message));
            failed(&format!("Something went wrong.\n\n{}: {message}", why["name"].as_str().unwrap_or("Error")), 2, None)
        }
    }
}

/// Inputs that aren't what a tool's `args` say, as a `tools/call` result: a sentence for each thing wrong.
pub fn invalid(why: &str) -> Value {
    failed(why, 3, Some("INVALID_PARAMS"))
}

/// Whether `value` is what `schema` says: `Err` with a sentence for each thing that isn't, as a person reads it,
/// in the order ExJsonSchema finds them (keywords and properties alphabetically).
pub fn check(schema: &Value, value: &Value) -> Result<(), String> {
    let mut wrong = vec![];
    walk(schema, value, "", &mut wrong);
    if wrong.is_empty() { Ok(()) } else { Err(wrong.join("\n")) }
}

fn kind(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(n) if n.is_i64() || n.is_u64() => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn said(kind: &str) -> &'static str {
    match kind {
        "string" => "text",
        "integer" => "a whole number",
        "number" => "a number",
        "boolean" => "true or false",
        "array" => "a list",
        "object" => "a set of named values",
        _ => "nothing",
    }
}

fn is(kind_wanted: &str, v: &Value) -> bool {
    let k = kind(v);
    kind_wanted == k || (kind_wanted == "number" && k == "integer")
}

fn join(at: &str, part: &str) -> String {
    if at.is_empty() { part.to_string() } else { format!("{at}/{part}") }
}

/// What isn't given but must be, each input's name and what its schema says it is: `command is needed: the command
/// line, run by sh -c …`, or both as `app (the app's name) and on (…) are needed`, as a person reads it.
fn needed(missing: &[(String, Option<&str>)]) -> String {
    let shown = |(name, said): &(String, Option<&str>)| match said {
        Some(said) => format!("{name} ({})", said.trim_end_matches('.')),
        None => name.clone(),
    };
    match missing {
        [(name, Some(said))] => format!("{name} is needed: {}.", said.trim_end_matches('.')),
        [(name, None)] => format!("{name} is needed."),
        many => format!("{} are needed.", said_together(&many.iter().map(shown).collect::<Vec<_>>())),
    }
}

/// Names as a sentence has them: `a`, `a and b`, or `a, b and c`.
fn said_together(names: &[String]) -> String {
    match names.split_last() {
        Some((last, [])) => last.clone(),
        Some((last, rest)) => format!("{} and {last}", rest.join(", ")),
        None => String::new(),
    }
}

fn walk(schema: &Value, value: &Value, at: &str, wrong: &mut Vec<String>) {
    let Some(s) = schema.as_object() else { return };
    let named = |at: &str| if at.is_empty() { "What's given".to_string() } else { at.to_string() };
    let mut keys: Vec<&String> = s.keys().collect();
    keys.sort();
    for key in keys {
        let rule = &s[key];
        match key.as_str() {
            "type" => {
                let kinds: Vec<&str> = match rule {
                    Value::String(k) => vec![k.as_str()],
                    Value::Array(ks) => ks.iter().filter_map(Value::as_str).collect(),
                    _ => vec![],
                };
                if !kinds.is_empty() && !kinds.iter().any(|k| is(k, value)) {
                    let expected = kinds.iter().map(|k| said(k)).collect::<Vec<_>>().join(" or ");
                    wrong.push(format!("{} is {expected}, not {}.", named(at), said(kind(value))));
                }
            }
            "enum" => {
                if let Some(options) = rule.as_array()
                    && !options.contains(value)
                {
                    let words: Vec<String> =
                        options.iter().map(|o| o.as_str().map(String::from).unwrap_or_else(|| o.to_string())).collect();
                    wrong.push(format!("{at} is one of {}.", words.join(", ")));
                }
            }
            "required" => {
                if let (Some(obj), Some(req)) = (value.as_object(), rule.as_array()) {
                    let about = |k: &str| {
                        s.get("properties")
                            .and_then(|props| props.get(k))
                            .and_then(|input| input.get("description"))
                            .and_then(Value::as_str)
                    };
                    let missing: Vec<(String, Option<&str>)> = req
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|k| !obj.contains_key(*k))
                        .map(|k| (join(at, k), about(k)))
                        .collect();
                    if !missing.is_empty() {
                        wrong.push(needed(&missing));
                    }
                }
            }
            "properties" => {
                if let (Some(obj), Some(props)) = (value.as_object(), rule.as_object()) {
                    let mut names: Vec<&String> = props.keys().collect();
                    names.sort();
                    for name in names {
                        if let Some(v) = obj.get(name) {
                            walk(&props[name], v, &join(at, name), wrong);
                        }
                    }
                }
            }
            "additionalProperties" => {
                if let Some(obj) = value.as_object() {
                    let known = s.get("properties").and_then(Value::as_object);
                    let extra = obj.keys().filter(|k| !known.is_some_and(|p| p.contains_key(*k)));
                    for k in extra {
                        match rule {
                            Value::Bool(false) => wrong.push(format!("There's no input named {}.", join(at, k))),
                            Value::Object(_) => walk(rule, &obj[k], &join(at, k), wrong),
                            _ => {}
                        }
                    }
                }
            }
            "items" => {
                if let Some(items) = value.as_array() {
                    for (i, v) in items.iter().enumerate() {
                        walk(rule, v, &join(at, &i.to_string()), wrong);
                    }
                }
            }
            "minimum" | "maximum" | "exclusiveMinimum" | "exclusiveMaximum" => {
                if let (Some(n), Some(bound)) = (value.as_f64(), rule.as_f64()) {
                    let shown = rule.to_string();
                    match key.as_str() {
                        "minimum" if n < bound => wrong.push(format!("{at} is {shown} or more.")),
                        "maximum" if n > bound => wrong.push(format!("{at} is {shown} or less.")),
                        "exclusiveMinimum" if n <= bound => wrong.push(format!("{at} is more than {shown}.")),
                        "exclusiveMaximum" if n >= bound => wrong.push(format!("{at} is less than {shown}.")),
                        _ => {}
                    }
                }
            }
            // The rarer rules are said as ExJsonSchema says them, the rule's own words after where.
            "pattern" => {
                if let (Some(pattern), Some(text)) = (rule.as_str(), value.as_str())
                    && regex::Regex::new(pattern).is_ok_and(|r| !r.is_match(text))
                {
                    wrong.push(rare(at, &format!("Does not match pattern {}.", Value::from(pattern))));
                }
            }
            "const" => {
                if rule != value {
                    wrong.push(rare(at, &format!("Expected data to be {rule}.")));
                }
            }
            // As ExJsonSchema checks it: Elixir's strict `Base.decode64`.
            "contentEncoding" => {
                use base64::Engine;
                if let (Some("base64"), Some(text)) = (rule.as_str(), value.as_str())
                    && base64::engine::general_purpose::STANDARD.decode(text).is_err()
                {
                    wrong.push(rare(at, "Expected the content to be base64-encoded."));
                }
            }
            "minLength" | "maxLength" => {
                if let (Some(text), Some(bound)) = (value.as_str(), rule.as_u64()) {
                    let len = text.chars().count() as u64;
                    if key == "minLength" && len < bound {
                        wrong.push(if bound == 1 {
                            format!("{at} can't be empty.")
                        } else {
                            format!("{at} is {bound} characters or more.")
                        });
                    } else if key == "maxLength" && len > bound {
                        wrong.push(format!("{at} is {bound} characters or fewer."));
                    }
                }
            }
            "minProperties" | "maxProperties" => {
                if let (Some(obj), Some(bound)) = (value.as_object(), rule.as_u64()) {
                    let len = obj.len() as u64;
                    if key == "minProperties" && len < bound {
                        wrong.push(rare(at, &format!("Expected a minimum of {bound} properties but got {len}")));
                    } else if key == "maxProperties" && len > bound {
                        wrong.push(rare(at, &format!("Expected a maximum of {bound} properties but got {len}")));
                    }
                }
            }
            "minItems" | "maxItems" => {
                if let (Some(items), Some(bound)) = (value.as_array(), rule.as_u64()) {
                    let len = items.len() as u64;
                    if key == "minItems" && len < bound {
                        wrong.push(if bound == 1 {
                            format!("{at} can't be empty.")
                        } else {
                            format!("{at} has {bound} or more.")
                        });
                    } else if key == "maxItems" && len > bound {
                        wrong.push(format!("{at} has {bound} or fewer."));
                    }
                }
            }
            "format" => {
                if rule == "upload"
                    && let Some(text) = value.as_str()
                    && !(text.len() == 40
                        && text.starts_with("uploads/")
                        && text[8..].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
                {
                    wrong.push(format!(
                        "{at} is the name of a file the `upload` tool took (`uploads/…`), not a path or a file's name. Send the file with `upload`, or with `--{at}-from <path>` in a command."
                    ));
                }
                // JSON Schema's `date`, as ExJsonSchema checks it (Elixir's `Date.from_iso8601`).
                if rule == "date"
                    && let Some(text) = value.as_str()
                    && chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d").is_err()
                {
                    wrong.push(rare(at, "Expected to be a valid date."));
                }
            }
            "anyOf" | "oneOf" => {
                if let Some(options) = rule.as_array() {
                    let fits = options.iter().filter(|o| check(o, value).is_ok()).count();
                    if key == "anyOf" && fits == 0 {
                        wrong.push(rare(at, "Expected any of the schemata to match but none did."));
                    } else if key == "oneOf" && fits == 0 {
                        wrong.push(rare(at, "Expected exactly one of the schemata to match, but none of them did."));
                    } else if key == "oneOf" && fits > 1 {
                        let fit: Vec<String> = options
                            .iter()
                            .enumerate()
                            .filter(|(_, o)| check(o, value).is_ok())
                            .map(|(i, _)| i.to_string())
                            .collect();
                        wrong.push(rare(at, &format!("Expected exactly one of the schemata to match, but the schemata at the following indexes did: {}.", fit.join(", "))));
                    }
                }
            }
            _ => {}
        }
    }
}

/// What's wrong with the input at `at`, by a rule the checker words itself.
fn rare(at: &str, words: &str) -> String {
    if at.is_empty() { words.to_string() } else { format!("{at}: {words}") }
}

/// The tools of `listed` a sharing link's holder may call: those that say `byLink`.
pub fn by_link(tool: &Value) -> bool {
    tool["byLink"] == true
}

/// A JSON-RPC answer to `id`.
pub fn reply(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

/// A JSON-RPC error answering `id`, its `data` the status it is.
pub fn error(id: &Value, code: i64, why: &str) -> Value {
    let (status_code, reason) = match code {
        -32602 => (3, Some("INVALID_PARAMS")),
        -32601 => (12, None),
        _ => (2, None),
    };
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": why, "data": status(status_code, why, reason) } })
}

/// A JSON-RPC error saying the device that asked is nobody's (`DEVICE_NOT_SIGNED_IN`),
/// which a client asked so signs in after (`client::status::nobody`).
pub fn nobody(id: &Value, why: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": why, "data": status(16, why, Some("DEVICE_NOT_SIGNED_IN")) } })
}

/// A JSON-RPC error saying what was asked for isn't there (`NOT_FOUND`).
pub fn missing(id: &Value, why: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": why, "data": status(5, why, Some("NOT_FOUND")) } })
}

/// An object's fields, for an answer's `_meta`.
pub fn meta(result: &mut Value) -> &mut Map<String, Value> {
    if !result["_meta"].is_object() {
        result["_meta"] = json!({});
    }
    result["_meta"].as_object_mut().expect("an object")
}
