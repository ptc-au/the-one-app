// @pure
//! Which of the network's bucket's container images an app's new code leaves unused, with no I/O: `Server::sweep_images`
//! reads the bucket and the listed apps and removes what this says, and `checks/image_sweep.rs` gives it every
//! interleaving of deploys and sweeps. The edge's deploy copies every `containers/<id>.tar` into Cloudflare's registry,
//! and a Worker takes at most 100 images, so an image that stays is one that counts. Only what an app's earlier code was
//! published as is ever removed: an image another server has kept for a deploy it hasn't listed yet is in no earlier
//! code, so no sweep takes it.
use std::collections::{BTreeMap, BTreeSet};

/// What to remove from the bucket.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Sweep {
    /// The hashes whose `containers/built/<hash>` goes.
    pub built: Vec<String>,
    /// The image IDs whose `containers/<id>.tar` goes: no `containers/built/<hash>` that stays names one.
    pub archives: Vec<String>,
}

/// `earlier` is the hashes an app's folders were published as before its new code, `built` each hash a
/// `containers/built/<hash>` keeps with the image ID it names, and `used` the hashes the listed apps' folders are
/// published as now, the new code's too.
pub fn unused(earlier: &BTreeSet<String>, built: &BTreeMap<String, String>, used: &BTreeSet<String>) -> Sweep {
    let goes = |hash: &String| earlier.contains(hash) && !used.contains(hash);
    let staying: BTreeSet<&String> = built.iter().filter(|(hash, _)| !goes(hash)).map(|(_, id)| id).collect();
    let (gone, ids): (Vec<_>, BTreeSet<_>) = built.iter().filter(|(hash, _)| goes(hash)).map(|(hash, id)| (hash.clone(), id)).unzip();
    Sweep { built: gone, archives: ids.into_iter().filter(|id| !staying.contains(id)).cloned().collect() }
}
