//! A browser's screen over its DevTools Protocol (Chrome behind Sandbox's wall, whose DevTools port this server reaches):
//! the screencast of a tab's page (`target`, the first page where it says none), JPEG frames as the page changes, encoded as `h264` says; what the viewer does is sent
//! back as `Input.dispatch*`. Nothing of a display is needed, so it's the same on every kind of machine.
//!
//! The viewer's positions are in the pictures sent, which are the page's CSS pixels or a whole number of times fewer.
use crate::h264::{Picture, encoded};
use crate::{Event, Source, input::Input};
use anyhow::{Context, anyhow, bail};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{BufRead, Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, TryRecvError, sync_channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::{Message, WebSocket};
use zune_jpeg::JpegDecoder;
use zune_jpeg::zune_core::bytestream::ZCursor;
use zune_jpeg::zune_core::colorspace::ColorSpace;
use zune_jpeg::zune_core::options::DecoderOptions;

#[derive(Deserialize)]
pub struct Config {
    /// Chrome's DevTools port on this machine's loopback.
    port: u16,
    /// The tab whose page is shown, by its target id, as DevTools' list of pages has it.
    target: Option<String>,
}

pub struct Cdp {
    inputs: Sender<Input>,
    keyframe: Arc<AtomicBool>,
}

impl Cdp {
    pub fn start(config: Config, events: Sender<Event>) -> anyhow::Result<Self> {
        let socket = page(config.port, config.target.as_deref())?;
        let (taken, pictures) = sync_channel(1);
        let (inputs, received) = std::sync::mpsc::channel();
        let keyframe = Arc::new(AtomicBool::new(true));
        let size = Arc::new(Mutex::new((0, 0)));

        let (done, sent) = (events.clone(), size.clone());
        std::thread::spawn(move || {
            let why = match speak(socket, taken, received, &sent) {
                Ok(why) => why,
                Err(why) => format!("the browser's DevTools ended: {why:#}"),
            };
            let _ = done.send(Event::Ended(why));
        });
        let wanted = keyframe.clone();
        std::thread::spawn(move || {
            let why = encoded(pictures, wanted, &size, &events).map_or_else(|why| format!("the browser's pictures ended: {why:#}"), |why| why);
            let _ = events.send(Event::Ended(why));
        });
        Ok(Self { inputs, keyframe })
    }
}

impl Source for Cdp {
    fn input(&mut self, input: Input) {
        let _ = self.inputs.send(input);
    }

    fn keyframe(&mut self) {
        self.keyframe.store(true, Ordering::Relaxed);
    }
}

/// A WebSocket to the tab's page, or the browser's first, which DevTools lists over HTTP.
fn page(port: u16, target: Option<&str>) -> anyhow::Result<WebSocket<TcpStream>> {
    let mut http = std::io::BufReader::new(TcpStream::connect(("127.0.0.1", port)).context("couldn't reach the browser's DevTools")?);
    write!(http.get_mut(), "GET /json/list HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n")?;
    let mut length = 0;
    loop {
        let mut line = String::new();
        http.read_line(&mut line)?;
        if line.trim().is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse()?;
        }
    }
    let mut body = vec![0; length];
    http.read_exact(&mut body)?;
    let pages: Vec<Value> = serde_json::from_slice(&body).context("DevTools' list of pages")?;
    let url = pages
        .iter()
        .find(|p| p["type"] == "page" && target.is_none_or(|id| p["id"] == id))
        .and_then(|p| p["webSocketDebuggerUrl"].as_str())
        .context(if target.is_some() { "that tab is closed" } else { "the browser has no page open" })?;
    // The address it gives is the one Chrome listens on, which here is behind the wall: it's reached on `port`.
    let path = url.splitn(4, '/').nth(3).context("DevTools' address for the page")?;
    let socket = TcpStream::connect(("127.0.0.1", port))?;
    socket.set_nodelay(true)?;
    let (socket, _) = tungstenite::client(format!("ws://127.0.0.1:{port}/{path}"), socket).map_err(|why| anyhow!("the page's DevTools wouldn't open: {why}"))?;
    // Reads wait this long for a message, so what the viewer does is sent between them.
    socket.get_ref().set_read_timeout(Some(Duration::from_millis(15)))?;
    Ok(socket)
}

/// Runs the page's screencast and what the viewer does on it until either ends: gives why.
fn speak(mut socket: WebSocket<TcpStream>, pictures: std::sync::mpsc::SyncSender<Picture>, received: Receiver<Input>, size: &Mutex<(usize, usize)>) -> anyhow::Result<String> {
    let mut id = 0;
    let mut call = |socket: &mut WebSocket<TcpStream>, method: &str, params: Value| -> anyhow::Result<()> {
        id += 1;
        socket.send(Message::text(json!({"id": id, "method": method, "params": params}).to_string())).map_err(|why| anyhow!("{why}"))
    };
    call(&mut socket, "Page.startScreencast", json!({"format": "jpeg", "quality": 80}))?;
    let mut viewer = Viewer::default();
    loop {
        match socket.read() {
            Ok(Message::Text(text)) => {
                let message: Value = serde_json::from_str(&text)?;
                if message["method"] == "Page.screencastFrame" {
                    call(&mut socket, "Page.screencastFrameAck", json!({"sessionId": message["params"]["sessionId"]}))?;
                    let params = &message["params"];
                    viewer.page = params["metadata"]["deviceWidth"].as_f64().unwrap_or(0.0);
                    let jpeg = STANDARD.decode(params["data"].as_str().unwrap_or("")).context("a frame that isn't base64")?;
                    // One the encoder hasn't taken yet is left: the next is newer.
                    let _ = pictures.try_send(decoded(&jpeg)?);
                }
            }
            Ok(Message::Close(_)) => return Ok("the browser's page closed".into()),
            Ok(_) => {}
            Err(tungstenite::Error::Io(why)) if matches!(why.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
            Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => return Ok("the browser's page closed".into()),
            Err(why) => bail!("{why}"),
        }
        loop {
            match received.try_recv() {
                Ok(input) => {
                    let sent = size.lock().unwrap().0 as f64;
                    let scale = if sent > 0.0 && viewer.page > 0.0 { viewer.page / sent } else { 1.0 };
                    for (method, params) in viewer.dispatch(input, scale) {
                        call(&mut socket, method, params)?;
                    }
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => return Ok("the stream ended".into()),
            }
        }
    }
}

/// A JPEG as the BGRA picture `h264` takes.
fn decoded(jpeg: &[u8]) -> anyhow::Result<Picture> {
    let mut decoder = JpegDecoder::new_with_options(ZCursor::new(jpeg), DecoderOptions::default().jpeg_set_out_colorspace(ColorSpace::BGRA));
    let bgra = decoder.decode().map_err(|why| anyhow!("a frame of the screencast wouldn't decode: {why:?}"))?;
    let (width, height) = decoder.dimensions().context("a frame with no size")?;
    Ok(Picture { bgra, width, height, stride: width * 4 })
}

/// What the viewer has done so far, which each next thing is told by.
#[derive(Default)]
struct Viewer {
    /// The page's width in CSS pixels, as the last frame said.
    page: f64,
    at: (f64, f64),
    /// The button held, as DevTools names it.
    held: Option<&'static str>,
    /// The last click: where, when, and how many in a row.
    clicked: Option<((f64, f64), Instant, u32)>,
}

impl Viewer {
    /// The DevTools calls for what the viewer did, its positions `scale` times as many CSS pixels.
    fn dispatch(&mut self, input: Input, scale: f64) -> Vec<(&'static str, Value)> {
        let mouse = |kind: &str, at: (f64, f64), extra: Value| {
            let mut params = json!({"type": kind, "x": at.0, "y": at.1});
            params.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            ("Input.dispatchMouseEvent", params)
        };
        match input {
            Input::Move { x, y } => {
                self.at = (x * scale, y * scale);
                let extra = match self.held {
                    Some(button) => json!({"button": button, "buttons": buttons(button)}),
                    None => json!({}),
                };
                vec![mouse("mouseMoved", self.at, extra)]
            }
            Input::Button { b: b @ 1..=3, down, mods } => {
                let button = ["left", "middle", "right"][b as usize - 1];
                if down {
                    let again = self.clicked.is_some_and(|(at, when, _)| when.elapsed() < Duration::from_millis(500) && (at.0 - self.at.0).abs() + (at.1 - self.at.1).abs() < 8.0);
                    let count = if again { self.clicked.unwrap().2 + 1 } else { 1 };
                    self.clicked = Some((self.at, Instant::now(), count));
                    self.held = Some(button);
                }
                let count = self.clicked.map_or(1, |c| c.2);
                let call = mouse(if down { "mousePressed" } else { "mouseReleased" }, self.at, json!({"button": button, "clickCount": count, "modifiers": modifiers(&mods)}));
                if !down {
                    self.held = None;
                }
                vec![call]
            }
            Input::Button { b: b @ 4..=7, down: true, .. } => {
                // A step of the wheel, as a notch is.
                let (x, y) = [(0.0, -100.0), (0.0, 100.0), (-100.0, 0.0), (100.0, 0.0)][b as usize - 4];
                vec![mouse("mouseWheel", self.at, json!({"deltaX": x, "deltaY": y}))]
            }
            Input::Button { .. } => vec![],
            Input::Key { key, mods } => key_events(&key, &mods),
            Input::Text { text } => text
                .split_inclusive('\n')
                .flat_map(|line| {
                    let (words, enter) = line.strip_suffix('\n').map_or((line, false), |words| (words, true));
                    let typed = (!words.is_empty()).then(|| ("Input.insertText", json!({"text": words})));
                    typed.into_iter().chain(enter.then(|| key_events("Return", &[])).into_iter().flatten()).collect::<Vec<_>>()
                })
                .collect(),
        }
    }
}

fn buttons(button: &str) -> u32 {
    match button {
        "left" => 1,
        "right" => 2,
        _ => 4,
    }
}

/// DevTools' bit set of the modifiers X names: Alt 1, Control 2, Meta 4, Shift 8.
fn modifiers(mods: &[String]) -> u32 {
    mods.iter().fold(0, |bits, m| {
        bits | match m.as_str() {
            "Alt_L" => 1,
            "Control_L" => 2,
            "Super_L" => 4,
            "Shift_L" => 8,
            _ => 0,
        }
    })
}

/// A key X names, pressed and let go: its text is typed only when no Control or Alt is held with it.
fn key_events(name: &str, mods: &[String]) -> Vec<(&'static str, Value)> {
    let held = modifiers(mods);
    let (key, code) = match name {
        "Return" => ("Enter", 13),
        "BackSpace" => ("Backspace", 8),
        "Tab" => ("Tab", 9),
        "Escape" => ("Escape", 27),
        "Delete" => ("Delete", 46),
        "Home" => ("Home", 36),
        "End" => ("End", 35),
        "Left" => ("ArrowLeft", 37),
        "Up" => ("ArrowUp", 38),
        "Right" => ("ArrowRight", 39),
        "Down" => ("ArrowDown", 40),
        "Prior" => ("PageUp", 33),
        "Next" => ("PageDown", 34),
        "space" => (" ", 32),
        name if name.chars().count() == 1 => (name, name.to_uppercase().chars().next().unwrap() as u32),
        _ => return vec![],
    };
    let printable = key.chars().count() == 1 || key == "Enter";
    let text = (printable && held & 0b11 == 0).then(|| if key == "Enter" { "\r".to_string() } else { key.to_string() });
    let physical = if key.chars().count() == 1 && key.chars().all(|c| c.is_ascii_alphabetic()) { format!("Key{}", key.to_uppercase()) } else { key.to_string() };
    let params = |kind: &str| {
        let mut params = json!({"type": kind, "key": key, "code": physical, "windowsVirtualKeyCode": code, "modifiers": held});
        if kind != "keyUp" {
            if let Some(text) = &text {
                params["text"] = json!(text);
            }
        }
        params
    };
    vec![("Input.dispatchKeyEvent", params(if text.is_some() { "keyDown" } else { "rawKeyDown" })), ("Input.dispatchKeyEvent", params("keyUp"))]
}
