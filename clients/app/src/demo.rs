//! Demo mode: this app answers in place of its network, with the example apps it's built with (`core/runtime/examples`,
//! built as a server builds an app: `demo/build.ts`), so someone who can't sign in to a network, such as an app store's
//! reviewer, can see an app work. Nothing leaves the device: what the client would ask its network is answered here
//! (`client::Demo`), kept in memory until demo mode is left, and the Home Screen is the `demo` example's.
//! A link to `/demo` enters it.

use std::sync::{Arc, Mutex};

use client::Demo;
use serde_json::{Value, json};

include!(concat!(env!("OUT_DIR"), "/demo.rs"));

/// The path of the link that enters demo mode.
pub(crate) const PATH: &str = "/demo";

/// The version every file of the demo is listed at.
const CODE: &str = "demo";

/// Puts the app in demo mode, the client it has open or the one it opens next.
pub(crate) fn enter() {
    let demo = Arc::new(Examples::default());
    match crate::opened_views() {
        Some(views) => {
            views.client.demonstrate(demo);
            crate::app().shell.reload();
        }
        None => client::demonstrate_from_start(demo),
    }
}

/// What the example apps keep: what's added to them, which isn't kept past the demo.
struct Examples {
    tasks: Mutex<Vec<Value>>,
    photos: Mutex<Vec<Value>>,
    ids: Mutex<u64>,
}

impl Default for Examples {
    fn default() -> Self {
        let tasks = ["Plan the week", "Book a table for Friday", "Water the plants"];
        Self {
            tasks: Mutex::new(tasks.iter().enumerate().map(|(id, title)| json!({"id": format!("t{id}"), "title": title, "done": false})).collect()),
            photos: Mutex::default(),
            ids: Mutex::default(),
        }
    }
}

/// The people of Contacts.
const CONTACTS: [[&str; 6]; 5] = [
    ["c1", "Amelia Hart", "Designer", "amelia@example.com", "+1 555 0101", "Melbourne"],
    ["c2", "Ben Okafor", "Engineer", "ben@example.com", "+1 555 0102", "Lagos"],
    ["c3", "Chloe Tran", "Product manager", "chloe@example.com", "+1 555 0103", "Sydney"],
    ["c4", "Diego Alvarez", "Photographer", "diego@example.com", "+1 555 0104", "Madrid"],
    ["c5", "Eun-ji Park", "Researcher", "eunji@example.com", "+1 555 0105", "Seoul"],
];

fn contact(row: &[&str; 6]) -> Value {
    json!({"id": row[0], "name": row[1], "role": row[2], "email": row[3], "phone": row[4], "city": row[5]})
}

/// Each tool of the example apps: its app, its name, what it says it does, and whether it only reads.
const TOOLS: [(&str, &str, &str, bool); 7] = [
    ("tasks", "list", "Lists the tasks, newest first.", true),
    ("tasks", "add", "Adds a task.", false),
    ("tasks", "set_done", "Ticks a task off, or puts it back.", false),
    ("contacts", "list", "Lists the people in the contacts.", true),
    ("contacts", "get", "One person's details.", true),
    ("photos", "list", "Lists the photos, newest first.", true),
    ("photos", "add", "Adds a photo, as a `data:` address.", false),
];

/// What a tool answers: its `result` as the text a server's tool gives.
fn text(result: &Value) -> Value {
    json!({"content": [{"type": "text", "text": result.to_string()}], "_meta": {"noStore": true}})
}

fn refused(message: String) -> Value {
    json!({"code": -32000, "message": message})
}

fn apps() -> Vec<Value> {
    let (_, listed) = EXAMPLES.iter().find(|(path, _)| *path == "apps.json").expect("the demo's apps are built in");
    serde_json::from_slice(listed).expect("the demo's build writes JSON")
}

impl Examples {
    fn next(&self, what: &str) -> String {
        let mut ids = self.ids.lock().expect("no call panics");
        *ids += 1;
        format!("{what}_{ids}")
    }

    fn call(&self, tool: &str, args: &Value) -> Result<Value, Value> {
        let text_of = |key: &str| args[key].as_str().map(str::to_owned).ok_or_else(|| refused(format!("{tool} needs {key}.")));
        let result = match tool {
            "open" => {
                let name = args["name"].as_str().unwrap_or_default();
                let title = apps().into_iter().find(|app| app["name"] == name).map(|app| app["title"].clone());
                json!({"title": title, "asks": [], "missing": []})
            }
            "tasks_list" => json!({"tasks": self.tasks.lock().expect("no call panics").clone()}),
            "tasks_add" => {
                let task = json!({"id": self.next("task"), "title": text_of("title")?, "done": false});
                self.tasks.lock().expect("no call panics").insert(0, task.clone());
                task
            }
            "tasks_set_done" => {
                let (id, done) = (text_of("id")?, args["done"] == true);
                let mut tasks = self.tasks.lock().expect("no call panics");
                let task = tasks.iter_mut().find(|task| task["id"] == id.as_str()).ok_or_else(|| refused(format!("No task {id}.")))?;
                task["done"] = json!(done);
                json!({"id": id, "done": done})
            }
            "contacts_list" => json!({"contacts": CONTACTS.iter().map(contact).collect::<Vec<_>>()}),
            "contacts_get" => {
                let id = text_of("id")?;
                CONTACTS.iter().find(|row| row[0] == id).map(contact).ok_or_else(|| refused(format!("No contact {id}.")))?
            }
            "photos_list" => json!({"photos": self.photos.lock().expect("no call panics").clone()}),
            "photos_add" => {
                let photo = json!({"id": self.next("photo"), "name": text_of("name")?, "src": text_of("src")?});
                self.photos.lock().expect("no call panics").insert(0, photo.clone());
                photo
            }
            other => return Err(refused(format!("The demo has no {other}."))),
        };
        Ok(text(&result))
    }
}

/// What a file is, as a server lists it: a page is an MCP App's.
fn kind(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or_default() {
        "html" => "text/html;profile=mcp-app",
        "js" => "text/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

impl Demo for Examples {
    fn answer(&self, method: &str, params: &Value) -> Result<Value, Value> {
        match method {
            "ping" => Ok(json!({})),
            "tools/list" => {
                let mut tools: Vec<Value> = TOOLS
                    .iter()
                    .map(|(app, name, description, reads)| {
                        json!({"name": format!("{app}_{name}"), "description": description, "inputSchema": {"type": "object"}, "annotations": {"readOnlyHint": reads}, "_meta": {"app": app}})
                    })
                    .collect();
                tools.push(json!({"name": "open", "description": "Opens an app.", "inputSchema": {"type": "object"}}));
                Ok(json!({"tools": tools}))
            }
            "resources/list" => {
                // The UI library every page imports, then each app's page and what it loads.
                let library = crate::hosts::UI.iter().filter_map(|(path, _)| path.strip_prefix("/ui/")).map(|path| json!({"uri": format!("ui://ui/{CODE}/{path}"), "name": path, "mimeType": kind(path)}));
                let apps = apps();
                let pages = EXAMPLES.iter().filter(|(path, _)| *path != "apps.json").map(|(path, _)| {
                    let (app, file) = path.split_once('/').expect("an app's file");
                    let uri = format!("ui://{app}/{CODE}/{file}");
                    if file != "client/index.html" {
                        return json!({"uri": uri, "name": file, "mimeType": kind(file).replace(";profile=mcp-app", "")});
                    }
                    let described = apps.iter().find(|described| described["name"] == app).expect("every app is described");
                    let mut meta = json!({"trusted": true, "runtimeVersion": renderer::RUNTIME_VERSION});
                    meta["category"] = described["category"].clone();
                    json!({"uri": uri, "name": described["title"], "mimeType": kind(file), "icons": [{"src": described["icon"]}], "_meta": meta})
                });
                Ok(json!({"resources": library.chain(pages).collect::<Vec<_>>()}))
            }
            "tools/call" => self.call(params["name"].as_str().unwrap_or_default(), &params["arguments"]),
            other => Err(refused(format!("The demo has no {other}."))),
        }
    }

    fn file(&self, uri: &str) -> Option<(String, Vec<u8>)> {
        let (app, rest) = uri.strip_prefix("ui://")?.split_once('/')?;
        let path = rest.strip_prefix(CODE)?.strip_prefix('/')?;
        let body = match app {
            "ui" => crate::hosts::UI.iter().find(|(file, _)| file.strip_prefix("/ui/") == Some(path))?.1,
            _ => EXAMPLES.iter().find(|(file, _)| file.strip_prefix(app).and_then(|file| file.strip_prefix('/')) == Some(path))?.1,
        };
        Some((kind(path).to_owned(), body.to_vec()))
    }
}
