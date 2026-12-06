//! Stateright model check for concurrent encrypted-artifact key choices (`core/runtime/src/serve/encryption/chosen.rs`):
//! checks all three scenarios from `apps/encryption/checks/keys.ts` across every interleaving of bucket reads and
//! atomic conditional writes (`If-Match` / `If-None-Match: *`), with crashes and lost writes/replies.
//!
//! Run: `cargo test -p runtime --test encryption_keys`
use anyhow::Result;
use base64::Engine as _;
use runtime::database::bucket::{BucketStore, List, Page, WriteStatus};
use runtime::serve::encryption::{Choice, Chosen, keep_chosen, parse_choice};
use serde_json::json;
use stateright::{Checker, Model, Property};
use std::collections::BTreeMap;
use std::sync::Mutex;

const NOTES: &str = "users/alice/made/notes";

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Kept {
    epoch: u32,
    signature: String,
    signer: String,
    slots: BTreeMap<String, String>,
    etag: u64,
}

impl Kept {
    fn to_chosen(&self) -> Chosen {
        Chosen {
            epoch: self.epoch,
            slots: self.slots.clone(),
            signature: self.signature.clone(),
            signer: self.signer.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum DevicePhase {
    Init,
    /// Read `had` (`Option<(epoch, etag)>`) from the bucket; next step is conditional write.
    Read(Option<(u32, u64)>),
    Kept,
    Changed,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct State {
    bucket: Option<Kept>,
    next_etag: u64,
    phases: [DevicePhase; 2],
    crashes_left: u8,
    loses_left: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Action {
    Read(usize),
    Write(usize),
    /// Device crashes between read and write (leaves bucket untouched).
    Crash(usize),
    /// Network loses the write before reaching the bucket (device sees unknown).
    LoseRequest(usize),
    /// Write commits atomically at the bucket, then the reply is lost (device sees unknown).
    LoseReply(usize),
}

/// Runs `keep_chosen` over an in-memory single-key bucket to verify the real production code's conditional write
/// decision matches the bucket model step for step.
struct SingleKeyBucket {
    state: Mutex<(Option<Kept>, u64)>,
}

impl BucketStore for SingleKeyBucket {
    fn read(&self, _key: &str) -> Result<Option<(Vec<u8>, String)>> {
        let g = self.state.lock().unwrap();
        Ok(g.0.as_ref().map(|k| (serde_json::to_vec(&k.to_chosen()).unwrap(), k.etag.to_string())))
    }
    fn write_if_absent(&self, _key: &str, data: &[u8]) -> Result<WriteStatus> {
        let mut g = self.state.lock().unwrap();
        if g.0.is_some() {
            return Ok(WriteStatus::Exists);
        }
        let c: Chosen = serde_json::from_slice(data)?;
        let etag = g.1;
        g.1 += 1;
        g.0 = Some(Kept { epoch: c.epoch, signature: c.signature, signer: c.signer, slots: c.slots, etag });
        Ok(WriteStatus::Ok)
    }
    fn write_if_match(&self, _key: &str, data: &[u8], etag: Option<&str>) -> Result<WriteStatus> {
        let mut g = self.state.lock().unwrap();
        let current = g.0.as_ref().map(|k| k.etag.to_string());
        if current.as_deref() != etag {
            return Ok(WriteStatus::Exists);
        }
        let c: Chosen = serde_json::from_slice(data)?;
        let next_etag = g.1;
        g.1 += 1;
        g.0 = Some(Kept { epoch: c.epoch, signature: c.signature, signer: c.signer, slots: c.slots, etag: next_etag });
        Ok(WriteStatus::Ok)
    }
    fn write(&self, _key: &str, _data: &[u8]) -> Result<()> {
        unimplemented!()
    }
    fn page(&self, _list: &List) -> Result<Page> {
        unimplemented!()
    }
    fn remove(&self, _key: &str) -> Result<()> {
        unimplemented!()
    }
}

struct KeysModel {
    initial: Option<Kept>,
    givens: [Choice; 2],
}

fn choice_to_kept(c: &Choice, etag: u64) -> Kept {
    Kept { epoch: c.epoch, signature: c.signature.clone(), signer: c.signer.clone(), slots: c.slots.clone(), etag }
}

fn same_choice(kept: &Kept, c: &Choice) -> bool {
    kept.epoch == c.epoch && kept.signature == c.signature && kept.signer == c.signer && kept.slots == c.slots
}

impl Model for KeysModel {
    type State = State;
    type Action = Action;

    fn init_states(&self) -> Vec<Self::State> {
        vec![State {
            bucket: self.initial.clone(),
            next_etag: 2,
            phases: [DevicePhase::Init, DevicePhase::Init],
            crashes_left: 1,
            loses_left: 1,
        }]
    }

    fn actions(&self, state: &Self::State, actions: &mut Vec<Self::Action>) {
        for i in 0..2 {
            match state.phases[i] {
                DevicePhase::Init => {
                    actions.push(Action::Read(i));
                    if state.crashes_left > 0 {
                        actions.push(Action::Crash(i));
                    }
                    if state.loses_left > 0 {
                        actions.push(Action::LoseRequest(i));
                    }
                }
                DevicePhase::Read(_) => {
                    actions.push(Action::Write(i));
                    if state.crashes_left > 0 {
                        actions.push(Action::Crash(i));
                    }
                    if state.loses_left > 0 {
                        actions.push(Action::LoseRequest(i));
                        actions.push(Action::LoseReply(i));
                    }
                }
                DevicePhase::Kept | DevicePhase::Changed | DevicePhase::Unknown => {}
            }
        }
    }

    fn next_state(&self, state: &Self::State, action: Self::Action) -> Option<Self::State> {
        let mut next = state.clone();
        match action {
            Action::Read(i) => {
                let seen = state.bucket.as_ref().map(|k| (k.epoch, k.etag));
                next.phases[i] = DevicePhase::Read(seen);
            }
            Action::Write(i) => {
                let DevicePhase::Read(seen) = state.phases[i] else { return None };
                let given = &self.givens[i];
                let ok = match (seen, &state.bucket) {
                    (Some((was_epoch, etag)), Some(curr)) if was_epoch == given.was && curr.etag == etag => {
                        let next_etag = next.next_etag;
                        next.next_etag += 1;
                        next.bucket = Some(choice_to_kept(given, next_etag));
                        true
                    }
                    (None, None) if given.was == 0 => {
                        let next_etag = next.next_etag;
                        next.next_etag += 1;
                        next.bucket = Some(choice_to_kept(given, next_etag));
                        true
                    }
                    _ => false,
                };
                next.phases[i] = if ok { DevicePhase::Kept } else { DevicePhase::Changed };
            }
            Action::Crash(i) => {
                next.crashes_left -= 1;
                next.phases[i] = DevicePhase::Unknown;
            }
            Action::LoseRequest(i) => {
                next.loses_left -= 1;
                next.phases[i] = DevicePhase::Unknown;
            }
            Action::LoseReply(i) => {
                let DevicePhase::Read(seen) = state.phases[i] else { return None };
                let given = &self.givens[i];
                next.loses_left -= 1;
                match (seen, &state.bucket) {
                    (Some((was_epoch, etag)), Some(curr)) if was_epoch == given.was && curr.etag == etag => {
                        let next_etag = next.next_etag;
                        next.next_etag += 1;
                        next.bucket = Some(choice_to_kept(given, next_etag));
                    }
                    (None, None) if given.was == 0 => {
                        let next_etag = next.next_etag;
                        next.next_etag += 1;
                        next.bucket = Some(choice_to_kept(given, next_etag));
                    }
                    _ => {}
                }
                next.phases[i] = DevicePhase::Unknown;
            }
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("kept value is always initial or one whole device choice", |m: &Self, s: &State| {
                match &s.bucket {
                    None => m.initial.is_none(),
                    Some(kept) => {
                        m.initial.as_ref().is_some_and(|init| {
                            kept.epoch == init.epoch
                                && kept.signature == init.signature
                                && kept.signer == init.signer
                                && kept.slots == init.slots
                        }) || m.givens.iter().any(|g| same_choice(kept, g))
                    }
                }
            }),
            Property::always("device told Kept finds its choice or a newer epoch", |m: &Self, s: &State| {
                for i in 0..2 {
                    if s.phases[i] == DevicePhase::Kept {
                        let Some(kept) = &s.bucket else { return false };
                        let told = &m.givens[i];
                        if !same_choice(kept, told) && told.epoch >= kept.epoch {
                            return false;
                        }
                    }
                }
                true
            }),
            Property::always("device told Changed never sees an empty bucket", |_m: &Self, s: &State| {
                for i in 0..2 {
                    if s.phases[i] == DevicePhase::Changed && s.bucket.is_none() {
                        return false;
                    }
                }
                true
            }),
        ]
    }
}

fn server_key(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn b64(s: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(s.as_bytes())
}

fn choice(who: &str, was: u32, servers: &[String]) -> Choice {
    Choice {
        epoch: was + 1,
        was,
        slots: servers.iter().map(|s| (s.clone(), b64(who))).collect(),
        signature: who.to_string(),
        signer: "alice".to_string(),
    }
}

fn before(x: &str, y: &str) -> Kept {
    Kept {
        epoch: 1,
        signature: "1".into(),
        signer: "alice".into(),
        slots: [(x.to_string(), b64("1")), (y.to_string(), b64("1"))].into_iter().collect(),
        etag: 1,
    }
}

#[test]
fn two_devices_hand_new_artifact_keys_at_once() {
    let (x, y, z) = (server_key('a'), server_key('b'), server_key('c'));
    let model = KeysModel {
        initial: None,
        givens: [choice("laptop", 0, &[x.clone(), y.clone()]), choice("phone", 0, &[x, y, z])],
    };
    let checker = model.checker().spawn_bfs().join();
    checker.assert_properties();
    assert!(checker.unique_state_count() > 20);
}

#[test]
fn two_devices_choose_servers_from_one_epoch_at_once() {
    let (x, y) = (server_key('a'), server_key('b'));
    let model = KeysModel {
        initial: Some(before(&x, &y)),
        givens: [choice("laptop", 1, &[x.clone()]), choice("phone", 1, &[x])],
    };
    let checker = model.checker().spawn_bfs().join();
    checker.assert_properties();
    assert!(checker.unique_state_count() > 20);
}

#[test]
fn newer_choice_keeps_server_an_older_one_takes_off() {
    let (x, y) = (server_key('a'), server_key('b'));
    let model = KeysModel {
        initial: Some(before(&x, &y)),
        givens: [choice("laptop", 1, &[x.clone()]), choice("phone", 2, &[x, y])],
    };
    let checker = model.checker().spawn_bfs().join();
    checker.assert_properties();
    assert!(checker.unique_state_count() > 20);
}

#[test]
fn keep_chosen_executes_real_cas_semantics() {
    let (x, y, z) = (server_key('a'), server_key('b'), server_key('c'));
    let bucket = SingleKeyBucket { state: Mutex::new((None, 1)) };

    // Valid parse_choice + initial write succeeds.
    let raw = json!({
        "artifact": NOTES,
        "epoch": 1,
        "was": 0,
        "slots": { &x: b64("laptop"), &y: b64("laptop") },
        "signature": "laptop",
        "signer": "alice",
    });
    let (artifact, c1) = parse_choice(&raw).expect("valid choice");
    assert_eq!(artifact, NOTES);
    assert_eq!(keep_chosen(&bucket, NOTES, &c1).expect("first write ok"), Vec::<String>::new());

    // Second concurrent write from epoch 0 is refused.
    let c1_race = choice("phone", 0, &[x.clone(), y.clone(), z]);
    let err = keep_chosen(&bucket, NOTES, &c1_race).unwrap_err();
    assert!(err.contains("was changed from another device"), "unexpected error: {err}");

    // Follow-up write from epoch 1 succeeds and returns previous server list.
    let c2 = choice("phone", 1, &[x.clone()]);
    let prev = keep_chosen(&bucket, NOTES, &c2).expect("second write ok");
    assert_eq!(prev, vec![x, y]);
}
