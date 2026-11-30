// @pure
//! Which microphone and which speakers a page's voice uses, as a plain step function: what its page picked, what the
//! system says it has and whether a call is on go in; what to open, close and tell its page come out. The voice's
//! thread (`super`) does what it says, and `checks/voice_devices.rs` runs it against Windows in every order Windows'
//! promises allow (`checks/promises.rs`).
//!
//! The list is Chrome's on Windows, word for word (`media::AudioDeviceDescription`, `AudioManagerWin`): "Default - "
//! and the device Windows gives most apps, "Communications - " and the device it gives calls, then each device. With
//! nothing picked, a call uses Communications, the role Microsoft's docs give calls. Another system has only its
//! default, which it follows itself.

use serde_json::{Value, json};

/// The microphone, or the speakers.
#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq, PartialOrd, Ord)]
pub enum Way {
    Input,
    Output,
}

pub const WAYS: [Way; 2] = [Way::Input, Way::Output];

/// The ids a page picks a role by, Chrome's (`kDefaultDeviceId`, `kCommunicationsDeviceId`). Elsewhere than Windows,
/// `DEFAULT` is also what's opened for the system's default, which the system follows itself.
pub const DEFAULT: &str = "default";
pub const COMMUNICATIONS: &str = "communications";

/// A device the system has: the id its audio API knows it by, and the name it shows.
#[derive(Clone, Debug, Hash, PartialEq, Eq, PartialOrd, Ord)]
pub struct Device {
    pub id: String,
    pub label: String,
}

/// What the system says of one way now: its devices, in its order, and the device in each role. Windows has a role for
/// most apps (Default, its eConsole) and one for calls (Communications, eCommunications); another system has only its
/// default, whose id is `DEFAULT`.
#[derive(Clone, Debug, Default, Hash, PartialEq, Eq, PartialOrd, Ord)]
pub struct System {
    pub devices: Vec<Device>,
    pub default: Option<Device>,
    pub communications: Option<Device>,
}

/// One way's choice: what its page picked, what the system has, and what's open.
#[derive(Clone, Debug, Default, Hash, PartialEq, Eq, PartialOrd, Ord)]
pub struct Side {
    /// A device's id, a role's, or nothing (""), as its page last said.
    pub picked: String,
    pub system: System,
    /// The device open, by its id, while a call is on.
    pub open: Option<String>,
    /// Why nothing is open, while a call is on.
    pub error: Option<String>,
    /// A device that didn't open, which isn't tried again until the system is read again, or the pick or the call
    /// changes.
    refused: Option<String>,
}

/// What happened.
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub enum Event {
    /// What the system says now, read as the voice starts, as the system says something changed, and as a stream stops.
    Read(Way, System),
    /// What its page picked.
    Pick(Way, String),
    /// A call started, or ended.
    Call(bool),
    /// A device that didn't open, and why.
    Refused(Way, String, String),
    /// An open device's stream stopped, and why.
    Stopped(Way, String, String),
}

/// What to do: open a device (closing what that way had open), close one, or tell the page.
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub enum Effect {
    Open(Way, String),
    Close(Way),
    Tell(Told),
}

/// What its page hears (`onDevices`): the list for each way, and what each uses, or why it uses nothing.
#[derive(Clone, Debug, Default, Hash, PartialEq, Eq, PartialOrd, Ord)]
pub struct Told {
    pub inputs: Vec<Device>,
    pub outputs: Vec<Device>,
    pub input: Using,
    pub output: Using,
}

#[derive(Clone, Debug, Default, Hash, PartialEq, Eq, PartialOrd, Ord)]
pub struct Using {
    pub id: Option<String>,
    pub error: Option<String>,
}

impl Told {
    pub fn json(&self) -> Value {
        let list = |devices: &[Device]| devices.iter().map(|d| json!({"id": d.id, "label": d.label})).collect::<Vec<_>>();
        let using = |using: &Using| json!({"id": using.id, "error": using.error});
        json!({
            "inputs": list(&self.inputs),
            "outputs": list(&self.outputs),
            "input": using(&self.input),
            "output": using(&self.output),
        })
    }
}

#[derive(Clone, Debug, Default, Hash, PartialEq, Eq, PartialOrd, Ord)]
pub struct Devices {
    pub input: Side,
    pub output: Side,
    pub calling: bool,
    told: Option<Told>,
}

impl Devices {
    pub fn side(&self, way: Way) -> &Side {
        match way {
            Way::Input => &self.input,
            Way::Output => &self.output,
        }
    }

    fn side_mut(&mut self, way: Way) -> &mut Side {
        match way {
            Way::Input => &mut self.input,
            Way::Output => &mut self.output,
        }
    }

    pub fn step(&mut self, event: Event) -> Vec<Effect> {
        let mut effects = Vec::new();
        match event {
            // Each read tries again a device that didn't open, even one that reads as before: it may have gone and
            // come back between two reads.
            Event::Read(way, system) => {
                let side = self.side_mut(way);
                side.system = system;
                side.refused = None;
            }
            Event::Pick(way, picked) => {
                let side = self.side_mut(way);
                if side.picked != picked {
                    side.picked = picked;
                    side.refused = None;
                }
            }
            Event::Call(on) => {
                self.calling = on;
                for way in WAYS {
                    let side = self.side_mut(way);
                    side.refused = None;
                    side.error = None;
                    if side.open.take().is_some() {
                        effects.push(Effect::Close(way));
                    }
                }
            }
            Event::Refused(way, id, why) => {
                let side = self.side_mut(way);
                if side.open.as_deref() == Some(&id) {
                    side.open = None;
                    side.refused = Some(id);
                    side.error = Some(why);
                }
            }
            // One that stopped is opened again once, as Microsoft's docs say to recover from an invalid device: a
            // format that changed, or a device that went, which the system's next read takes it off.
            Event::Stopped(way, id, why) => {
                let side = self.side_mut(way);
                if side.open.as_deref() == Some(&id) {
                    side.open = None;
                    side.error = Some(why);
                }
            }
        }
        if self.calling {
            for way in WAYS {
                self.choose(way, &mut effects);
            }
        }
        let told = self.told();
        if self.told.as_ref() != Some(&told) {
            self.told = Some(told.clone());
            effects.push(Effect::Tell(told));
        }
        effects
    }

    /// Steps through `event`, and through what each open it says gives back: `act` opens a way's device, or closes it
    /// (`None`). → What its page is to hear, where that changed.
    pub fn apply(&mut self, event: Event, mut act: impl FnMut(Way, Option<&str>) -> Result<(), String>) -> Option<Told> {
        let mut events = vec![event];
        let mut told = None;
        while let Some(event) = events.pop() {
            for effect in self.step(event) {
                match effect {
                    Effect::Open(way, id) => {
                        if let Err(why) = act(way, Some(&id)) {
                            events.push(Event::Refused(way, id, why));
                        }
                    }
                    Effect::Close(way) => {
                        let _ = act(way, None);
                    }
                    Effect::Tell(now) => told = Some(now),
                }
            }
        }
        told
    }

    /// Opens what the way's choice means now, unless it's open, or didn't open and nothing's changed since.
    fn choose(&mut self, way: Way, effects: &mut Vec<Effect>) {
        let side = self.side_mut(way);
        let Some(wanted) = side.wanted().map(str::to_owned) else {
            if side.open.take().is_some() {
                effects.push(Effect::Close(way));
            }
            side.error = Some(match way {
                Way::Input => "No microphone is connected".into(),
                Way::Output => "No speakers are connected".into(),
            });
            return;
        };
        if side.open.as_ref() == Some(&wanted) {
            return;
        }
        if side.refused.as_ref() == Some(&wanted) {
            if side.open.take().is_some() {
                effects.push(Effect::Close(way));
            }
            return;
        }
        side.open = Some(wanted.clone());
        side.error = None;
        effects.push(Effect::Open(way, wanted));
    }

    fn told(&self) -> Told {
        let using = |side: &Side| Using { id: side.open.clone(), error: side.error.clone() };
        Told {
            inputs: self.input.system.listed(),
            outputs: self.output.system.listed(),
            input: using(&self.input),
            output: using(&self.output),
        }
    }
}

impl Side {
    /// The device its pick means now: the one picked while it's there, a role's device, and with nothing picked or
    /// the one picked gone, the device the system gives calls.
    pub fn wanted(&self) -> Option<&str> {
        let system = &self.system;
        let calls = system.communications.as_ref().or(system.default.as_ref());
        let device = match self.picked.as_str() {
            DEFAULT => system.default.as_ref(),
            COMMUNICATIONS => calls,
            id => system.devices.iter().find(|device| device.id == id).or(calls),
        };
        device.map(|device| device.id.as_str())
    }
}

impl System {
    /// Its list as Chrome's: each role's first, by its name and its device's, then each device.
    pub fn listed(&self) -> Vec<Device> {
        let role = |id: &str, name: &str, device: &Option<Device>| {
            device.as_ref().map(|device| Device {
                id: id.into(),
                label: if device.label.is_empty() { name.into() } else { format!("{name} - {}", device.label) },
            })
        };
        role(DEFAULT, "Default", &self.default)
            .into_iter()
            .chain(role(COMMUNICATIONS, "Communications", &self.communications))
            .chain(self.devices.iter().cloned())
            .collect()
    }
}
