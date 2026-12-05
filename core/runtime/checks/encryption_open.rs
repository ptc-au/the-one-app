//! Stateright model check for encrypted artifact opening (`core/runtime/src/serve/encryption.rs`):
//! verifies `open_step` and `unopened_refusal` across all combinations of owner kind, caller identity,
//! signed call presence, online key-holding devices (0..=2), and nondeterministic edge/device outcomes.
//!
//! Run: `cargo test -p runtime --test encryption_open`
use runtime::serve::encryption::{OpenContext, OpenEvent, OpenState, open_step, unopened_refusal};
use stateright::{Checker, Model, Property};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct State {
    ctx: OpenContext,
    phase: OpenState,
    edge_calls: u8,
    device_calls: u8,
    last_edge_holds_slot: bool,
}

struct OpenModel;

impl Model for OpenModel {
    type State = State;
    type Action = OpenEvent;

    fn init_states(&self) -> Vec<Self::State> {
        let mut states = Vec::new();
        for is_user_owner in [false, true] {
            for is_own_call in [false, true] {
                for has_signed_call in [false, true] {
                    for holders in 0..=2 {
                        states.push(State {
                            ctx: OpenContext { is_user_owner, is_own_call, has_signed_call, holders },
                            phase: OpenState::TryEdge,
                            edge_calls: 0,
                            device_calls: 0,
                            last_edge_holds_slot: false,
                        });
                    }
                }
            }
        }
        states
    }

    fn actions(&self, state: &Self::State, actions: &mut Vec<Self::Action>) {
        match state.phase {
            OpenState::TryEdge | OpenState::RetryEdge => {
                actions.push(OpenEvent::EdgeOk);
                actions.push(OpenEvent::EdgeNone { edge_holds_slot: false });
                actions.push(OpenEvent::EdgeNone { edge_holds_slot: true });
            }
            OpenState::AskDevice { .. } => {
                actions.push(OpenEvent::DeviceHanded);
                actions.push(OpenEvent::DeviceNoHand);
            }
            OpenState::Opened | OpenState::Refused { .. } => {}
        }
    }

    fn next_state(&self, state: &Self::State, action: Self::Action) -> Option<Self::State> {
        let mut next = state.clone();
        match action {
            OpenEvent::EdgeOk => next.edge_calls += 1,
            OpenEvent::EdgeNone { edge_holds_slot } => {
                next.edge_calls += 1;
                next.last_edge_holds_slot = edge_holds_slot;
            }
            OpenEvent::DeviceHanded | OpenEvent::DeviceNoHand => {
                next.device_calls += 1;
            }
        }
        next.phase = open_step(&state.phase, &state.ctx, action);
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("at most 2 edge calls (initial + 1 retry)", |_m, s: &State| s.edge_calls <= 2),
            Property::always("never asks a device for non-user owners or unsigned calls", |_m, s: &State| {
                if !s.ctx.is_user_owner || !s.ctx.has_signed_call || s.ctx.holders == 0 {
                    s.device_calls == 0 && !matches!(s.phase, OpenState::AskDevice { .. })
                } else {
                    true
                }
            }),
            Property::always("asks each holder device at most once", |_m, s: &State| {
                (s.device_calls as usize) <= s.ctx.holders
            }),
            Property::always("refusal reason matches One Core encryption.ex", |_m, s: &State| {
                if let OpenState::Refused { reason } = s.phase {
                    let expected = if !s.last_edge_holds_slot && s.ctx.is_own_call {
                        "KEY_NOT_SET_UP"
                    } else {
                        "NO_SERVER_OPENS_KEY"
                    };
                    reason == expected
                } else {
                    true
                }
            }),
        ]
    }
}

#[test]
fn model_check_open_encrypted() {
    let checker = OpenModel.checker().spawn_bfs().join();
    checker.assert_properties();
    assert!(
        checker.unique_state_count() > 50,
        "expected non-trivial state space, got {}",
        checker.unique_state_count()
    );
}

#[test]
fn refusal_wording_matches_one_core_encryption_ex() {
    // 1. Own key not set up -> KEY_NOT_SET_UP with exact two-paragraph text.
    let (reason, msg) = unopened_refusal("users/alice/made/vault/items", "users/alice", Some("users/alice"), false);
    assert_eq!(reason, "KEY_NOT_SET_UP");
    assert_eq!(
        msg,
        "Your key isn't set up yet.\n\nusers/alice/made/vault/items is encrypted, and the network's edge doesn't hold alice's key for it yet. A device of yours that holds your key hands it over by itself while its app is open, and so does your passkey, on the network's sign-in page: sign-in_unlock_with_passkey gives the link to open."
    );

    // 2. Someone else's key not set up -> NO_SERVER_OPENS_KEY.
    let (reason, msg) = unopened_refusal("users/alice/made/vault/items", "users/alice", Some("users/bob"), false);
    assert_eq!(reason, "NO_SERVER_OPENS_KEY");
    assert_eq!(
        msg,
        "users/alice/made/vault/items is encrypted, and the network's edge doesn't hold alice's key for it yet."
    );

    // 3. Network key not set up -> "the network's".
    let (reason, msg) = unopened_refusal("network/made/vault/items", "network", Some("users/owner"), false);
    assert_eq!(reason, "NO_SERVER_OPENS_KEY");
    assert_eq!(
        msg,
        "network/made/vault/items is encrypted, and the network's edge doesn't hold the network's key for it yet."
    );

    // 4. Group key not set up -> "fam's".
    let (reason, msg) = unopened_refusal("groups/fam/made/vault/items", "groups/fam", Some("users/alice"), false);
    assert_eq!(reason, "NO_SERVER_OPENS_KEY");
    assert_eq!(
        msg,
        "groups/fam/made/vault/items is encrypted, and the network's edge doesn't hold fam's key for it yet."
    );

    // 5. Edge holds slot, didn't hand it for this call -> NO_SERVER_OPENS_KEY with exact text.
    let (reason, msg) = unopened_refusal("users/alice/made/vault/items", "users/alice", Some("users/alice"), true);
    assert_eq!(reason, "NO_SERVER_OPENS_KEY");
    assert_eq!(
        msg,
        "users/alice/made/vault/items is encrypted, and the network's edge didn't hand its keys to this server for this call. It hands them for a call of alice's, or a job they allowed while they're away."
    );
}
