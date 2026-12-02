//! What kind of error a request ended with, as Google's AIP-193 has one: `google.rpc.Status` in its JSON form, which a
//! server says in a JSON-RPC error's `data` (`OneCore.Status` in core/server) and a page's `call` reads
//! (`core/ui/src/status.ts`). This client says one of its own where it couldn't reach a server.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// The canonical codes this client says itself, of the 17 in `google/rpc/code.proto`.
pub mod code {
    pub const UNKNOWN: i32 = 2;
    pub const DEADLINE_EXCEEDED: i32 = 4;
    pub const PERMISSION_DENIED: i32 = 7;
    pub const FAILED_PRECONDITION: i32 = 9;
    pub const UNAVAILABLE: i32 = 14;
    pub const UNAUTHENTICATED: i32 = 16;
}

/// `google.rpc.Status`: a canonical `code`, a `message` for a person, and `details` (`ErrorInfo`, `RetryInfo`,
/// `RequestInfo`). It's an error too, as tonic's `Status` is.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Status {
    pub code: i32,
    pub message: String,
    #[serde(default)]
    pub details: Vec<Value>,
}

impl Status {
    /// `code` with `message`, and `ErrorInfo`'s `reason` in this client's domain, `client`.
    pub fn new(code: i32, reason: &str, message: impl Into<String>) -> Self {
        let details = vec![json!({"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": reason, "domain": "client", "metadata": {}})];
        Status { code, message: message.into(), details }
    }
}

/// Whether a JSON-RPC `error` is the status `code` with the `reason` (`ErrorInfo`) in its `data`.
pub fn is(error: &Value, code: i32, reason: &str) -> bool {
    let data = &error["data"];
    data["code"] == code && data["details"].as_array().is_some_and(|details| details.iter().any(|one| one["reason"] == reason))
}

/// The error a server answers a device that's nobody's (`OneCore.User`).
pub fn nobody(error: &Value) -> bool {
    is(error, code::UNAUTHENTICATED, "DEVICE_NOT_SIGNED_IN")
}

impl std::fmt::Display for Status {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Status {}
