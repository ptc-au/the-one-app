//! A page's `voice` natively (renderer.ts's `voice`): a call's audio over WebRTC, as the web's browser carries one
//! (clients/web/renderer/voice.js). WebRTC is str0m's and Opus's (opus-rs, libopus's own code ported to Rust), so the
//! two ends are one stack on every kind of device, with no browser, no libwebrtc and no C to build; the microphone and
//! the speakers are cpal's, as each system has them; and what the speakers play is taken out of what the microphone
//! hears by aec3, the echo canceller Chrome's audio processing has. Each voice is a thread of its own, from when it's
//! made: it lists its devices and opens the ones its page picked as they come and go (`devices`), and holds its call,
//! which reaches the screen only through a TURN server's relay, over TCP, as `video` does (`turn`), offers one Opus
//! track to send and receive, takes the screen's answer or an SFU's offer, and encodes the microphone into the one and
//! mixes the tracks it receives into the speakers. What it says the page hears as events (`offer`, `answer`, `state`,
//! `speaking`, `devices`).

pub mod devices;
#[cfg(target_os = "windows")]
mod endpoints;

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use aec3::audio_processing::resampler::push_sinc_resampler::PushSincResampler;
use aec3::nodes::audio::AudioFormat;
use aec3::pipelines::linear::{self, LinearPipeline};
use anyhow::{Context, anyhow};
use cpal::Sample as _;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use opus_rs::{Application, OpusDecoder, OpusEncoder};
use serde_json::{Value, json};
use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::format::Codec;
use str0m::media::{Direction, Frequency, MediaData, MediaKind, MediaTime, Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event as RtcEvent, IceConnectionState, Input as RtcInput, Output, Rtc};

use crate::turn::{Ice, Turn, candidates, readable};
use devices::{DEFAULT, Devices, Event, System, WAYS, Way};

/// The rate every codec here is at, and how many samples a frame of 10 ms takes: aec3's and Opus's both.
const RATE: usize = 48_000;
const FRAME: usize = RATE / 100;

/// How loud the cleaned microphone is when the person starts speaking, and when they've stopped, in RMS.
const SPEAKING: f32 = 0.02;
const QUIET: f32 = 0.008;

/// Whether this build has audio devices at all: the headless renderer has none (`--features fake`).
const DEVICES: bool = !cfg!(feature = "fake");

/// What reaches a voice's thread: what its page did, what its system or its streams said, or what its microphone heard.
enum Command {
    /// The TURN server sent something, which the connection takes.
    Wake,
    Answer(String),
    Offer(String),
    /// The microphone's, mono at its device's rate.
    Mic(Vec<f32>),
    /// A new call with these ICE servers, the last one ended; none (null) ends it.
    Call(Value),
    /// The device its page picked for a way: a device's id, a role's, or nothing ("").
    Pick(Way, String),
    /// Windows says its devices changed.
    #[cfg(target_os = "windows")]
    Devices,
    /// A device's stream stopped, and why.
    Stopped(Way, String, String),
    /// How loud the speakers play it, from 0 to 1.
    Volume(f32),
    Close,
}

/// What a voice has for its page: what it's to hear, and whether its microphone is off.
#[derive(Default)]
struct Shared {
    told: Vec<(&'static str, Value)>,
    muted: bool,
}

/// A `voice` node: its thread, which lists its devices from when it's made and holds its calls, and what its page set.
pub(crate) struct Voice {
    commands: Sender<Command>,
    shared: Arc<Mutex<Shared>>,
    /// The devices picked, as its page last said, and how loud its speakers play it, from 0 to 1, as
    /// `HTMLMediaElement.volume`.
    input: String,
    output: String,
    volume: f32,
    /// An SFU's offer its page set, which its connection may not have been made for yet.
    offer: Option<String>,
    /// It's been in its page, so it's closed once it's out of it (`Screen::sync_voices`).
    pub shown: bool,
    /// It's in a call: it was given `ice`, not none. One that only lists the devices isn't.
    pub call: bool,
}

impl Drop for Voice {
    fn drop(&mut self) {
        let _ = self.commands.send(Command::Close);
    }
}

impl Voice {
    /// A voice's thread, which tells its page the devices there are before it has a call to use them in; `wake` wakes
    /// its window as it has something for it.
    pub fn new(wake: Option<Arc<dyn Fn() + Send + Sync>>) -> Self {
        let (commands, received) = mpsc::channel();
        let shared = Arc::new(Mutex::new(Shared::default()));
        let out = Out { shared: shared.clone(), wake };
        let sender = commands.clone();
        let _ = std::thread::Builder::new().name("voice".into()).spawn(move || run(sender, received, out));
        Self { commands, shared, input: String::new(), output: String::new(), volume: 1.0, offer: None, shown: false, call: false }
    }

    /// A new call with `ice`, the last one ended. No `ice` is none.
    pub fn connect(&mut self, ice: &Value) {
        self.call = !ice.is_null();
        self.send(Command::Call(ice.clone()));
        // What its page said before it was connected, which it hadn't a connection to say to.
        if let Some(sdp) = self.offer.clone().filter(|_| !ice.is_null()) {
            self.send(Command::Offer(sdp));
        }
    }

    /// The screen's answer to its offer.
    pub fn answer(&self, sdp: &str) {
        self.send(Command::Answer(sdp.to_owned()));
    }

    /// An SFU's offer, which it answers, telling its page as `answer`. One it's already been given isn't answered
    /// twice.
    pub fn offer(&mut self, sdp: &str) {
        if self.offer.as_deref() == Some(sdp) {
            return;
        }
        self.offer = Some(sdp.to_owned());
        self.send(Command::Offer(sdp.to_owned()));
    }

    /// Its microphone, on or off.
    pub fn mute(&mut self, muted: bool) {
        lock(&self.shared).muted = muted;
    }

    /// How loud its speakers play it, from 0 to 1.
    pub fn volume(&mut self, volume: f32) {
        let volume = volume.clamp(0.0, 1.0);
        if self.volume == volume {
            return;
        }
        self.volume = volume;
        self.send(Command::Volume(volume));
    }

    /// The device its page picked for a way (`devices`): a device's id, "default" or "communications" for that role's,
    /// or nothing ("").
    pub fn pick(&mut self, way: Way, picked: &str) {
        let now = match way {
            Way::Input => &mut self.input,
            Way::Output => &mut self.output,
        };
        if now == picked {
            return;
        }
        *now = picked.to_owned();
        self.send(Command::Pick(way, picked.to_owned()));
    }

    fn send(&self, command: Command) {
        let _ = self.commands.send(command);
    }

    /// What its page is to hear since it was last asked.
    pub fn take(&mut self) -> Vec<(&'static str, Value)> {
        std::mem::take(&mut lock(&self.shared).told)
    }
}

fn lock<T>(shared: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// What a voice's thread gives its page, which is woken to take it.
struct Out {
    shared: Arc<Mutex<Shared>>,
    wake: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl Out {
    /// An event its page is to hear.
    fn tell(&self, name: &'static str, told: Value) {
        lock(&self.shared).told.push((name, told));
        if let Some(wake) = &self.wake {
            wake();
        }
    }
}

/// A voice's thread, until its node is dropped: its devices, as the system has them and its page picks them
/// (`devices`), and its call, from its offer until it's ended or lost, which uses them.
fn run(commands: Sender<Command>, received: Receiver<Command>, out: Out) {
    let mut voice = Thread { system: Reader::new(&commands), devices: Devices::default(), call: None, volume: 1.0, commands, out };
    for way in WAYS {
        voice.read(way);
    }
    loop {
        let wait = voice.call.as_mut().map(|call| call.turn(&voice.out));
        let command = match wait {
            None => received.recv().map_err(|_| RecvTimeoutError::Disconnected),
            Some(Err(why)) => {
                voice.lost(why);
                continue;
            }
            Some(Ok(wait)) if wait.is_zero() => received.try_recv().map_err(|_| RecvTimeoutError::Timeout),
            Some(Ok(wait)) => received.recv_timeout(wait),
        };
        let done = match command {
            Ok(Command::Call(ice)) => {
                voice.end();
                if !ice.is_null() {
                    voice.start(ice);
                }
                Ok(())
            }
            Ok(Command::Pick(way, picked)) => {
                voice.device(Event::Pick(way, picked));
                Ok(())
            }
            #[cfg(target_os = "windows")]
            Ok(Command::Devices) => {
                for way in WAYS {
                    voice.read(way);
                }
                Ok(())
            }
            Ok(Command::Stopped(way, id, why)) => {
                voice.read(way);
                voice.device(Event::Stopped(way, id, why));
                Ok(())
            }
            Ok(Command::Volume(volume)) => {
                voice.volume = volume;
                if let Some(call) = &mut voice.call {
                    call.audio.volume = volume;
                }
                Ok(())
            }
            // What the TURN server sent, which the next turn takes.
            Ok(Command::Wake) => Ok(()),
            Ok(Command::Close) | Err(RecvTimeoutError::Disconnected) => return,
            Ok(command) => match &mut voice.call {
                Some(call) => call.command(command, &voice.out),
                None => Ok(()),
            },
            Err(RecvTimeoutError::Timeout) => match &mut voice.call {
                Some(call) => call.timeout(),
                None => Ok(()),
            },
        };
        if let Err(why) = done {
            voice.lost(why);
        }
    }
}

/// A voice's thread's own: its devices and its call.
struct Thread {
    system: Reader,
    devices: Devices,
    call: Option<Session>,
    volume: f32,
    commands: Sender<Command>,
    out: Out,
}

impl Thread {
    /// A call with `ice`, which opens the devices its page picked; one that doesn't connect is lost.
    fn start(&mut self, ice: Value) {
        match Session::connect(ice, self.volume, &self.commands, &self.out) {
            Ok(call) => {
                self.call = Some(call);
                for way in WAYS {
                    self.read(way);
                }
                self.device(Event::Call(true));
            }
            Err(why) => self.lost(why),
        }
    }

    /// Ends its call, as its page asked.
    fn end(&mut self) {
        if self.call.take().is_some() {
            self.device(Event::Call(false));
        }
    }

    /// Its call ended by itself (the screen went, its TURN server closed, or it failed), which its page hears.
    fn lost(&mut self, why: anyhow::Error) {
        eprintln!("A voice's connection ended: {why:#}");
        self.end();
        self.out.tell("state", json!({"state": "lost"}));
    }

    /// What the system has for a way now.
    fn read(&mut self, way: Way) {
        let system = self.system.read(way);
        self.device(Event::Read(way, system));
    }

    /// Steps its devices' choice (`devices`): it opens and closes its call's devices, and tells its page what changed.
    fn device(&mut self, event: Event) {
        if !DEVICES {
            return;
        }
        let (call, commands) = (&mut self.call, &self.commands);
        let act = |way: Way, id: Option<&str>| match (call.as_mut(), id) {
            (Some(call), Some(id)) => call.audio.open(commands, way, id),
            (Some(call), None) => {
                call.audio.close(way);
                Ok(())
            }
            (None, _) => Ok(()),
        };
        if let Some(told) = self.devices.apply(event, act) {
            self.out.tell("devices", told.json());
        }
    }
}

/// What the system says it has: Windows' endpoints, as Chrome reads them (`endpoints`), which say as they change; or
/// cpal's, read again as a call starts and as a stream stops.
struct Reader {
    #[cfg(target_os = "windows")]
    endpoints: Option<endpoints::Endpoints>,
}

impl Reader {
    fn new(commands: &Sender<Command>) -> Self {
        #[cfg(target_os = "windows")]
        {
            let commands = commands.clone();
            let changed = Arc::new(move || {
                let _ = commands.send(Command::Devices);
            });
            let endpoints = endpoints::Endpoints::new(changed)
                .inspect_err(|why| eprintln!("A voice can't read Windows' audio devices: {why:#}"))
                .ok();
            Self { endpoints }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = commands;
            Self {}
        }
    }

    fn read(&self, way: Way) -> System {
        if !DEVICES {
            return System::default();
        }
        #[cfg(target_os = "windows")]
        return self.endpoints.as_ref().map(|endpoints| endpoints.read(way)).unwrap_or_default();
        #[cfg(not(target_os = "windows"))]
        {
            let host = cpal::default_host();
            let (devices, default) = match way {
                Way::Input => (host.input_devices().map(|all| all.collect::<Vec<_>>()), host.default_input_device()),
                Way::Output => (host.output_devices().map(|all| all.collect::<Vec<_>>()), host.default_output_device()),
            };
            let mut seen = std::collections::HashSet::new();
            let devices = devices
                .unwrap_or_default()
                .into_iter()
                .filter_map(|device| {
                    let id = device.id().ok()?.to_string();
                    let label = device.description().ok()?.name().to_owned();
                    (!id.is_empty() && !label.is_empty() && seen.insert(id.clone())).then_some(devices::Device { id, label })
                })
                .collect();
            let default = default.map(|device| devices::Device {
                id: DEFAULT.into(),
                label: device.description().map(|d| d.name().to_owned()).unwrap_or_default(),
            });
            System { devices, default, communications: None }
        }
    }
}

impl Session {
    /// A connection with `ice`, offering one Opus track, with what it plays and hears; its devices are opened as its
    /// thread's choice says (`Thread::device`).
    fn connect(ice: Value, volume: f32, commands: &Sender<Command>, out: &Out) -> anyhow::Result<Self> {
        let ice: Ice = serde_json::from_value(ice).context("its ICE servers")?;
        let wake = {
            let commands = commands.clone();
            Arc::new(move || {
                let _ = commands.send(Command::Wake);
            })
        };
        let mut turn = Turn::connect(&ice, wake)?;
        let relay = turn.allocate()?;

        let mut rtc = Rtc::builder().clear_codecs().enable_opus(true, false).build(Instant::now());
        rtc.add_local_candidate(Candidate::relayed(relay, turn.local(), "udp")?);
        let mut change = rtc.sdp_api();
        let mid = change.add_media(MediaKind::Audio, Direction::SendRecv, None, None, None);
        let (offer, pending) = change.apply().ok_or_else(|| anyhow!("there was nothing to offer"))?;
        out.tell("offer", json!({"sdp": offer.to_sdp_string()}));
        out.tell("state", json!({"state": "connecting"}));

        Ok(Session {
            rtc,
            turn,
            relay,
            mid,
            pending: Some(pending),
            pt: None,
            sent: 0,
            speaking: false,
            audio: Audio::new(volume)?,
        })
    }
}

struct Session {
    rtc: Rtc,
    turn: Turn,
    relay: SocketAddr,
    /// Where it sends its microphone's track, as the last answer or offer said.
    mid: Mid,
    pending: Option<SdpPendingOffer>,
    /// The payload type its Opus is sent as, once negotiated.
    pt: Option<Pt>,
    /// How many samples it has sent, which is their RTP time.
    sent: u64,
    /// Whether its person is speaking, as their microphone says.
    speaking: bool,
    audio: Audio,
}

impl Session {
    /// Takes what the TURN server sent and everything str0m has to do now. → How long until it next has something.
    fn turn(&mut self, out: &Out) -> anyhow::Result<std::time::Duration> {
        self.pump_turn(out)?;
        let at = self.drain(out)?;
        self.turn.events();
        Ok(at.saturating_duration_since(Instant::now()).min(self.turn.wait()))
    }

    fn timeout(&mut self) -> anyhow::Result<()> {
        self.rtc.handle_input(RtcInput::Timeout(Instant::now()))?;
        self.turn.flush()?;
        Ok(())
    }

    /// What its page said, or its microphone heard.
    fn command(&mut self, command: Command, out: &Out) -> anyhow::Result<()> {
        match command {
            Command::Answer(sdp) => {
                let sdp = readable(&sdp);
                // An answer has the m-lines of the offer it answers. One that doesn't is the SFU's offer of a
                // renegotiation, as Cloudflare sends for a track it publishes back to the session, which an app may
                // hand its page as either, so it's answered as an offer.
                if !answers(&sdp, self.mid) {
                    return self.answered(&sdp, out);
                }
                let Some(pending) = self.pending.take() else { return Ok(()) };
                // What the screen reaches the relay from, which the relay takes from only once permitted.
                for ip in candidates(&sdp) {
                    self.turn.permit(ip);
                }
                self.rtc
                    .sdp_api()
                    .accept_answer(pending, SdpAnswer::from_sdp_string(&sdp).context("the screen's answer")?)?;
                self.pt = self.opus();
                self.turn.flush()?;
                Ok(())
            }
            Command::Offer(sdp) => self.answered(&readable(&sdp), out),
            Command::Mic(samples) => self.heard(&samples, out),
            _ => Ok(()),
        }
    }
    /// Answers the SDP the SFU offered, renegotiating what it publishes back: what it sends now is on the audio m-line
    /// it answered as sending, which its page hears as `answer`.
    fn answered(&mut self, sdp: &str, out: &Out) -> anyhow::Result<()> {
        let answer = self.rtc.sdp_api().accept_offer(SdpOffer::from_sdp_string(sdp).context("the SFU's offer")?)?;
        let answer = answer.to_sdp_string();
        if let Some(mid) = sending_audio(&answer) {
            self.mid = mid;
        }
        self.pending = None;
        self.pt = self.opus();
        self.turn.flush()?;
        out.tell("answer", json!({"sdp": answer}));
        Ok(())
    }

    /// Takes what the TURN server sent since it was last asked: each peer's data into the connection.
    fn pump_turn(&mut self, out: &Out) -> anyhow::Result<()> {
        let mut heard = Vec::new();
        while let Ok(one) = self.turn.heard().try_recv() {
            heard.push(one);
        }
        for one in heard {
            let Some(bytes) = one else { anyhow::bail!("the TURN server closed its connection") };
            for (peer, data) in self.turn.receive(&bytes) {
                let Ok(contents) = data.as_slice().try_into() else { continue };
                let receive = Receive { proto: Protocol::Udp, source: peer, destination: self.relay, contents };
                self.rtc.handle_input(RtcInput::Receive(Instant::now(), receive))?;
                self.drain(out)?;
            }
            self.turn.flush()?;
        }
        Ok(())
    }

    /// Takes everything str0m has to do now, until the time it next has something: gives that time.
    fn drain(&mut self, out: &Out) -> anyhow::Result<Instant> {
        loop {
            match self.rtc.poll_output()? {
                Output::Timeout(at) => return Ok(at),
                Output::Transmit(transmit) => self.turn.send(transmit.destination, &transmit.contents)?,
                Output::Event(event) => match event {
                    // A call is connected once DTLS does, which is when its audio's keys are there: the side that offers
                    // ICE is the controlling one, so its ICE says `Completed` and never `Connected`.
                    RtcEvent::Connected => out.tell("state", json!({"state": "connected"})),
                    RtcEvent::IceConnectionStateChange(IceConnectionState::Disconnected) => anyhow::bail!("the screen went"),
                    RtcEvent::MediaData(data) => self.played(&data)?,
                    _ => {}
                },
            }
        }
    }

    /// Where its Opus is sent, as the last negotiation had it.
    fn opus(&mut self) -> Option<Pt> {
        let writer = self.rtc.writer(self.mid)?;
        writer.payload_params().find(|params| params.spec().codec == Codec::Opus).map(|params| params.pt())
    }

    /// The microphone's samples, mono at its device's rate: each frame of 10 ms at 48 kHz of them, once the speakers
    /// are taken out of it, is sent, and its level says whether the person is speaking.
    fn heard(&mut self, samples: &[f32], out: &Out) -> anyhow::Result<()> {
        self.audio.capture.extend_from_slice(samples);
        while self.audio.capture.len() >= self.audio.frame {
            let block: Vec<f32> = self.audio.capture.drain(..self.audio.frame).collect();
            let clean = self.audio.clean(block)?;
            self.speak(&clean, out)?;
        }
        Ok(())
    }

    /// Sends a frame of the microphone's, or silence where it's muted, and tells its page whether the person is
    /// speaking.
    fn speak(&mut self, clean: &[f32; FRAME], out: &Out) -> anyhow::Result<()> {
        let muted = lock(&out.shared).muted;
        let level = level(clean);
        let speaking = if self.speaking { level > QUIET } else { level > SPEAKING } && !muted;
        if speaking != self.speaking {
            self.speaking = speaking;
            out.tell("speaking", json!({"speaking": speaking}));
        }
        let Some(pt) = self.pt else { return Ok(()) };
        let Some(writer) = self.rtc.writer(self.mid) else { return Ok(()) };
        let frame: &[f32; FRAME] = if muted { &[0.0; FRAME] } else { clean };
        let len = self
            .audio
            .encoder
            .encode(frame, FRAME, &mut self.audio.packet)
            .map_err(|why| anyhow!("the Opus encoder: {why}"))?;
        writer.write(
            pt,
            Instant::now(),
            MediaTime::new(self.sent, Frequency::FORTY_EIGHT_KHZ),
            self.audio.packet[..len].to_vec(),
        )?;
        self.sent += FRAME as u64;
        Ok(())
    }

    /// One audio packet the screen sent, decoded into its track and mixed into what the speakers play.
    fn played(&mut self, data: &MediaData) -> anyhow::Result<()> {
        if data.params.spec().codec != Codec::Opus {
            return Ok(());
        }
        let mid = data.mid;
        let decoder = match self.audio.decoders.entry(mid) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => entry.insert(
                OpusDecoder::new(RATE as i32, 1).map_err(|why| anyhow!("an Opus decoder: {why}"))?,
            ),
        };
        let frame_size = self.audio.decoded.len();
        // A packet that doesn't decode is what a lost one is: the call goes on, and the next one plays.
        let Ok(samples) = decoder.decode(&data.data[..], frame_size, &mut self.audio.decoded) else {
            return Ok(());
        };
        let track = self.audio.tracks.entry(mid).or_default();
        track.extend(&self.audio.decoded[..samples]);
        // A track that comes faster than the speakers play it, or with nothing playing them, keeps a second of it.
        while track.len() > RATE {
            track.pop_front();
        }
        self.mix();
        Ok(())
    }

    /// Mixes each remote track's decoded frames into what the speakers play and the echo canceller hears, a frame from
    /// each that has one: one that's paused adds nothing, and what's playing goes on.
    fn mix(&mut self) {
        loop {
            if !self.audio.tracks.values().any(|track| track.len() >= FRAME) {
                return;
            }
            let mut mixed = [0.0f32; FRAME];
            for track in self.audio.tracks.values_mut() {
                if track.len() < FRAME {
                    continue;
                }
                for (at, sample) in mixed.iter_mut().zip(track.drain(..FRAME)) {
                    *at += sample;
                }
            }
            for sample in &mut mixed {
                *sample = (*sample * self.audio.volume).clamp(-1.0, 1.0);
            }
            match &mut self.audio.speaker_resampler {
                Some(resampler) => {
                    let mut at = vec![0.0; self.audio.speaker_frame];
                    resampler.resample_f32(&mixed, &mut at);
                    lock(&self.audio.playing).extend(at);
                }
                None => lock(&self.audio.playing).extend(mixed),
            }
            let mut played = lock(&self.audio.played);
            played.extend(mixed);
            while played.len() > RATE {
                played.pop_front();
            }
        }
    }
}

/// How loud a frame is, as RMS, which says whether someone's speaking.
fn level(frame: &[f32]) -> f32 {
    (frame.iter().map(|sample| sample * sample).sum::<f32>() / frame.len() as f32).sqrt()
}

/// Whether an SDP answers an offer of the one m-line `mid`, as an answer has the offer's m-lines.
fn answers(sdp: &str, mid: Mid) -> bool {
    let mut mids = sdp.lines().filter_map(|line| line.strip_prefix("a=mid:")).map(str::trim);
    mids.next() == Some(&*mid) && mids.next().is_none()
}

/// The m-line an SDP's audio is sent on, as it says (`a=sendrecv` or `a=sendonly`), where it sends any.
fn sending_audio(sdp: &str) -> Option<Mid> {
    let (mut mid, mut audio, mut sending) = (None, false, false);
    for line in sdp.lines() {
        if let Some(rest) = line.strip_prefix("m=") {
            if audio && sending {
                return mid;
            }
            audio = rest.starts_with("audio");
            sending = false;
            mid = None;
        } else if let Some(rest) = line.strip_prefix("a=mid:") {
            mid = Some(Mid::from(rest.trim()));
        } else if audio {
            match line {
                "a=sendrecv" | "a=sendonly" => sending = true,
                "a=recvonly" | "a=inactive" => sending = false,
                _ => {}
            }
        }
    }
    (audio && sending).then_some(mid).flatten()
}

/// Platform audio session held while a voice is live: on iOS switches `AVAudioSession` to `PlayAndRecord`/`VoiceChat`
/// (with speaker + Bluetooth HFP) so the microphone captures and playback ignores the silent switch; on Android switches
/// `AudioManager` to `MODE_IN_COMMUNICATION` and requests `RECORD_AUDIO` if not yet granted.
struct AudioSession;

impl AudioSession {
    fn open() -> anyhow::Result<Self> {
        #[cfg(target_os = "ios")]
        unsafe {
            use objc2_avf_audio::{
                AVAudioSession, AVAudioSessionCategoryOptions, AVAudioSessionCategoryPlayAndRecord,
                AVAudioSessionModeVoiceChat,
            };
            let session = AVAudioSession::sharedInstance();
            if let (Some(category), Some(mode)) = (AVAudioSessionCategoryPlayAndRecord, AVAudioSessionModeVoiceChat) {
                let options =
                    AVAudioSessionCategoryOptions::AllowBluetoothHFP | AVAudioSessionCategoryOptions::DefaultToSpeaker;
                if let Err(why) = session.setCategory_mode_options_error(category, mode, options) {
                    eprintln!("A voice's iOS audio session category failed: {why:?}");
                }
            }
            if let Err(why) = session.setActive_error(true) {
                eprintln!("A voice's iOS audio session activation failed: {why:?}");
            }
        }
        #[cfg(target_os = "android")]
        if !crate::platform::android::ensure_microphone() {
            // Android's audio is back to normal as this ends, as a call's is.
            drop(Self);
            anyhow::bail!("Android's microphone permission isn't granted");
        }
        Ok(Self)
    }
}

impl Drop for AudioSession {
    fn drop(&mut self) {
        #[cfg(target_os = "ios")]
        unsafe {
            use objc2_avf_audio::{AVAudioSession, AVAudioSessionSetActiveOptions};
            let _ = AVAudioSession::sharedInstance()
                .setActive_withOptions_error(false, AVAudioSessionSetActiveOptions::NotifyOthersOnDeactivation);
        }
        #[cfg(target_os = "android")]
        crate::platform::android::release_audio();
    }
}

/// What the speakers play, and what the microphone hears once it's taken out, at 48 kHz mono: aec3's echo canceller
/// and Opus, from the microphone's device rate to the call's.
struct Audio {
    /// How loud the speakers play the call, from 0 to 1.
    volume: f32,
    /// Kept for as long as the connection: a stream that's dropped stops.
    _mic: Option<cpal::Stream>,
    _speaker: Option<cpal::Stream>,
    _session: Option<AudioSession>,
    /// What the speakers are to play, and what they've played, which the echo canceller listens to for what it takes
    /// out of the microphone.
    playing: Arc<Mutex<VecDeque<f32>>>,
    played: Arc<Mutex<VecDeque<f32>>>,
    /// The microphone's samples, mono at its device's rate, until there are a frame of them, and how many a frame is.
    capture: Vec<f32>,
    frame: usize,
    /// The device's frames brought to 48 kHz, where it doesn't give that.
    resampler: Option<PushSincResampler>,
    /// The call's frames of 10 ms brought to the speakers' rate, where they don't take 48 kHz, and how many that is.
    speaker_frame: usize,
    speaker_resampler: Option<PushSincResampler>,
    /// aec3's: echo cancellation, noise suppression and gain, as Chrome's audio processing has them.
    echo: LinearPipeline,
    /// Opus, of the one track it sends and of each it receives, by its m-line.
    encoder: OpusEncoder,
    decoders: HashMap<Mid, OpusDecoder>,
    /// What each remote track has decoded that hasn't been played, 48 kHz mono.
    tracks: HashMap<Mid, VecDeque<f32>>,
    /// The packet encoded into, and the frame decoded out.
    packet: Vec<u8>,
    decoded: Vec<f32>,
}

/// The frame format every codec here takes: 10 ms of 48 kHz mono.
const FORMAT: AudioFormat = AudioFormat::ten_ms(RATE as u32, 1);

impl Audio {
    /// What the speakers play and the microphone hears, with aec3 and Opus, and none of the devices yet: they're
    /// opened as its voice's choice says (`open`), where this build and this machine have them, and none where they
    /// don't, as a headless machine's or a server's, so a call still connects and is heard.
    fn new(volume: f32) -> anyhow::Result<Self> {
        let mut audio = Self {
            _mic: None,
            _speaker: None,
            _session: None,
            volume,
            playing: Arc::new(Mutex::new(VecDeque::new())),
            played: Arc::new(Mutex::new(VecDeque::new())),
            capture: Vec::new(),
            frame: FRAME,
            resampler: None,
            speaker_frame: FRAME,
            speaker_resampler: None,
            echo: linear::builder(FORMAT, FORMAT).build().context("the echo canceller")?,
            encoder: OpusEncoder::new(RATE as i32, 1, Application::Voip)
                .map_err(|why| anyhow!("the Opus encoder: {why}"))?,
            decoders: HashMap::new(),
            tracks: HashMap::new(),
            packet: vec![0; 4000],
            decoded: vec![0.0; RATE / 5],
        };
        audio.encoder.bitrate_bps = 32_000;
        if DEVICES {
            audio._session = Some(AudioSession::open()?);
        }
        Ok(audio)
    }

    /// Opens a way's device by its id, `DEFAULT` being the system's own default, which it follows itself; its stream
    /// says as it stops (`Command::Stopped`). → Why it didn't open.
    fn open(&mut self, commands: &Sender<Command>, way: Way, id: &str) -> Result<(), String> {
        self.close(way);
        let host = cpal::default_host();
        let device = match (way, id) {
            (Way::Input, DEFAULT) => host.default_input_device(),
            (Way::Output, DEFAULT) => host.default_output_device(),
            (way, id) => id
                .parse::<cpal::DeviceId>()
                .ok()
                .and_then(|id| host.device_by_id(&id))
                .filter(|device| if way == Way::Input { device.supports_input() } else { device.supports_output() }),
        };
        let device = device.ok_or_else(|| "it isn't connected".to_owned())?;
        let stopped = {
            let (commands, id) = (commands.clone(), id.to_owned());
            move |why: cpal::Error| {
                // A glitch (an underrun or overrun), or a stream from the default device that cpal moved to the new
                // one, goes on, as cpal says of each.
                if !matches!(why.kind(), cpal::ErrorKind::Xrun | cpal::ErrorKind::DeviceChanged) {
                    let _ = commands.send(Command::Stopped(way, id.clone(), why.to_string()));
                }
            }
        };
        let stream = match way {
            Way::Input => self.microphone(commands, &device, stopped),
            Way::Output => self.speaker(&device, stopped),
        }?;
        stream.play().map_err(|why| why.to_string())?;
        match way {
            Way::Input => self._mic = Some(stream),
            Way::Output => self._speaker = Some(stream),
        }
        Ok(())
    }

    fn close(&mut self, way: Way) {
        match way {
            Way::Input => {
                self._mic = None;
                self.capture.clear();
            }
            Way::Output => {
                self._speaker = None;
                lock(&self.playing).clear();
            }
        }
    }

    /// The speakers' stream, which plays what's mixed for them: each frame as it comes, and silence where there's
    /// nothing.
    fn speaker(&mut self, device: &cpal::Device, stopped: impl FnMut(cpal::Error) + Send + 'static) -> Result<cpal::Stream, String> {
        // The rate and the format the speakers are already at, which they play without either changing: asking a device
        // to move to 48 kHz is what a Mac fails on (`Sample rate update timed out`), so what's mixed is brought to its
        // rate instead.
        let config = device.default_output_config().map_err(|why| why.to_string())?;
        let rate = config.sample_rate() as usize;
        self.speaker_frame = (rate / 100).max(1);
        self.speaker_resampler = (rate != RATE).then(|| PushSincResampler::new(FRAME, self.speaker_frame));
        let playing = self.playing.clone();
        use cpal::SampleFormat as Format;
        match config.sample_format() {
            Format::F32 => output::<f32>(device, &config, playing, stopped),
            Format::I16 => output::<i16>(device, &config, playing, stopped),
            Format::I32 => output::<i32>(device, &config, playing, stopped),
            Format::U16 => output::<u16>(device, &config, playing, stopped),
            Format::U32 => output::<u32>(device, &config, playing, stopped),
            format => return Err(format!("it takes no {format} audio")),
        }
        .map_err(|why| why.to_string())
    }

    /// The microphone's stream, whose samples it hands its connection as they come, mono.
    fn microphone(&mut self, commands: &Sender<Command>, device: &cpal::Device, stopped: impl FnMut(cpal::Error) + Send + 'static) -> Result<cpal::Stream, String> {
        // The rate and the format the microphone is already at, as the speakers': one that gives no float audio is read
        // as the samples it does give, at the rate it runs.
        let config = device.default_input_config().map_err(|why| why.to_string())?;
        let rate = config.sample_rate() as usize;
        self.frame = (rate / 100).max(1);
        self.resampler = (rate != RATE).then(|| PushSincResampler::new(self.frame, FRAME));
        let commands = commands.clone();
        use cpal::SampleFormat as Format;
        match config.sample_format() {
            Format::F32 => input::<f32>(device, &config, commands, stopped),
            Format::I16 => input::<i16>(device, &config, commands, stopped),
            Format::I32 => input::<i32>(device, &config, commands, stopped),
            Format::U16 => input::<u16>(device, &config, commands, stopped),
            Format::U32 => input::<u32>(device, &config, commands, stopped),
            format => return Err(format!("it gives no {format} audio")),
        }
        .map_err(|why| why.to_string())
    }

    /// A frame of the call's from the microphone's, at its device's rate: with what the speakers played taken out of
    /// it, and the level of what's left.
    fn clean(&mut self, block: Vec<f32>) -> anyhow::Result<[f32; FRAME]> {
        let capture: [f32; FRAME] = match &mut self.resampler {
            Some(resampler) => {
                let mut at = [0.0; FRAME];
                resampler.resample_f32(&block, &mut at);
                at
            }
            None => block.as_slice().try_into().unwrap_or([0.0; FRAME]),
        };
        let mut render = [0.0; FRAME];
        {
            let mut played = lock(&self.played);
            for sample in &mut render {
                *sample = played.pop_front().unwrap_or(0.0);
            }
        }
        self.echo.handle_render_frame(&render).context("the echo canceller")?;
        let mut clean = [0.0; FRAME];
        self.echo.process_capture_frame(&capture, &mut clean).context("the echo canceller")?;
        Ok(clean)
    }
}


/// The speakers' stream, playing what's mixed for them in the format they take.
fn output<T: cpal::SizedSample + cpal::FromSample<f32>>(
    device: &cpal::Device,
    config: &cpal::SupportedStreamConfig,
    playing: Arc<Mutex<VecDeque<f32>>>,
    stopped: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<cpal::Stream, cpal::Error> {
    let channels = config.channels() as usize;
    device.build_output_stream(
        config.config(),
        move |data: &mut [T], _| {
            let mut playing = lock(&playing);
            for frame in data.chunks_exact_mut(channels) {
                let sample = playing.pop_front().unwrap_or(0.0);
                for out in frame {
                    *out = T::from_sample(sample);
                }
            }
        },
        stopped,
        None,
    )
}

/// The microphone's stream, its samples handed to its connection as they come, mono.
fn input<T: cpal::SizedSample>(
    device: &cpal::Device,
    config: &cpal::SupportedStreamConfig,
    samples: Sender<Command>,
    stopped: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<cpal::Stream, cpal::Error>
where
    f32: cpal::FromSample<T>,
{
    let channels = config.channels() as usize;
    device.build_input_stream(
        config.config(),
        move |data: &[T], _| {
            let mono = data
                .chunks_exact(channels)
                .map(|frame| frame.iter().map(|sample| f32::from_sample(*sample)).sum::<f32>() / channels as f32)
                .collect();
            let _ = samples.send(Command::Mic(mono));
        },
        stopped,
        None,
    )
}
