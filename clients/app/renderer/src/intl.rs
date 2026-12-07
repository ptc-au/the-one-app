//! What the sandbox's `Intl` (intl.js) asks the host for: time zones. `jiff` has the tz database.

use rquickjs::prelude::Func;
use rquickjs::{Ctx, Exception, Object, Result};

/// Adds the time zone functions intl.js is made from to `globalThis.__intl`.
pub fn init(ctx: &Ctx, time_zone: &str) -> Result<()> {
    let intl = Object::new(ctx.clone())?;
    // A time zone's name as `Intl` says it, or a RangeError for one that isn't.
    intl.set("zone", Func::from(|ctx: Ctx, name: String| zone(&ctx, &name).map(|zone| zone_name(&zone))))?;
    // The seconds a time zone is ahead of UTC at `ms`, milliseconds since 1970.
    intl.set("offset", Func::from(|ctx: Ctx, name: String, ms: f64| {
        let at = jiff::Timestamp::from_millisecond(ms as i64).map_err(|error| Exception::throw_range(&ctx, &error.to_string()))?;
        Ok::<_, rquickjs::Error>(zone(&ctx, &name)?.to_offset(at).seconds())
    }))?;
    intl.set("hostTimeZone", jiff::tz::TimeZone::get(time_zone).map_or_else(|_| "UTC".into(), |zone| zone_name(&zone)))?;
    ctx.globals().set("__intl", intl)
}

/// The host's time zone, by its IANA name.
pub fn host_time_zone() -> String {
    iana_time_zone::get_timezone().ok().filter(|name| jiff::tz::TimeZone::get(name).is_ok()).unwrap_or_else(|| "UTC".into())
}

/// A time zone's name as ECMA-402 gives it: its IANA name, where UTC's is `UTC`, not one of its links (`Etc/UTC`).
fn zone_name(zone: &jiff::tz::TimeZone) -> String {
    match zone.iana_name() {
        Some("Etc/UTC" | "Etc/GMT" | "GMT" | "Etc/UCT" | "UCT" | "Etc/Universal" | "Universal" | "Etc/Zulu" | "Zulu") | None => "UTC".into(),
        Some(name) => name.into(),
    }
}

fn zone(ctx: &Ctx, name: &str) -> Result<jiff::tz::TimeZone> {
    if name.eq_ignore_ascii_case("utc") {
        return Ok(jiff::tz::TimeZone::UTC);
    }
    jiff::tz::TimeZone::get(name).map_err(|_| Exception::throw_range(ctx, &format!("Invalid time zone specified: {name}")))
}
