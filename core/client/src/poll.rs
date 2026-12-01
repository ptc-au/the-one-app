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

/// What a device that waits `interval` between asks does with an answer: whether the edge agreed and what it said, or
/// none, as where a phone was offline for a moment, which it asks again.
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
        // Still waiting, or an answer that isn't one, which is asked again.
        _ => Heard::Again(interval),
    }
}
