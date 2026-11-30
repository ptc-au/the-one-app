//! A voice's choice of microphone (`renderer::voice::devices`), checked with Stateright in every order Windows could
//! give it. Windows is an opponent bound only by what Microsoft's docs promise (`promises.rs`): the person plugs,
//! unplugs and disables devices and sets either role's device, each told to us by IMMNotificationClient, late or soon;
//! any stream may stop, and any open may fail. What the voice's thread does with each is its real code
//! (`Devices::apply`): it reads Windows afresh on each notification, as a call starts and as a stream stops.
//!
//! The speakers run the same function, so only the microphone is checked. `Main` is the voice as it was before 30 Nov
//! (the devices read only as a call opened, a stream that stopped left stopped, and nothing picked meaning Windows'
//! eConsole device), which breaks each rule below.
//!
//! `cargo test -p renderer --features fake --test voice_devices -- --nocapture`.

#[path = "promises.rs"]
mod promises;

use renderer::voice::devices::{COMMUNICATIONS, DEFAULT, Device, Devices, Event, System, Told, Way};
use stateright::{Checker, Model, Property};

/// Windows' microphones: built in, a headset and a USB one.
const NAMES: [&str; 3] = ["Microphone Array (Realtek(R) Audio)", "Headset Microphone (Jabra Evolve2 65)", "Microphone (USB Audio Device)"];
const IDS: [&str; 3] = ["wasapi:{built-in}", "wasapi:{headset}", "wasapi:{usb}"];

/// The bounds: how many changes the person makes to Windows, streams that stop, opens that fail, picks and calls.
const CHANGES: u8 = 3;
const STOPS: u8 = 1;
const REFUSALS: u8 = 1;
const PICKS: u8 = 2;
const CALLS: u8 = 3;

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Role {
    Console,
    Communications,
}

/// What Windows has, which the opponent changes.
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct Windows {
    active: [bool; 3],
    console: Option<usize>,
    communications: Option<usize>,
    /// The next open fails, as any may.
    refuse: bool,
    /// A device that failed to open since the last change.
    refused: Option<usize>,
}

impl Windows {
    fn device(index: usize) -> Device {
        Device { id: IDS[index].into(), label: NAMES[index].into() }
    }

    /// What reading it says: `EnumAudioEndpoints(DEVICE_STATE_ACTIVE)` and `GetDefaultAudioEndpoint` for each role.
    fn system(&self) -> System {
        System {
            devices: (0..3).filter(|&i| self.active[i]).map(Self::device).collect(),
            default: self.console.map(Self::device),
            communications: self.communications.map(Self::device),
        }
    }

    fn open(&mut self, id: &str) -> Result<(), String> {
        let index = IDS.iter().position(|known| *known == id).ok_or("no such device")?;
        if !self.active[index] {
            return Err("it isn't connected".into());
        }
        if self.refuse {
            self.refuse = false;
            self.refused = Some(index);
            return Err("it refused".into());
        }
        Ok(())
    }
}

/// What a voice does with what Windows and its page do: ours, or main's.
trait Choice: Clone + std::fmt::Debug + std::hash::Hash + Eq + Send + Sync + 'static {
    fn start(windows: &mut Windows) -> Self;
    fn notified(&mut self, windows: &mut Windows);
    fn pick(&mut self, picked: &str, windows: &mut Windows);
    fn call(&mut self, on: bool, windows: &mut Windows);
    fn stopped(&mut self, id: &str, windows: &mut Windows);
    /// Windows changed, which a stream may have heard of before any notification is delivered.
    fn changed(&mut self, _windows: &Windows) {}
    fn calling(&self) -> bool;
    fn picked(&self) -> &str;
    /// The device a working stream is open on.
    fn capturing(&self) -> Option<&str>;
    fn told(&self) -> &Told;
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct Ours {
    devices: Devices,
    told: Told,
}

impl Ours {
    fn apply(&mut self, event: Event, windows: &mut Windows) {
        let opened = |_: Way, id: Option<&str>| id.map_or(Ok(()), |id| windows.open(id));
        if let Some(told) = self.devices.apply(event, opened) {
            self.told = told;
        }
    }
}

impl Choice for Ours {
    fn start(windows: &mut Windows) -> Self {
        let mut ours = Ours { devices: Devices::default(), told: Told::default() };
        ours.apply(Event::Read(Way::Input, windows.system()), windows);
        ours
    }
    fn notified(&mut self, windows: &mut Windows) {
        self.apply(Event::Read(Way::Input, windows.system()), windows);
    }
    fn pick(&mut self, picked: &str, windows: &mut Windows) {
        self.apply(Event::Pick(Way::Input, picked.into()), windows);
    }
    fn call(&mut self, on: bool, windows: &mut Windows) {
        self.apply(Event::Read(Way::Input, windows.system()), windows);
        self.apply(Event::Call(on), windows);
    }
    fn stopped(&mut self, id: &str, windows: &mut Windows) {
        self.apply(Event::Read(Way::Input, windows.system()), windows);
        self.apply(Event::Stopped(Way::Input, id.into(), "it stopped".into()), windows);
    }
    fn calling(&self) -> bool {
        self.devices.calling
    }
    fn picked(&self) -> &str {
        &self.devices.input.picked
    }
    fn capturing(&self) -> Option<&str> {
        self.devices.input.open.as_deref()
    }
    fn told(&self) -> &Told {
        &self.told
    }
}

/// Main's voice.rs: the devices listed as the node's made and as a call opens; the device picked by id where cpal finds
/// it, else `default_input_device()`, Windows' eConsole device, whose stream cpal stops as that changes; a stream that
/// stops only logged.
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct Main {
    picked: String,
    calling: bool,
    /// The device open, and whether it's cpal's default device, which follows eConsole by stopping.
    open: Option<(String, bool)>,
    stopped: bool,
    told: Told,
}

impl Main {
    fn open_now(&mut self, windows: &mut Windows) {
        let found = IDS.iter().position(|id| *id == self.picked).filter(|&i| windows.active[i]);
        let target = match (found, windows.console) {
            (Some(i), _) => Some((IDS[i].to_string(), false)),
            (None, Some(i)) => Some((IDS[i].to_string(), true)),
            (None, None) => None,
        };
        self.stopped = false;
        self.open = target.filter(|(id, _)| windows.open(id).is_ok());
    }
}

impl Choice for Main {
    fn start(windows: &mut Windows) -> Self {
        let told = Told { inputs: windows.system().devices, ..Told::default() };
        Main { picked: String::new(), calling: false, open: None, stopped: false, told }
    }
    fn notified(&mut self, _windows: &mut Windows) {}
    fn pick(&mut self, picked: &str, windows: &mut Windows) {
        self.picked = picked.into();
        if self.calling {
            self.open_now(windows);
        }
    }
    fn call(&mut self, on: bool, windows: &mut Windows) {
        self.calling = on;
        self.open = None;
        if on {
            self.told.inputs = windows.system().devices;
            self.open_now(windows);
        }
    }
    fn stopped(&mut self, _id: &str, _windows: &mut Windows) {
        self.stopped = true;
    }
    fn changed(&mut self, windows: &Windows) {
        if let Some((id, true)) = &self.open {
            if windows.console.map(|i| IDS[i]) != Some(id.as_str()) {
                self.stopped = true;
            }
        }
    }
    fn calling(&self) -> bool {
        self.calling
    }
    fn picked(&self) -> &str {
        &self.picked
    }
    fn capturing(&self) -> Option<&str> {
        self.open.as_ref().filter(|_| !self.stopped).map(|(id, _)| id.as_str())
    }
    fn told(&self) -> &Told {
        &self.told
    }
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World<C> {
    windows: Windows,
    voice: C,
    /// A notification not yet delivered: delivering one reads everything, so one pending stands for any number.
    notified: bool,
    /// A stream that stopped, its error not yet delivered.
    stopped: Option<String>,
    changes: u8,
    stops: u8,
    refusals: u8,
    picks: u8,
    calls: u8,
}

impl<C: Choice> World<C> {
    /// Nothing is on its way to the voice: what it does now is what it settled on.
    fn quiet(&self) -> bool {
        !self.notified && self.stopped.is_none()
    }

    /// A device Windows has active, and that hasn't failed to open since the last change.
    fn usable(&self, index: usize) -> bool {
        self.windows.active[index] && self.windows.refused != Some(index)
    }
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Action {
    Plug(usize),
    Unplug(usize),
    Set(Role, usize),
    Stop,
    Refuse,
    Notified,
    Stopped,
    Pick(&'static str),
    Call(bool),
}

const PICKED: [&str; 6] = ["", DEFAULT, COMMUNICATIONS, IDS[0], IDS[1], IDS[2]];

struct Check<C>(std::marker::PhantomData<C>);

impl<C: Choice> Model for Check<C> {
    type State = World<C>;
    type Action = Action;

    /// The built-in microphone is Windows' default, and the headset its communications device, as James's laptop had.
    fn init_states(&self) -> Vec<World<C>> {
        let mut windows = Windows { active: [true, true, false], console: Some(0), communications: Some(1), refuse: false, refused: None };
        let voice = C::start(&mut windows);
        vec![World { windows, voice, notified: false, stopped: None, changes: 0, stops: 0, refusals: 0, picks: 0, calls: 0 }]
    }

    fn actions(&self, w: &World<C>, actions: &mut Vec<Action>) {
        if w.changes < CHANGES {
            for i in 0..3 {
                actions.push(if w.windows.active[i] { Action::Unplug(i) } else { Action::Plug(i) });
                if w.windows.active[i] {
                    if w.windows.console != Some(i) {
                        actions.push(Action::Set(Role::Console, i));
                    }
                    if w.windows.communications != Some(i) {
                        actions.push(Action::Set(Role::Communications, i));
                    }
                }
            }
        }
        if w.stops < STOPS && w.stopped.is_none() && w.voice.capturing().is_some() {
            actions.push(Action::Stop);
        }
        if w.refusals < REFUSALS && !w.windows.refuse {
            actions.push(Action::Refuse);
        }
        if w.notified {
            actions.push(Action::Notified);
        }
        if w.stopped.is_some() {
            actions.push(Action::Stopped);
        }
        if w.picks < PICKS {
            actions.extend(PICKED.iter().filter(|p| **p != w.voice.picked()).map(|p| Action::Pick(p)));
        }
        if w.calls < CALLS {
            actions.push(Action::Call(!w.voice.calling()));
        }
    }

    fn next_state(&self, w: &World<C>, action: Action) -> Option<World<C>> {
        let mut w = w.clone();
        let mut change = |w: &mut World<C>| {
            w.changes += 1;
            w.notified = true;
            w.windows.refused = None;
        };
        match action {
            Action::Plug(i) => {
                w.windows.active[i] = true;
                change(&mut w);
            }
            // Unplugged, disabled or not present: it leaves the list, and a role it had is nobody's until Windows
            // gives it to another device, a change of its own.
            Action::Unplug(i) => {
                w.windows.active[i] = false;
                if w.windows.console == Some(i) {
                    w.windows.console = None;
                }
                if w.windows.communications == Some(i) {
                    w.windows.communications = None;
                }
                change(&mut w);
            }
            Action::Set(Role::Console, i) => {
                w.windows.console = Some(i);
                change(&mut w);
            }
            Action::Set(Role::Communications, i) => {
                w.windows.communications = Some(i);
                change(&mut w);
            }
            Action::Stop => {
                w.stops += 1;
                w.stopped = w.voice.capturing().map(str::to_owned);
            }
            Action::Refuse => {
                w.refusals += 1;
                w.windows.refuse = true;
            }
            Action::Notified => {
                w.notified = false;
                w.voice.notified(&mut w.windows);
            }
            Action::Stopped => {
                let id = w.stopped.take()?;
                w.voice.stopped(&id, &mut w.windows);
            }
            Action::Pick(picked) => {
                w.picks += 1;
                w.windows.refused = None;
                w.voice.pick(picked, &mut w.windows);
            }
            Action::Call(on) => {
                w.calls += 1;
                w.windows.refused = None;
                w.voice.call(on, &mut w.windows);
            }
        }
        let windows = w.windows.clone();
        w.voice.changed(&windows);
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("the list always matches what's present", |_, w: &World<C>| {
                if !w.quiet() {
                    return true;
                }
                let told: Vec<&Device> = w.voice.told().inputs.iter().filter(|d| d.id != DEFAULT && d.id != COMMUNICATIONS).collect();
                told == w.windows.system().devices.iter().collect::<Vec<_>>()
            }),
            Property::always("each role's entry names Windows' device in it", |_, w: &World<C>| {
                if !w.quiet() {
                    return true;
                }
                let roles = |list: &[Device]| list.iter().filter(|d| d.id == DEFAULT || d.id == COMMUNICATIONS).cloned().collect::<Vec<_>>();
                roles(&w.voice.told().inputs) == roles(&w.windows.system().listed())
            }),
            Property::always("the picked device is used whenever present", |_, w: &World<C>| {
                let Some(i) = IDS.iter().position(|id| *id == w.voice.picked()) else { return true };
                !(w.quiet() && w.voice.calling() && w.usable(i)) || w.voice.capturing() == Some(IDS[i])
            }),
            Property::always("Default follows Windows' eConsole device", |_, w: &World<C>| {
                let Some(i) = w.windows.console.filter(|_| w.voice.picked() == DEFAULT) else { return true };
                !(w.quiet() && w.voice.calling() && w.usable(i)) || w.voice.capturing() == Some(IDS[i])
            }),
            Property::always("Communications, and nothing picked, follow Windows' eCommunications device", |_, w: &World<C>| {
                let picked = w.voice.picked();
                let gone = IDS.iter().position(|id| *id == picked).is_some_and(|i| !w.windows.active[i]);
                let follows = picked.is_empty() || picked == COMMUNICATIONS || gone;
                let Some(i) = w.windows.communications.filter(|_| follows) else { return true };
                !(w.quiet() && w.voice.calling() && w.usable(i)) || w.voice.capturing() == Some(IDS[i])
            }),
            Property::always("after any change it's capturing again, or the page is told why", |_, w: &World<C>| {
                !(w.quiet() && w.voice.calling()) || w.voice.capturing().is_some() || w.voice.told().input.error.is_some()
            }),
            Property::always("the page is told the device it captures from", |_, w: &World<C>| {
                !(w.quiet() && w.voice.calling()) || w.voice.told().input.id.as_deref() == w.voice.capturing()
            }),
            Property::sometimes("a call captures from the headset", |_, w: &World<C>| w.voice.capturing() == Some(IDS[1])),
            Property::sometimes("a call follows a USB microphone plugged in mid-call", |_, w: &World<C>| {
                w.voice.calling() && w.voice.capturing() == Some(IDS[2])
            }),
        ]
    }
}

#[test]
fn every_order_windows_gives() {
    assert!(!promises::PROMISES.is_empty());
    let checked = Check::<Ours>(Default::default()).checker().spawn_bfs().join();
    println!("{} states", checked.unique_state_count());
    checked.assert_properties();
}

/// Main breaks each rule: prints the shortest way Windows breaks each (one thread, so breadth first finds the shortest).
#[test]
fn main_before_30_nov() {
    let checked = Check::<Main>(Default::default()).checker().threads(1).spawn_bfs().join();
    println!("{} states", checked.unique_state_count());
    let mut broken = 0;
    for property in Check::<Main>(Default::default()).properties() {
        if property.expectation == stateright::Expectation::Always {
            if let Some(path) = checked.discovery(property.name) {
                broken += 1;
                println!("main breaks \"{}\": {:?}", property.name, path.into_actions());
            }
        }
    }
    assert_eq!(broken, 7, "main breaks every rule");
}

#[path = "../../../../tooling/explore/pure.rs"]
mod pure;

/// Its step functions (`// @pure`) do no I/O themselves.
#[test]
fn pure() {
    let found = pure::impure(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"));
    assert!(found.is_empty(), "a pure module reaches the world:\n{}", found.join("\n"));
}
