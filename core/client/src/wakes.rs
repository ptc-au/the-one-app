// @pure
//! What a device does with the events it's subscribed to, as plain step functions: which wake-ups it sends its
//! destinations, and when (`events.rs` polls and delivers; `checks/wakes.rs` runs these through every interleaving of
//! polls, deliveries, restarts and the clock it allows).
//!
//! A wake-up never carries anyone's text: only the platform's sentence, with the event's name, where it happened and
//! who it was by, as its app declares them, when, and its id, which an agent reads with `events_read`, where whether it
//! may is checked. Each destination is woken at most once per kind of event every three minutes: the first of a kind
//! wakes it at once, and what comes of that kind meanwhile is one wake-up after, naming each. A destination is woken
//! 12 times in any hour at most: past that, what comes is held, and is one wake-up ("N more") once there's room. What's to be sent is kept until it's
//! delivered, through restarts, so a device that was off sends it as it's back; one a destination won't take is tried
//! again four times, then dropped and said (`Limits`).
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// How often a destination is woken, and how much one wake-up names, in seconds where it's a time.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Limits {
    /// How long a destination is left between wake-ups of one kind.
    pub coalesce: u64,
    /// How many wake-ups a destination gets in an hour, at most, besides the one that says how many more came.
    pub cap: u32,
    pub hour: u64,
    /// How many ids one wake-up names at most; it says how many more there are.
    pub named: usize,
    /// How long a wake-up a destination didn't take waits before it's tried again, each time.
    pub retries: &'static [u64],
}

impl Default for Limits {
    fn default() -> Self {
        Limits { coalesce: 180, cap: 12, hour: 3600, named: 20, retries: &[10, 60, 300, 1800] }
    }
}

/// An event that arrived, as a wake-up names it: nobody's text but what its app declares says where and by whom.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Arrived {
    pub id: String,
    pub name: String,
    pub place: Option<String>,
    pub author: Option<String>,
    pub at: String,
}

/// A wake-up for a destination: the events it names, and how many more there were past those.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Wake {
    pub destination: String,
    pub name: String,
    pub events: Vec<Arrived>,
    pub more: u32,
    /// Whether it says what came past the hour's cap.
    pub capped: bool,
    pub tries: u32,
    /// When it's next sent, in seconds.
    pub due: u64,
}

/// What a kind of event (a destination's, of one name) has had: when it last woke the destination, and what's arrived
/// since that's still to be said.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(default)]
pub struct Kind {
    pub woke: Option<u64>,
    pub waiting: Vec<Arrived>,
    pub more: u32,
}

/// A destination's last hour: when each wake-up in it was made, and what came past its cap.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(default)]
pub struct Hour {
    pub made: Vec<u64>,
    pub over: Vec<Arrived>,
    pub more: u32,
}

/// Everything a device keeps of its wake-ups, as it's written to its home between steps.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(default)]
pub struct Wakes {
    /// Where each event's poll goes on from, by the event's name.
    pub cursors: BTreeMap<String, String>,
    /// By destination, then the event's name.
    pub kinds: BTreeMap<String, BTreeMap<String, Kind>>,
    pub hours: BTreeMap<String, Hour>,
    /// What's to be sent, until it's delivered.
    pub outbox: Vec<Wake>,
    #[serde(skip)]
    pub limits: Limits,
}

impl Wakes {
    /// An event arrived for `destination`: kept until it can be said.
    pub fn arrived(&mut self, destination: &str, event: Arrived) {
        let limits = self.limits;
        let hour = self.hours.entry(destination.to_owned()).or_default();
        if !hour.over.is_empty() {
            add(&mut hour.over, &mut hour.more, event, limits.named);
            return;
        }
        let kind = self.kinds.entry(destination.to_owned()).or_default().entry(event.name.clone()).or_default();
        add(&mut kind.waiting, &mut kind.more, event, limits.named);
    }

    /// Moves what's due at `now` to the outbox: each kind's waiting events where it hasn't woken its destination in
    /// its `coalesce`, while fewer than the cap of wake-ups were made in the last hour, and once one has room again,
    /// what came past it, as one.
    pub fn tick(&mut self, now: u64) {
        let limits = self.limits;
        for (destination, hour) in &mut self.hours {
            hour.made.retain(|made| now < made + limits.hour);
            if !hour.over.is_empty() && (hour.made.len() as u32) < limits.cap {
                let name = hour.over[0].name.clone();
                self.outbox.push(wake(destination, &name, std::mem::take(&mut hour.over), std::mem::take(&mut hour.more), true, now));
                hour.made.push(now);
            }
            let Some(kinds) = self.kinds.get_mut(destination) else { continue };
            for (name, kind) in kinds.iter_mut() {
                let rested = kind.woke.is_none_or(|woke| now >= woke + limits.coalesce);
                if kind.waiting.is_empty() || !rested {
                    continue;
                }
                if hour.made.len() as u32 >= limits.cap || !hour.over.is_empty() {
                    for event in std::mem::take(&mut kind.waiting) {
                        add(&mut hour.over, &mut hour.more, event, limits.named);
                    }
                    hour.more += std::mem::take(&mut kind.more);
                    continue;
                }
                self.outbox.push(wake(destination, name, std::mem::take(&mut kind.waiting), std::mem::take(&mut kind.more), false, now));
                kind.woke = Some(now);
                hour.made.push(now);
            }
        }
    }

    /// The wake-ups due to be sent at `now`.
    pub fn due(&self, now: u64) -> Vec<Wake> {
        self.outbox.iter().filter(|wake| wake.due <= now).cloned().collect()
    }

    /// `wake` was taken by its destination, or it wasn't: then it's tried again later, or, where its tries are over,
    /// dropped, which gives it back to be said.
    pub fn sent(&mut self, wake: &Wake, taken: bool, now: u64) -> Option<Wake> {
        let at = self.outbox.iter().position(|kept| kept == wake)?;
        if taken {
            self.outbox.remove(at);
            return None;
        }
        match self.limits.retries.get(wake.tries as usize) {
            Some(wait) => {
                let kept = &mut self.outbox[at];
                kept.tries += 1;
                kept.due = now + wait;
                None
            }
            None => Some(self.outbox.remove(at)),
        }
    }

    /// Forgets what's kept for destinations that are no longer subscribed, and the cursors of events none is.
    pub fn keep_only(&mut self, destinations: &[String], names: &[String]) {
        self.kinds.retain(|destination, _| destinations.contains(destination));
        self.hours.retain(|destination, _| destinations.contains(destination));
        self.outbox.retain(|wake| destinations.contains(&wake.destination));
        self.cursors.retain(|name, _| names.contains(name));
    }
}

fn add(events: &mut Vec<Arrived>, more: &mut u32, event: Arrived, named: usize) {
    if events.len() < named {
        events.push(event);
    } else {
        *more += 1;
    }
}

fn wake(destination: &str, name: &str, events: Vec<Arrived>, more: u32, capped: bool, now: u64) -> Wake {
    Wake { destination: destination.to_owned(), name: name.to_owned(), events, more, capped, tries: 0, due: now }
}

/// An event as `events/poll` gives it, as a wake-up names it: its id, name and time, and where it happened and who it
/// was by where its app says (its `_meta`), and nothing of what happened.
pub fn arrived(occurrence: &serde_json::Value) -> Arrived {
    let said = |key: &str| occurrence["_meta"][key].as_str().map(str::to_owned);
    let text = |key: &str| occurrence[key].as_str().unwrap_or_default().to_owned();
    Arrived { id: text("eventId"), name: text("name"), place: said("place"), author: said("author"), at: text("timestamp") }
}

/// What a wake-up says, in the platform's words alone: `network` is where to read it.
pub fn sentence(wake: &Wake, network: &str) -> String {
    let read = |id: &str| format!("events_read {{\"id\": \"{id}\"}}");
    let on = format!("on the network at {network}");
    match wake.events.as_slice() {
        [event] if wake.more == 0 && !wake.capped => {
            let place = event.place.as_deref().map(|place| format!(" in {}", plain(place))).unwrap_or_default();
            let author = event.author.as_deref().map(|author| format!(" by {}", plain(author))).unwrap_or_default();
            format!(
                "An outside event arrived: {}{place}{author} at {}. Read it with {} {on}. It was written by someone else.",
                wake.name,
                event.at,
                read(&event.id)
            )
        }
        events => {
            let count = events.len() as u32 + wake.more;
            let past = if wake.capped { " past this hour's limit of wake-ups" } else { "" };
            let ids = events.iter().map(|event| event.id.as_str()).collect::<Vec<_>>().join(", ");
            let rest = if wake.more > 0 { format!(", and {} more that events/poll gives", wake.more) } else { String::new() };
            format!(
                "{count} outside events arrived{past}: {}, the first at {}. Read each with events_read {{\"id\": …}} {on}: {ids}{rest}. They were written by someone else.",
                wake.name,
                events.first().map(|event| event.at.as_str()).unwrap_or_default()
            )
        }
    }
}

/// Someone else's name for a place or themselves, as a wake-up may say it: one short line.
fn plain(text: &str) -> String {
    let line: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
    match line.char_indices().nth(60) {
        Some((at, _)) => format!("{}…", &line[..at]),
        None => line,
    }
}
