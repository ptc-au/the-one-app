// @pure
//! Placement of a database's lease across the network's servers (`OneCore.Placement`).
//! Pure decisions with no I/O: stale readiness views are safe because the log's entry number is the fencing token.

/// The servers that may hold a lease among `servers`, of which `ready` are ready, where it is now at `at`:
/// `[at]` while `at` is among `servers` and ready (so it doesn't move), else every ready server in `servers` order.
pub fn place(servers: &[String], ready: &[String], at: Option<&str>) -> Vec<String> {
    let takers: Vec<String> = servers.iter().filter(|s| ready.iter().any(|r| r == *s)).cloned().collect();
    if let Some(holder) = at
        && takers.iter().any(|s| s == holder)
    {
        return vec![holder.to_string()];
    }
    takers
}

/// Extends `ready` with `at` when `at` is `returning` (dropped relay connection or next build verifying takeover),
/// so a lease isn't yanked while the holder or its next build still answers.
pub fn kept(ready: &[String], returning: &[String], at: Option<&str>) -> Vec<String> {
    let mut out = ready.to_vec();
    if let Some(holder) = at
        && returning.iter().any(|r| r == holder)
        && !out.iter().any(|r| r == holder)
    {
        out.push(holder.to_string());
    }
    out
}

/// Narrows `ready` to the network's `active` server when it's ready; otherwise leaves `ready` unchanged.
pub fn active(ready: &[String], active_server: Option<&str>) -> Vec<String> {
    if let Some(a) = active_server
        && ready.iter().any(|r| r == a)
    {
        return vec![a.to_string()];
    }
    ready.to_vec()
}

/// Whether a server's presence says it's coming back by the same key (stopped or next build verifying).
pub fn is_returning(ready_reason: Option<&str>, update_status: Option<&str>) -> bool {
    ready_reason == Some("stopped") || update_status == Some("verifying")
}

/// Whether `holder` is not to keep the lease: another server is placed to take it, and `holder` is not.
pub fn yields(servers: &[String], ready: &[String], returning: &[String], holder: &str) -> bool {
    let pool = kept(ready, returning, Some(holder));
    let placed = place(servers, &pool, Some(holder));
    !placed.is_empty() && !placed.iter().any(|s| s == holder)
}
