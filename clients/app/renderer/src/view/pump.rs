//! What its app's JS posts and what it's told: events, messages and the answers to what it asked, applied each turn (`pump`), and when it next has something to do.

use super::*;


/// The device's system as User-Agent Client Hints' `platform` names it, or none in a browser, which says its own.
const OS: Option<&str> = if cfg!(target_os = "ios") {
    Some("iOS")
} else if cfg!(target_os = "android") {
    Some("Android")
} else if cfg!(target_os = "macos") {
    Some("macOS")
} else if cfg!(target_os = "windows") {
    Some("Windows")
} else if cfg!(target_os = "linux") {
    Some("Linux")
} else {
    None
};

/// `google.rpc.Status` of a code scanner that didn't read: `code` is a canonical code (7 where the camera is refused, 5
/// where there is none), as `core/ui/src/status.ts` has it.
fn scan_status(code: i64, reason: &str, message: &str) -> Value {
    json!({"code": code, "message": message, "details": [{"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": reason, "domain": "client", "metadata": {}}]})
}

impl Screen {
    /// Tells the app what the person did to node `id`, and takes what it changed.
    pub fn event(&mut self, id: Id, name: &str, value: Option<String>) {
        self.tell(id, name, json!({"value": value}));
    }

    /// Tells the app event `name` on node `id`, with what it says of it (`told`), when it happened on the clock the
    /// app's own is, as every DOM event has its `timeStamp`, and takes what it changed.
    pub(crate) fn tell(&mut self, id: Id, name: &str, told: Value) {
        let mut event = json!({"id": id, "name": name, "timeStamp": self.js.clock().now()});
        if let (Some(event), Value::Object(told)) = (event.as_object_mut(), told) {
            event.extend(told);
        }
        self.js.send("event", event);
    }

    /// Tells the app a message from its client: an answer to what it asked (`Asked`), or a notification.
    pub fn message(&mut self, message: &Value) {
        let mut message = message.clone();
        let asked = if message.get("method").is_none() { self.unanswered.remove(&message["id"].to_string()) } else { None };
        if asked.as_ref().is_some_and(|asked| asked.method == "ui/initialize") && message["result"].is_object() {
            self.place(&mut message);
        }
        // How its host shows it, as it said at first, or changed, or as it answered what the page asked of it: inline, in
        // something larger, or fullscreen (`displayMode`).
        let mode = [&message["result"]["hostContext"]["displayMode"], &message["params"]["displayMode"], &message["result"]["mode"]];
        if let Some(mode) = mode.into_iter().find_map(Value::as_str).filter(|_| message["method"].is_null() || message["method"] == "ui/notifications/host-context-changed") {
            // Told again when it comes back inline, as the host's own size for it may have changed meanwhile.
            self.told_height = self.told_height.filter(|_| self.inline == (mode == "inline"));
            self.inline = mode == "inline";
        }
        // Whether its person is away from the device, as its host says, or back: told before it's frozen, and after it's
        // resumed (`lifecycle`).
        let idle = [&message["params"]["idle"], &message["result"]["hostContext"]["idle"]].into_iter().find_map(Value::as_bool);
        if idle == Some(false) {
            self.idle = false;
            self.lifecycle();
        }
        self.js.send("message", message);
        if idle == Some(true) {
            self.idle = true;
            self.lifecycle();
        }
        if asked.is_some() {
            self.heard = self.js.sent();
        }
    }

    /// Adds to the client's answer to `ui/initialize` what only the window knows of where the page is, whether it
    /// answered at once (`Asked`) or later, as a browser's frame's client does.
    fn place(&mut self, answer: &mut Value) {
        answer["result"]["hostContext"]["containerDimensions"] = json!({"width": self.room.width, "height": self.room.height});
        answer["result"]["hostContext"]["reducedMotion"] = json!(self.reduced_motion);
        answer["result"]["hostContext"]["pressure"] = json!(self.pressure.name());
        answer["result"]["hostContext"]["safeAreaInsets"] = self.safe_area();
        answer["result"]["hostContext"]["visible"] = json!(self.visible);
        answer["result"]["hostContext"]["deviceCapabilities"]["scan"] = json!(self.device.scans());
        answer["result"]["hostContext"]["deviceCapabilities"]["detectText"] = json!(self.device.detects_text());
        // The device's system, named as the web's User-Agent Client Hints name it (`navigator.userAgentData.platform`),
        // so a page's menus and swipes are the device's own (`os()`), unless its client said one (a test's phone). A
        // browser's page reads its browser's.
        if let (Some(os), true) = (OS, answer["result"]["hostContext"]["os"].is_null()) {
            answer["result"]["hostContext"]["os"] = json!(os);
        }
        // A camera its client says it has (a browser's, which its page asks the browser for) stays said.
        if self.device.reads_codes() {
            answer["result"]["hostContext"]["deviceCapabilities"]["code"] = json!(true);
        }
        self.told = Some((self.room, self.reduced_motion, self.page_insets(), self.pressure));
    }

    /// Logs what the app's JS threw, as a browser's console does, and carries on.
    fn threw(&mut self, error: String) {
        eprintln!("native app error: {error}");
        self.failed = Some(error);
    }

    /// How long until the screen has something to do by itself: an inspector's `settle` coming to its deadline, a
    /// frame of what moves, or the caret's blink. The window calls `fire` then. The app's timers are its JS thread's.
    pub fn due(&self) -> Option<Duration> {
        let now = Instant::now();
        let settle = self.settling.iter().map(|(until, ..)| *until).chain(self.tapping.iter().map(inspected::Tapping::deadline)).map(|until| until.saturating_duration_since(now)).min();
        let frames = self.frames.values().filter_map(|child| child.screen.due());
        // For a test, a picture decoded is there at its time on its clock (`Pictures::due`).
        let pictures = self.pictures.due().map(|ms| Duration::from_secs_f64(ms / 1000.0));
        let hover = self.hover_after.map(|at| Duration::from_secs_f64((at - self.js.clock().now()).max(0.0) / 1000.0));
        // Frozen as it's been hidden long enough (`crate::lifecycle`), on its clock, which no time passes on while paused.
        let freeze = self.lifecycle.due().filter(|_| !self.js.clock().paused()).map(|at| Duration::from_secs_f64((at as f64 - self.js.clock().now()).max(0.0) / 1000.0));
        settle.into_iter().chain(self.blinks()).chain(self.finger_hold()).chain(frames).chain(pictures).chain(hover).chain(freeze).min()
    }

    /// Whether its page, or a frame's in it, asked for the display's next frame (`requestAnimationFrame`).
    pub fn framing(&self) -> bool {
        self.js.framing() || self.late.as_ref().is_some_and(Late::holding) || self.frames.values().any(|child| child.screen.framing())
    }

    /// The display showed a frame `at`: what asked for one runs, told when, on its clock.
    pub fn frame(&mut self, at: Instant) {
        for child in self.frames.values_mut() {
            child.screen.frame(at);
        }
        if self.js.framing() {
            let time = crate::platform::time_at(self.js.clock(), at);
            self.js.frame(time);
        }
    }

    /// Applies what the app's JS has posted, and tells the `settle`s whose time has come.
    pub fn fire(&mut self) {
        for child in self.frames.values_mut() {
            child.screen.fire();
        }
        self.pump();
        // Hidden long enough, it's frozen now.
        self.lifecycle();
        self.tell_settled();
        if self.hover_after.is_some_and(|at| at <= self.js.clock().now()) {
            self.hover_after = None;
            if let Some(at) = self.pointer.filter(|_| !self.touch) {
                self.hover(at);
            }
        }
        self.finger_held();
    }

    /// Applies what the app's JS has posted since it was last asked, all at once, as it's one turn's or more, and
    /// answers what it asked that the host answers at once. → whether anything came.
    pub fn pump(&mut self) -> bool {
        let arrived = std::mem::take(&mut *self.arrived.lock().unwrap_or_else(std::sync::PoisonError::into_inner));
        let fetched = !arrived.is_empty();
        for (src, data) in arrived {
            self.fetched(&src, data);
        }
        let (posted, heard) = self.js.take();
        // Where its page's batches are held back (`late`), each is applied once its turns have gone by, in order, as a
        // page slower than its window gets there.
        let posted = match self.late.as_mut() {
            None => {
                self.editing.heard = heard;
                posted
            }
            Some(late) => {
                // What ran and changed nothing is heard with the batch before it, or at once with none held.
                match late.held.back_mut() {
                    _ if !posted.is_empty() => late.held.push_back(((late.hold)(), posted, heard)),
                    Some((.., held)) => *held = heard,
                    None => self.editing.heard = heard,
                }
                let mut ready = Vec::new();
                while let Some((turns, ..)) = late.held.front_mut() {
                    if *turns > 0 {
                        *turns -= 1;
                        break;
                    }
                    let (_, batch, heard) = late.held.pop_front().expect("there's one");
                    ready.extend(batch);
                    self.editing.heard = heard;
                }
                ready
            }
        };
        let mut came = fetched || !posted.is_empty() || self.started.is_none() || self.pictures.take();
        #[cfg(not(target_arch = "wasm32"))]
        {
            came |= self.video_pump();
            came |= self.voice_pump();
        }
        let chosen = std::mem::take(&mut *self.chosen_files.lock().unwrap_or_else(std::sync::PoisonError::into_inner));
        for (id, files) in chosen {
            self.js.send("message", json!({"jsonrpc": "2.0", "id": id, "result": {"files": files_told(&files)}}));
            came = true;
        }
        let read = std::mem::take(&mut *self.read_codes.lock().unwrap_or_else(std::sync::PoisonError::into_inner));
        for (id, code) in read {
            let answer = match code {
                Ok(text) => json!({"jsonrpc": "2.0", "id": id, "result": text.map_or_else(|| json!({}), |text| json!({"text": text}))}),
                Err(code) => {
                    let (reason, message) = match code {
                        7 => ("CAMERA_REFUSED", "The camera is off for this app"),
                        5 => ("NO_CAMERA", "This device has no camera"),
                        _ => ("SCANNER_DIDNT_OPEN", "The scanner didn't open"),
                    };
                    json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": message, "data": scan_status(code, reason, message)}})
                }
            };
            self.js.send("message", answer);
            came = true;
        }
        let answered = std::mem::take(&mut *self.answers.lock().unwrap_or_else(std::sync::PoisonError::into_inner));
        for (id, answer) in answered {
            self.js.send(
                "message",
                match answer {
                    Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
                    Err(message) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": message}}),
                },
            );
            came = true;
        }
        if let Some([alpha, beta, gamma]) = self.tilt.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take() {
            self.js.send("message", json!({"jsonrpc": "2.0", "method": "notifications/one/device_orientation", "params": {"alpha": alpha, "beta": beta, "gamma": gamma, "absolute": false}}));
            came = true;
        }
        let mut cant = None;
        for child in self.frames.values_mut() {
            came |= child.screen.pump();
            // A frame's page that can't be drawn here takes the page it's in to where it can, as one of its own would.
            if let Some(why) = child.screen.mismatched.clone().or_else(|| child.screen.didnt_start().map(str::to_owned)) {
                cant = Some(format!("its frame's page, {}, can't be drawn natively: {why}", child.src));
            }
        }
        if let Some(why) = cant {
            self.mismatched.get_or_insert(why);
        }
        if self.started.is_none() {
            self.started = self.js.started();
        }
        let appearance = self.theme.unwrap_or(self.appearance);
        // What's sent it here is what answers what it asked.
        let answering = self.js.sent();
        for posted in posted {
            match posted {
                Posted::Threw(error) => self.threw(error),
                // What comes after what this host can't draw, or refused, isn't drawn: the window says why in its place,
                // rather than draw a page that's no longer what it says.
                Posted::Mutation(_) if self.mismatched.is_some() => {}
                Posted::Mutation(mutation) => match {
                    #[cfg(not(target_arch = "wasm32"))]
                    self.video_mutation(&mutation);
                    #[cfg(not(target_arch = "wasm32"))]
                    self.voice_mutation(&mutation);
                    self.tree.apply([mutation])
                } {
                    Err(error) => self.mismatched = Some(format!("{error:#}")),
                    Ok(()) => {
                        self.cost.mutations += 1;
                        self.changed();
                    }
                },
                Posted::Message(message) => {
                    let Ok(message) = serde_json::from_str::<Value>(&message) else { continue };
                    // How tall its content is, as an MCP App tells its host, which a frame's page is drawn as.
                    if message["method"] == "ui/notifications/size-changed" {
                        self.content_height = message["params"]["height"].as_f64().map(|height| height as f32);
                    }
                    if message["method"] == "notifications/one/over" {
                        self.over = message["params"]["over"] == true;
                        self.layer = message["params"]["layer"] == true;
                    }
                    let Some(asked) = self.asked.as_mut() else { continue };
                    let (id, method, tool) = (message.get("id").map(Value::to_string), message["method"].as_str().map(str::to_owned), message["params"]["name"].as_str().map(str::to_owned));
                    // What it shares goes to the device's share sheet; what it copies, or shares where there's none
                    // (`done`: "copied"), on the clipboard.
                    if let (Some(id), Some(asked @ ("one/copy" | "one/share")), Some(text)) = (message.get("id"), method.as_deref(), message["params"]["text"].as_str()) {
                        let result = if asked == "one/share" && self.device.share(text) {
                            json!({"done": "shared"})
                        } else {
                            self.clipboard.write(false, text);
                            if asked == "one/share" { json!({"done": "copied"}) } else { json!({}) }
                        };
                        self.js.send("message", json!({"jsonrpc": "2.0", "id": id, "result": result}));
                        continue;
                    }
                    // The device's own picker of files, or its document scanner, whose choice comes back as the page's next
                    // turn (`pump`). A browser, with none, leaves it to its client, which has its own.
                    if let (Some(id), Some(asked @ ("one/files" | "one/scan"))) = (message.get("id"), method.as_deref()) {
                        let accept: Vec<String> = message["params"]["accept"].as_array().into_iter().flatten().filter_map(|kind| kind.as_str().map(str::to_owned)).collect();
                        let (chosen, wake, key) = (self.chosen_files.clone(), self.wake.clone(), id.clone());
                        let done = Box::new(move |files: Vec<std::path::PathBuf>| {
                            chosen.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push((key, files));
                            if let Some(wake) = wake {
                                wake();
                            }
                        });
                        let has = if asked == "one/scan" { self.device.scan_documents(done) } else { self.device.open_files(&accept, message["params"]["multiple"] == true, done) };
                        if has {
                            continue;
                        }
                        // Any other device says it has none, which a page shows, as `scanDocuments` takes the picker instead.
                        #[cfg(not(target_arch = "wasm32"))]
                        {
                            let what = if asked == "one/scan" { "document scanner" } else { "file picker" };
                            self.js.send("message", json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": format!("This device has no {what}")}}));
                            continue;
                        }
                    }
                    // The device's own code scanner, whose answer comes back as the page's next turn (`pump`) like a picker's. A
                    // device with none (a browser, whose client has the camera) leaves it to its client.
                    if let (Some(id), Some("one/scan-code"), true) = (message.get("id"), method.as_deref(), self.device.reads_codes()) {
                        let (read, wake, key) = (self.read_codes.clone(), self.wake.clone(), id.clone());
                        let done = Box::new(move |code: Result<Option<String>, i64>| {
                            if let Ok(Some(text)) = &code {
                                crate::codes::read(text);
                            }
                            read.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push((key, code));
                            if let Some(wake) = wake {
                                wake();
                            }
                        });
                        if !self.device.scan_code(done) {
                            self.js.send("message", json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": "This device has no camera", "data": scan_status(5, "NO_CAMERA", "This device has no camera")}}));
                        }
                        continue;
                    }
                    // The device's own reader of the text in a picture, whose answer comes back as the page's next turn (`pump`)
                    // like a picker's. A device with none leaves it to its client, which answers it has none.
                    if let (Some(id), Some("one/detect-text"), true) = (message.get("id"), method.as_deref(), self.device.detects_text()) {
                        let image = message["params"]["body"].as_str().and_then(|body| data_encoding::BASE64.decode(body.as_bytes()).ok());
                        let (found, wake, key) = (self.answers.clone(), self.wake.clone(), id.clone());
                        let done = Box::new(move |texts: Result<Value, String>| {
                            found.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push((key, texts.map(|texts| json!({"texts": texts}))));
                            if let Some(wake) = wake {
                                wake();
                            }
                        });
                        if !image.is_some_and(|image| self.device.detect_text(image, done)) {
                            self.js.send("message", json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": "The device couldn't read the text in this picture"}}));
                        }
                        continue;
                    }
                    // The device's own passkey sheet, whose answer comes back as the page's next turn (`pump`) like a picker's:
                    // `{credential}`, WebAuthn's JSON of the passkey used or made, or `{}` where its person cancelled.
                    if let (Some(id), Some("one/passkey")) = (message.get("id"), method.as_deref()) {
                        let (answers, wake, key) = (self.answers.clone(), self.wake.clone(), id.clone());
                        let done = Box::new(move |credential: Result<Option<Value>, String>| {
                            let answer = credential.map(|credential| credential.map_or_else(|| json!({}), |credential| json!({"credential": credential})));
                            answers.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push((key, answer));
                            if let Some(wake) = wake {
                                wake();
                            }
                        });
                        let request = message["params"]["request"].to_string();
                        if !self.device.passkey(message["params"]["create"] == true, &request, done) {
                            self.js.send("message", json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": "This device has no passkeys of its own"}}));
                        }
                        continue;
                    }
                    // How the device is held, from its motion sensor where it has one, told as it changes until the page stops it;
                    // a device without says so, and the page is told once it has no angle, as a browser's is on a computer.
                    if let (Some(id), Some("one/device-orientation")) = (message.get("id"), method.as_deref()) {
                        let tilted = message["params"]["on"].as_bool().unwrap_or(false).then(|| {
                            let (latest, wake) = (self.tilt.clone(), self.wake.clone());
                            Box::new(move |angles: [f64; 3]| {
                                *latest.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(angles);
                                if let Some(wake) = &wake {
                                    wake();
                                }
                            }) as Box<dyn Fn([f64; 3]) + Send + Sync>
                        });
                        let answer = if self.device.orientation(tilted) {
                            json!({"jsonrpc": "2.0", "id": id, "result": {}})
                        } else {
                            json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": "This device has no motion sensor"}})
                        };
                        self.js.send("message", answer);
                        continue;
                    }
                    // `resizeImage`, which a native page has no canvas for: on a thread of its own, answered as the page's next turn
                    // (`pump`) like a picker's, the same on every system.
                    #[cfg(not(target_arch = "wasm32"))]
                    if let (Some(id), Some("one/resize-image")) = (message.get("id"), method.as_deref()) {
                        let params = &message["params"];
                        let file = params["body"].as_str().and_then(|body| data_encoding::BASE64.decode(body.as_bytes()).ok());
                        let (max, quality) = (params["maxWidthOrHeight"].as_u64().unwrap_or(0).clamp(1, 65535) as u32, (params["quality"].as_f64().unwrap_or(0.85) * 100.0).round().clamp(1.0, 100.0) as u8);
                        let (answers, wake, key) = (self.answers.clone(), self.wake.clone(), id.clone());
                        std::thread::spawn(move || {
                            let resized = file.ok_or_else(|| "The picture isn't base64".to_string()).and_then(|file| crate::resize::resize_image(&file, max, quality));
                            let answer = resized.map(|jpeg| jpeg.map_or_else(|| json!({}), |jpeg| json!({"body": data_encoding::BASE64.encode(&jpeg)})));
                            answers.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push((key, answer));
                            if let Some(wake) = wake {
                                wake();
                            }
                        });
                        continue;
                    }
                    // A haptic plays where the device has them, and a device without them says so, as a client does.
                    if let (Some(id), Some("one/haptic")) = (message.get("id"), method.as_deref()) {
                        let kind = message["params"]["kind"].as_str().unwrap_or_default();
                        let answer = if self.device.haptic(kind) {
                            json!({"jsonrpc": "2.0", "id": id, "result": {}})
                        } else {
                            json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": "This device plays no haptics"}})
                        };
                        self.js.send("message", answer);
                        continue;
                    }
                    match asked(message, appearance) {
                        // What only the window knows of where the page is, which it adds to its client's answer.
                        Some(mut answer) if method.as_deref() == Some("ui/initialize") && answer["result"].is_object() => {
                            self.place(&mut answer);
                            self.js.send("message", answer);
                        }
                        Some(answer) => self.js.send("message", answer),
                        None => {
                            if let (Some(id), Some(method)) = (id, method) {
                                self.unanswered.insert(id, inspect::Asked { method, tool, since: Instant::now() });
                            }
                        }
                    }
                }
            }
        }
        if self.js.sent() > answering {
            self.heard = self.js.sent();
        }
        // What was let go springs to where its page now puts it, once its page has run what told it so.
        if let Some((id, call)) = self.letting_go
            && self.editing.heard >= call
        {
            self.letting_go = None;
            self.transitions.answered(id);
            self.changed();
        }
        if came {
            // What says `autofocus` takes the keyboard as it says so, as an active menu item does.
            let wants: Vec<Id> = self.tree.autofocused().collect();
            self.focus.autofocused.retain(|id| wants.contains(id));
            if let Some(id) = wants.into_iter().filter(|id| !self.focus.autofocused.contains(id)).max() {
                self.focus.autofocused.insert(id);
                self.focus(Some(id));
                self.focus.reveal = Some(id);
            }
            self.sync_fields();
            self.sync_frames();
            #[cfg(not(target_arch = "wasm32"))]
            self.sync_videos();
            #[cfg(not(target_arch = "wasm32"))]
            self.sync_voices();
            // A call that ended, or a live video, lets it sleep again, or one that began keeps it awake.
            self.lifecycle();
        }
        // The inspector's answers wait for what they did to have run.
        if !self.replies.is_empty() && !self.busy() {
            for (answer, reply) in std::mem::take(&mut self.replies) {
                reply(answer);
            }
        }
        self.tell_settled();
        came
    }

    /// The picture at `src`, as its page names it, fetched by its window: as a `data:` address, or none where it wasn't
    /// found.
    pub fn fetched(&mut self, src: &str, data: Option<String>) {
        self.fetching.remove(src);
        self.fetched.insert(src.to_owned(), data);
    }
}

/// Files the device gave a page, as it's told them: each one's name, and its bytes as base64, the only way a file
/// crosses its JSON channel. One that can't be read is left out, saying why.

pub(crate) fn files_told(files: &[std::path::PathBuf]) -> Vec<Value> {
    let told = |file: &std::path::PathBuf| -> anyhow::Result<Value> {
        let name = file.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        Ok(json!({"name": name, "body": data_encoding::BASE64.encode(&std::fs::read(file)?)}))
    };
    files.iter().filter_map(|file| told(file).map_err(|error| log::warn!("{} isn't given to its page: {error:#}", file.display())).ok()).collect()
}
