//! The inspector's protocol for this device's native windows, offered to the network as the Inspector app's tools, and whether a window holds what its person typed.

use super::*;

/// The Inspector app's tools of this device: its native windows, each by its id (`window`), as the network asks them
/// of the app's client (`client::DeviceTools`), answered on the native thread.
pub struct Inspector;

impl ::client::DeviceTools for Inspector {
    fn app(&self) -> &'static str {
        "inspector"
    }

    /// The Inspector's server asks each of its tools as the inspector protocol's op, so a call of the Inspector's is what's asked for.
    fn allows(&self, _tool: &str, _arguments: &serde_json::Value, call: &client::signed::Call) -> bool {
        client::signed::of(&["inspector"], call)
    }

    fn call<'a>(&'a self, tool: &'a str, arguments: Value) -> std::pin::Pin<Box<dyn Future<Output = anyhow::Result<Value>> + Send + 'a>> {
        Box::pin(async move {
            let native = match Native::get() {
                Ok(native) => native,
                Err(error) => return Ok(refused(&format!("no native window can open here: {error:#}"))),
            };
            let listed = listed(&native).await;
            if tool == "windows" {
                let windows = json!({"device": ::client::name(), "windows": listed});
                return Ok(json!({"content": [{"type": "text", "text": windows.to_string()}], "structuredContent": windows}));
            }
            let mut request = match arguments {
                Value::Object(inputs) => inputs,
                _ => Default::default(),
            };
            let window = request.remove("window").and_then(|window| window.as_u64());
            let window = window.or_else(|| (listed.len() == 1).then(|| listed[0]["window"].as_u64()).flatten());
            #[cfg(target_os = "macos")]
            if let Some((to, id)) = window.and_then(shimmed) {
                request.insert("window".into(), json!(id));
                let asked = json!({"inspect": {"tool": tool, "arguments": request}});
                return Ok(crate::hosts::ask_shim(&to, asked).await.unwrap_or_else(|error| refused(error.as_str().unwrap_or("its app didn't answer"))));
            }
            request.remove("device");
            request.insert("v".into(), json!(renderer::inspect::VERSION));
            request.insert("id".into(), json!(1));
            request.insert("op".into(), json!(tool));
            let request = match renderer::inspect::Request::parse(&Value::Object(request).to_string()) {
                Ok(request) => request,
                Err(refused_with) => return Ok(refused(refused_with["error"].as_str().unwrap_or("that request isn't one"))),
            };
            let (answer_to, answer) = tokio::sync::oneshot::channel::<Value>();
            native.run(move |windows| {
                let reply: renderer::Reply = Box::new(move |answered| drop(answer_to.send(answered)));
                match window {
                    Some(id) => windows.inspect(id, request, reply),
                    None => reply(renderer::inspect::answer(&request.id, Err(anyhow::anyhow!("Say which native window, by the `window` that `windows` lists: none or more than one is open here.")))),
                }
            });
            let mut answer = answer.await.unwrap_or_else(|_| json!({"error": "the window closed"}));
            Ok(match answer.get("error") {
                Some(error) => refused(error.as_str().unwrap_or_default()),
                None if tool == "snap" => json!({
                    "content": [{"type": "image", "mimeType": "image/png", "data": answer["result"]["png"]}],
                    "structuredContent": {"width": answer["result"]["width"], "height": answer["result"]["height"]},
                }),
                // Each frame's picture is an image after what it cost, as a tool's answer with pictures has them.
                None if tool == "profile" || tool == "replay" => {
                    let mut result = answer["result"].take();
                    let pictures: Vec<Value> = result["frames"]
                        .as_array_mut()
                        .into_iter()
                        .flatten()
                        .filter_map(|frame| frame.as_object_mut()?.remove("png"))
                        .map(|png| json!({"type": "image", "mimeType": "image/png", "data": png}))
                        .collect();
                    let mut content = vec![json!({"type": "text", "text": result.to_string()})];
                    content.extend(pictures);
                    json!({"content": content, "structuredContent": result})
                }
                None => {
                    let result = answer["result"].take();
                    json!({"content": [{"type": "text", "text": result.to_string()}], "structuredContent": result})
                }
            })
        })
    }
}

/// Every native window of this device: its own, and on a Mac each app shim's (`shims_windows`).
async fn listed(native: &Native) -> Vec<Value> {
    let (listed_to, listed) = tokio::sync::oneshot::channel();
    native.run(move |windows| drop(listed_to.send(windows.list())));
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut listed = listed.await.unwrap_or_default();
    #[cfg(target_os = "macos")]
    listed.extend(shims_windows().await);
    listed
}

/// This device's native windows as the runtime's Inspector asks them (`env.INSPECTOR`): each request of the inspector
/// protocol answered by its window, on the native thread, or on a Mac by the app shim it's in. An Android phone carries
/// no runtime yet.
#[cfg(not(target_os = "android"))]
impl runtime::native::inspector::Windows for Inspector {
    fn list(&self) -> std::pin::Pin<Box<dyn Future<Output = Vec<Value>> + Send>> {
        Box::pin(async {
            match Native::get() {
                Ok(native) => listed(&native).await,
                Err(_) => Vec::new(),
            }
        })
    }

    fn ask(&self, window: u64, request: Value) -> std::pin::Pin<Box<dyn Future<Output = Value> + Send>> {
        Box::pin(async move {
            let native = match Native::get() {
                Ok(native) => native,
                Err(error) => return json!({"error": format!("no native window can open here: {error:#}")}),
            };
            #[cfg(target_os = "macos")]
            if let Some((to, id)) = shimmed(window) {
                return shim_reply(&to, id, request).await;
            }
            let request = match renderer::inspect::Request::parse(&request.to_string()) {
                Ok(request) => request,
                Err(refused) => return refused,
            };
            let (answer_to, answer) = tokio::sync::oneshot::channel::<Value>();
            native.run(move |windows| windows.inspect(window, request, Box::new(move |answered| drop(answer_to.send(answered)))));
            answer.await.unwrap_or_else(|_| json!({"error": "the window closed"}))
        })
    }
}

/// The protocol's reply to `request` for window `id` of the app shim `to`, which answers as the Inspector's tool does
/// (`Inspector::call`): its pictures, after what it says, go back where the protocol has them.
#[cfg(target_os = "macos")]
async fn shim_reply(to: &UnboundedSender<Value>, id: u64, mut request: Value) -> Value {
    let tool = request["op"].as_str().unwrap_or_default().to_owned();
    let arguments = request.as_object_mut().map(std::mem::take).unwrap_or_default();
    let mut arguments: serde_json::Map<String, Value> = arguments.into_iter().filter(|(k, _)| !["v", "id", "op"].contains(&k.as_str())).collect();
    arguments.insert("window".into(), json!(id));
    let answer = match crate::hosts::ask_shim(to, json!({"inspect": {"tool": tool, "arguments": arguments}})).await {
        Ok(answer) => answer,
        Err(error) => return json!({"error": error.as_str().unwrap_or("its app didn't answer")}),
    };
    if answer["isError"] == true {
        return json!({"error": answer["content"][0]["text"]});
    }
    let mut result = answer["structuredContent"].clone();
    let mut pictures = answer["content"].as_array().into_iter().flatten().filter(|c| c["type"] == "image").map(|c| c["data"].clone());
    match tool.as_str() {
        "snap" => result["png"] = pictures.next().unwrap_or_default(),
        "profile" | "replay" => {
            for frame in result["frames"].as_array_mut().into_iter().flatten() {
                frame["png"] = pictures.next().unwrap_or_default();
            }
        }
        _ => {}
    }
    json!({"result": result})
}

/// A window of an app shim's, as the inspector names it here: its channel's number (`hosts::shims`) above its own id.
#[cfg(target_os = "macos")]
const SHIM: u32 = 32;

/// Every app shim's windows, each named as the inspector names it here (`SHIM`).
#[cfg(target_os = "macos")]
async fn shims_windows() -> Vec<Value> {
    if crate::app_shim::upstream().is_some() {
        return Vec::new();
    }
    let mut all = Vec::new();
    for (number, to) in crate::hosts::shims() {
        let asked = json!({"inspect": {"tool": "windows", "arguments": {}}});
        let Ok(answer) = crate::hosts::ask_shim(&to, asked).await else { continue };
        for mut window in answer["structuredContent"]["windows"].as_array().cloned().unwrap_or_default() {
            window["window"] = json!(number << SHIM | window["window"].as_u64().unwrap_or_default());
            all.push(window);
        }
    }
    all
}

/// The app shim whose window `window` is, and its own id for it, where it's one of an app shim's.
#[cfg(target_os = "macos")]
fn shimmed(window: u64) -> Option<(UnboundedSender<Value>, u64)> {
    let number = window >> SHIM;
    let to = crate::hosts::shims().into_iter().find(|(shim, _)| *shim == number && number != 0)?.1;
    Some((to, window & ((1 << SHIM) - 1)))
}

/// A tool's result that says why it didn't.
pub(super) fn refused(why: &str) -> Value {
    json!({"isError": true, "content": [{"type": "text", "text": why}]})
}

/// Whether a native window holds something its person typed that its app hasn't taken (`Windows::typed`).
pub async fn typed() -> bool {
    let Some(native) = Native::started() else { return false };
    let (told, answer) = tokio::sync::oneshot::channel();
    native.run(move |windows| {
        let _ = told.send(windows.typed());
    });
    answer.await.unwrap_or(false)
}
