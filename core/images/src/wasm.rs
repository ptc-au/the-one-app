//! What a Worker calls: `run(args, blobs)` with the call's args as JSON and its blobs as an array of `Uint8Array`,
//! the number a blob has in the args being its index. Answers `{ head, bytes }`, `head` being JSON.
use bytes::Bytes;
use js_sys::{Array, Object, Reflect, Uint8Array};
use std::collections::HashMap;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn run(args: &str, blobs: &Array) -> Result<Object, JsError> {
    let args: serde_json::Value = serde_json::from_str(args).map_err(|e| JsError::new(&e.to_string()))?;
    let mut map = HashMap::new();
    for id in crate::referenced_blobs(&args) {
        let blob = blobs.get(id as u32);
        if !blob.is_undefined() {
            map.insert(id, Bytes::from(Uint8Array::new(&blob).to_vec()));
        }
    }
    let (head, bytes) = crate::run(&args, &map).map_err(|e| JsError::new(&e))?;
    let out = Object::new();
    Reflect::set(&out, &"head".into(), &head.to_string().into()).map_err(|_| JsError::new("head"))?;
    if let Some(bytes) = bytes {
        Reflect::set(&out, &"bytes".into(), &Uint8Array::from(bytes.as_ref()).into()).map_err(|_| JsError::new("bytes"))?;
    }
    Ok(out)
}
