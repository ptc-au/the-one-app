//! The network's core apps taken to the build its active server runs, checked in every interleaving:
//! `cargo test -p runtime --test core_apps`.
//!
//! Servers on builds of the core's commits each decide with `core_apps::behind`, as `Server::update_core_apps` does,
//! on the app's listing as they read it, and write over that listing only (the bucket's conditional write). Commits
//! are a line, each with the app's folder as it is at it; git's answers are that line's. The outside world is the
//! opponent: the edge makes any server active at any time (more than one may be running, as one made active doesn't
//! stop the last), a server may crash at any step and run again once made active, the bucket may lose a write or its
//! answer, and a person may deploy the app by hand from the newest commit, from another repo, or with no commit.
//! In every run:
//! - no server takes the app back to an older commit, or writes over one deployed from another repo;
//! - a commit is deployed by servers once, unless a person deployed between;
//! - once a server's run ends with nothing lost, the app is no older than its build, in commit or in folder.
use runtime::serve::core_apps::{Listed, behind};
use stateright::{Checker, Model, Property};

/// A commit of the core: its place in the line.
type C = u8;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Doing {
    Idle,
    /// Read the listing at `tag`, found the app behind and is building the build's commit.
    Building(u32),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Server {
    build: C,
    doing: Doing,
    /// The build its last run ended on with nothing lost, until it runs again or a person deploys.
    clean: Option<C>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct World {
    listed: Listed<C>,
    tag: u32,
    servers: Vec<Server>,
    moves: u8,
    crashes: u8,
    losses: u8,
    hand: u8,
    /// The commit servers last deployed, since a person's last deploy.
    deployed: Option<C>,
    went_back: bool,
    twice: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Act {
    /// The edge makes server `i` active, which runs it where it isn't running.
    Active(usize),
    Crash(usize),
    /// Server `i`'s conditional write: landing and answered, `lost` its call, or landing with its answer lost.
    Write(usize, Lost),
    Hand(Listed<C>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Lost {
    Nothing,
    Call,
    Answer,
}

struct CoreApps {
    /// The app's folder at each commit of the line.
    folders: Vec<u8>,
    builds: Vec<C>,
    moves: u8,
    crashes: u8,
    losses: u8,
    hand: u8,
}

impl CoreApps {
    fn newest(&self) -> C {
        (self.folders.len() - 1) as C
    }

    /// `behind` as git answers it on the line: a listed commit is newer where it's later, and its folder is the same
    /// where the line says so.
    fn behind(&self, listed: &Listed<C>, build: C) -> bool {
        behind(listed, &build, |was| (*was > build, self.folders[*was as usize] == self.folders[build as usize]))
    }
}

impl Model for CoreApps {
    type State = World;
    type Action = Act;

    fn init_states(&self) -> Vec<World> {
        vec![World {
            listed: Listed::Core(0),
            tag: 0,
            servers: self.builds.iter().map(|&build| Server { build, doing: Doing::Idle, clean: None }).collect(),
            moves: self.moves,
            crashes: self.crashes,
            losses: self.losses,
            hand: self.hand,
            deployed: None,
            went_back: false,
            twice: false,
        }]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Act>) {
        for (i, s) in w.servers.iter().enumerate() {
            match s.doing {
                Doing::Idle if w.moves > 0 => actions.push(Act::Active(i)),
                Doing::Building(_) => {
                    actions.push(Act::Write(i, Lost::Nothing));
                    if w.losses > 0 {
                        actions.extend([Act::Write(i, Lost::Call), Act::Write(i, Lost::Answer)]);
                    }
                }
                _ => {}
            }
            if w.crashes > 0 && s.doing != Doing::Idle {
                actions.push(Act::Crash(i));
            }
        }
        if w.hand > 0 {
            actions.extend([Act::Hand(Listed::Core(self.newest())), Act::Hand(Listed::Other), Act::Hand(Listed::NoCommit)]);
        }
    }

    fn next_state(&self, w: &World, act: Act) -> Option<World> {
        let mut w = w.clone();
        match act {
            Act::Active(i) => {
                w.moves -= 1;
                let s = &mut w.servers[i];
                s.clean = None;
                if self.behind(&w.listed, s.build) {
                    s.doing = Doing::Building(w.tag);
                } else {
                    s.clean = Some(s.build);
                }
            }
            Act::Crash(i) => {
                w.crashes -= 1;
                w.servers[i].doing = Doing::Idle;
            }
            Act::Write(i, lost) => {
                if lost != Lost::Nothing {
                    w.losses -= 1;
                }
                let Doing::Building(read) = w.servers[i].doing else { return None };
                let build = w.servers[i].build;
                w.servers[i].doing = Doing::Idle;
                let lands = read == w.tag && lost != Lost::Call;
                if lands {
                    match &w.listed {
                        Listed::Core(was) if *was > build => w.went_back = true,
                        Listed::Other => w.went_back = true,
                        _ => {}
                    }
                    w.twice |= w.deployed == Some(build);
                    w.deployed = Some(build);
                    w.listed = Listed::Core(build);
                    w.tag += 1;
                }
                // One refused for another's write leaves that one, whoever's it is.
                if lands && lost == Lost::Nothing {
                    w.servers[i].clean = Some(build);
                }
            }
            Act::Hand(listed) => {
                w.hand -= 1;
                w.listed = listed;
                w.tag += 1;
                w.deployed = None;
                w.servers.iter_mut().for_each(|s| s.clean = None);
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("no server takes the app back", |_, w: &World| !w.went_back),
            Property::always("a commit is deployed by servers once", |_, w: &World| !w.twice),
            Property::always("a clean run leaves the app no older than its build", |m: &CoreApps, w: &World| {
                w.servers.iter().filter_map(|s| s.clean).all(|build| match w.listed {
                    Listed::Core(c) => c >= build || m.folders[c as usize] == m.folders[build as usize],
                    Listed::Other => true,
                    Listed::Absent | Listed::NoCommit => false,
                })
            }),
            Property::sometimes("the newest build's app is deployed", |m: &CoreApps, w: &World| {
                w.listed == Listed::Core(*m.builds.iter().max().unwrap()) && w.deployed.is_some()
            }),
        ]
    }
}

fn check(name: &str, model: CoreApps) {
    let started = std::time::Instant::now();
    let checker = model.checker().threads(4).spawn_bfs().join();
    println!("{name}: {} states in {:?}", checker.unique_state_count(), started.elapsed());
    checker.assert_properties();
}

/// The app's folder changes at commit 2, so a build of 1 has nothing to take and one of 3 does.
const FOLDERS: [u8; 4] = [0, 0, 1, 1];

/// A rolling update: a server on the old build and one on the new, either active at any time, both running at once.
#[test]
fn old_and_new_builds() {
    check("old and new", CoreApps { folders: FOLDERS.to_vec(), builds: vec![1, 3], moves: 4, crashes: 1, losses: 1, hand: 0 });
}

/// Two servers on the same build, made active one after the other while the first still deploys.
#[test]
fn same_build_twice() {
    check("same build", CoreApps { folders: FOLDERS.to_vec(), builds: vec![3, 3], moves: 4, crashes: 1, losses: 1, hand: 0 });
}

/// A person deploying by hand, from the newest commit, another repo or with no commit, as servers on builds of 2
/// and 3 take theirs.
#[test]
fn person_deploys_meanwhile() {
    check("by hand", CoreApps { folders: FOLDERS.to_vec(), builds: vec![2, 3], moves: 3, crashes: 1, losses: 1, hand: 1 });
}

#[path = "../../../tooling/explore/pure.rs"]
mod pure;

/// The decision does no I/O of its own, so a check can make every call for it.
#[test]
fn core_apps_decide_with_no_io() {
    let found = pure::impure(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/serve"));
    assert!(found.is_empty(), "a pure module reaches the world:\n{}", found.join("\n"));
}
