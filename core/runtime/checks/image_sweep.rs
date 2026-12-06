//! The container images the network's bucket keeps, swept as apps are deployed, checked in every interleaving:
//! `cargo test -p runtime --test image_sweep`.
//!
//! Servers deploy apps as `Server::go_live` does: keep the app's image (the archive, then the `built` record that names
//! it, both skipped where the record is there and its archive too), list the app over what it was listed as, and then sweep
//! (`sweep::unused`): read the bucket and the listings, and later remove the images the app's earlier code was
//! published as that no listing uses. The outside world is the opponent: servers deploy and sweep at the same time, one
//! may stop at any step, and an app may be deployed again with an image kept earlier (a rollback). The one race the
//! bucket's own calls can't close is stated as a property of its own: a sweep that read an image as unused removes it
//! after another server listed an app as it, which is a rollback to the code a deploy just replaced, or a second app
//! published as the same image. That app's container says so on its first start (`containers/built/<hash>` is absent), and
//! a deploy again puts it back. In every run:
//! - an image a listed app uses is in the bucket, unless a sweep raced as above;
//! - an image kept and not yet listed is never removed by a sweep, unless it raced as above, which is why a sweep takes
//!   only an earlier code's: another server's image kept for a new deploy is in no earlier code;
//! and an image no app uses any more goes: a state is reached with the bucket holding the listed apps' images and no
//! other.

use runtime::serve::sweep::unused;
use stateright::{Checker, Model, Property};
use std::collections::{BTreeMap, BTreeSet};

/// An image, by its hash (which names its archive too, as the image ID does in the bucket).
type H = u8;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Doing {
    Idle,
    /// Deploying `app` as `hash`, at a step: 0 to keep its archive, 1 to write its record, 2 to list it.
    Deploying { app: usize, hash: H, step: u8, read: Option<H> },
    /// Read the bucket as it was, the hashes the listings used and the one the app was listed as, and removes next.
    Swept { earlier: Option<H>, built: BTreeMap<H, H>, used: BTreeSet<H> },
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct World {
    /// The hash each app is listed as.
    listed: Vec<Option<H>>,
    built: BTreeMap<H, H>,
    archives: BTreeSet<H>,
    servers: Vec<Doing>,
    deploys: u8,
    stops: u8,
    /// An app was listed as an image a sweep that read before had marked to go.
    raced: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Act {
    Deploy(usize, usize, H),
    Step(usize),
    Stop(usize),
}

struct Sweeps {
    apps: usize,
    servers: usize,
    images: Vec<H>,
    deploys: u8,
    stops: u8,
}

impl Model for Sweeps {
    type State = World;
    type Action = Act;

    fn init_states(&self) -> Vec<World> {
        vec![World {
            listed: vec![None; self.apps],
            built: BTreeMap::new(),
            archives: BTreeSet::new(),
            servers: vec![Doing::Idle; self.servers],
            deploys: self.deploys,
            stops: self.stops,
            raced: false,
        }]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Act>) {
        for (s, doing) in w.servers.iter().enumerate() {
            match doing {
                Doing::Idle => {
                    if w.deploys > 0 {
                        for app in 0..self.apps {
                            actions.extend(self.images.iter().map(|&h| Act::Deploy(s, app, h)));
                        }
                    }
                }
                _ => actions.push(Act::Step(s)),
            }
            if w.stops > 0 && *doing != Doing::Idle {
                actions.push(Act::Stop(s));
            }
        }
    }

    fn next_state(&self, w: &World, act: Act) -> Option<World> {
        let mut w = w.clone();
        match act {
            Act::Deploy(s, app, hash) => {
                w.deploys -= 1;
                w.servers[s] = Doing::Deploying { app, hash, step: 0, read: w.listed[app] };
            }
            Act::Stop(s) => {
                w.stops -= 1;
                w.servers[s] = Doing::Idle;
            }
            Act::Step(s) => match w.servers[s].clone() {
                Doing::Swept { earlier, built, used } => {
                    let earlier = earlier.iter().map(|h| h.to_string()).collect();
                    let gone = unused(
                        &earlier,
                        &built.iter().map(|(h, i)| (h.to_string(), i.to_string())).collect(),
                        &used.iter().map(|h| h.to_string()).collect(),
                    );
                    for hash in gone.built {
                        let hash: H = hash.parse().unwrap();
                        // Removed while another listed it, or has kept it to list.
                        w.raced |= w.listed.contains(&Some(hash))
                            || w.servers.iter().any(|d| matches!(d, Doing::Deploying { app, hash: h, step: 1 | 2, read } if *h == hash && w.listed[*app] == *read));
                        w.built.remove(&hash);
                    }
                    for id in gone.archives {
                        w.archives.remove(&id.parse().unwrap());
                    }
                    w.servers[s] = Doing::Idle;
                }
                Doing::Deploying { app, hash, step, read } => {
                    w.servers[s] = match step {
                        // Where the record is there, the image is kept already.
                        0 if w.built.get(&hash).is_some_and(|id| w.archives.contains(id)) => Doing::Deploying { app, hash, step: 2, read },
                        0 => {
                            w.archives.insert(hash);
                            Doing::Deploying { app, hash, step: 1, read }
                        }
                        1 => {
                            w.built.insert(hash, hash);
                            Doing::Deploying { app, hash, step: 2, read }
                        }
                        // The listing is written over the one this read, and refused where it changed.
                        _ if w.listed[app] != read => Doing::Idle,
                        _ => {
                            let earlier = w.listed[app].replace(hash);
                            let used = w.listed.iter().flatten().copied().collect();
                            Doing::Swept { earlier, built: w.built.clone(), used }
                        }
                    };
                }
                Doing::Idle => return None,
            },
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("an image a listed app uses is in the bucket", |_, w: &World| {
                w.raced || w.listed.iter().flatten().all(|h| w.built.contains_key(h) && w.archives.contains(h))
            }),
            Property::always("an image kept and not listed yet is in the bucket", |_, w: &World| {
                w.raced
                    || w.servers.iter().all(|d| match d {
                        // One that will be refused (the app was listed meanwhile) leaves what it kept, which a deploy of it keeps again.
                        Doing::Deploying { app, hash, step: 2, read } if w.listed[*app] == *read => w.built.contains_key(hash) && w.archives.contains(hash),
                        _ => true,
                    })
            }),
            Property::sometimes("the bucket holds the listed apps' images and no other", |_, w: &World| {
                let used: BTreeSet<H> = w.listed.iter().flatten().copied().collect();
                w.servers.iter().all(|d| *d == Doing::Idle)
                    && !w.raced
                    && w.built.keys().copied().collect::<BTreeSet<_>>() == used
                    && w.archives == used
            }),
        ]
    }
}

fn check(name: &str, model: Sweeps) {
    let started = std::time::Instant::now();
    let checker = model.checker().threads(4).spawn_bfs().join();
    println!("{name}: {} states in {:?}", checker.unique_state_count(), started.elapsed());
    checker.assert_properties();
}

/// One app deployed three times, by two servers sweeping as they go.
#[test]
fn one_app_deployed_again() {
    check("one app", Sweeps { apps: 1, servers: 2, images: vec![1, 2, 3], deploys: 3, stops: 1 });
}

/// Two apps, which may be published as the same image.
#[test]
fn two_apps() {
    check("two apps", Sweeps { apps: 2, servers: 2, images: vec![1, 2], deploys: 4, stops: 1 });
}

#[path = "../../../tooling/explore/pure.rs"]
mod pure;

/// The decision does no I/O of its own, so a check can make every call for it.
#[test]
fn sweep_decides_with_no_io() {
    let found = pure::impure(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/serve"));
    assert!(found.is_empty(), "a pure module reaches the world:\n{}", found.join("\n"));
}
