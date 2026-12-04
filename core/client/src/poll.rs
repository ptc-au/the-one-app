// @pure
//! What a device showing a code does with each answer its network's edge gives it as it waits to be let in, as a
//! plain step function (`DeviceAuthorization::wait_for_approval` asks; `checks/poll.rs` runs it in every interleaving a network
//! could give it).
use std::time::Duration;

use serde_json::Value;

use crate::NotApproved;

/// What a device showing a code does next, as it hears the answer to one ask of its token endpoint
/// (`DeviceAuthorization::wait_for_approval`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Heard {
    /// Asks again after this long.
    Again(Duration),
    /// Its code ended: approved, or why not. Either way it asks next whether it's in (`Client::admit`).
    Answered(Result<(), NotApproved>),
}

/// The longest a device waits between asks while its code is still pending: RFC 8628 §3.5 has a device wait at least the
/// `interval` the edge gave and lets it wait longer, as a code left for its half hour is asked about 15 times, not 360.
const PENDING_AT_MOST: Duration = Duration::from_secs(5 * 60);

/// What a device that waits `interval` between asks does with an answer: whether the edge agreed and what it said, or
/// none, as where a phone was offline for a moment, which it asks again. A code still pending is asked about half again
/// as late each time, up to `PENDING_AT_MOST`, so a person who approves within a minute is let in within seconds and
/// one who leaves it waiting costs the edge little.
pub fn heard(interval: Duration, answer: Option<(bool, &Value)>) -> Heard {
    let Some((given, response)) = answer else { return Heard::Again(interval) };
    match response["error"].as_str() {
        _ if given => Heard::Answered(Ok(())),
        Some("slow_down") => Heard::Again(interval + Duration::from_secs(5)),
        Some("access_denied") => Heard::Answered(Err(NotApproved::Denied)),
        // A code the network has forgotten has ended, as the sign-in page says of one (`unknown`): a code is forgotten once
        // an ask is answered with how it ended, so asking again, as after an answer that was lost, finds none. A device
        // that is told so asks whether it's in (`admit`), which says if it was approved, as it does for any end.
        Some("expired_token" | "invalid_grant") => Heard::Answered(Err(NotApproved::Expired)),
        Some("authorization_pending") => Heard::Again((interval + interval / 2).clamp(interval, PENDING_AT_MOST.max(interval))),
        // An answer that isn't one, which is asked again.
        _ => Heard::Again(interval),
    }
}
