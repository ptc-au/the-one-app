//! What runs on its own time on this server: each database's alarm (`ctx.storage.setAlarm`) as it's due, its
//! Actor's `alarm()` once, and each app's schedules (`schedule({ cron })`) at each time their cron names, once on
//! the network: a schedule's last time is marked in its app's `schedules` database as the call is made, which one
//! server at a time writes, so another, or this one started again, doesn't make it again.
use super::Server;
use crate::actor::ActorId;
use crate::database::bucket::Codec;
use crate::database::lease::Seen;
use crate::engine::ActorKey;
use chrono::{TimeZone, Utc};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// How long after an `alarm()` that threw it's tried again, as a Durable Object's is
/// (https://developers.cloudflare.com/durable-objects/api/alarms/#alarm).
const AGAIN: i64 = 10_000;

const SCHEDULED: &str = "create table if not exists scheduled (export text primary key, at integer not null)";

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

impl Server {
    /// Starts the timer, each second until the server stops. Lists deployed apps and alarm markers from the bucket
    /// once as this server becomes active (start or takeover), then tracks both in memory.
    pub fn start_timer(self: &Arc<Self>) {
        let me = Arc::downgrade(self);
        // `Server::start` just listed `network/deployed/`, so a standalone server (activation 1) already has them;
        // a server with edge presence starts at activation 0 and lists both once as it becomes active.
        let mut synced_listings = self.actors.activation();
        let mut synced_markers = 0u64;
        self.rt.spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(1));
            // Each schedule's time this server last looked at, so the database is asked once for each.
            let mut looked: HashMap<(String, String), i64> = HashMap::new();
            loop {
                tick.tick().await;
                let Some(me) = me.upgrade() else { return };
                if !me.actors.active() {
                    continue;
                }
                let activation = me.actors.activation();
                if synced_listings != activation {
                    match me.listings().await {
                        Ok(()) => synced_listings = activation,
                        Err(e) => eprintln!("the listings of the apps deployed: {e:#}"),
                    }
                }
                if synced_markers != activation {
                    let actors = me.actors.clone();
                    match tokio::task::spawn_blocking(move || actors.load_marked()).await {
                        Ok(Ok(())) => synced_markers = activation,
                        Ok(Err(e)) => eprintln!("the alarm markers in the bucket: {e:#}"),
                        Err(e) => eprintln!("the alarm markers in the bucket: {e}"),
                    }
                }
                let now = now();
                for (id, at) in me.actors.alarms() {
                    if at <= now {
                        me.ring(id, now);
                    }
                }
                me.schedules(now, &mut looked);
                me.core_schedules(now, &mut looked);
            }
        });
    }

    /// Runs `id`'s alarm where it's due: cleared first in its database, then its Actor's `alarm()`, as one server
    /// holds it. One already ringing here isn't rung again until it's done.
    fn ring(self: &Arc<Self>, id: ActorId, now: i64) {
        if !self.ringing.lock().unwrap().insert(id.clone()) {
            return;
        }
        // An Actor that runs on Workers has its alarm there (`core/edge/actor/actor.ts`): this server leaves it, and looks again later.
        if self.workers.read().unwrap().contains(&id.app) {
            self.actors.defer_marked(&id, now + AGAIN);
            self.ringing.lock().unwrap().remove(&id);
            return;
        }
        let me = self.clone();
        self.rt.spawn_blocking(move || {
            let class = me.served(&id.app).and_then(|s| s.described["app"]["database"].as_str().map(String::from));
            let codec = match me.codec_for_db(&id.app, &id.key, None) {
                Ok(codec) => codec,
                Err(why) => {
                    eprintln!("{}'s alarm for {} couldn't open its keys: {why}", id.app, id.key);
                    me.actors.defer_marked(&id, now + AGAIN);
                    me.ringing.lock().unwrap().remove(&id);
                    return;
                }
            };
            let rung = me.actors.alarm(&id, &codec, now, |_at| {
                // An app's events are kept by the edge (`events.rs`): an alarm left in the bucket for them rings for nothing.
                if id.key.starts_with("events/") {
                    return Ok(());
                }
                if id.app == "vault" {
                    return me.rt.block_on(me.vault_alarm(&id.key)).map_err(|why| anyhow::anyhow!(why));
                }
                let Some(class) = class else { return Ok(()) };
                let key = ActorKey { app: id.app.clone(), class, name: id.key.clone() };
                let (_task, answer) = me.node.message(key, "alarm", &json!([]), Some(&id.key));
                me.rt.block_on(answer).map(|_| ()).map_err(|why| anyhow::anyhow!(why))
            });
            if let Err(e) = rung {
                eprintln!("{}'s alarm for {}: {e:#}", id.app, id.key);
                let again = |tx: &mut crate::database::storage::SqlTx<'_>| match tx.get_alarm()? {
                    None => tx.set_alarm(Some(now + AGAIN)),
                    Some(_) => Ok(()),
                };
                if me.actors.call(&id, &codec, &[], Seen::Any, again).is_err() {
                    me.actors.defer_marked(&id, now + AGAIN);
                }
            }
            me.ringing.lock().unwrap().remove(&id);
        });
    }

    /// Calls each schedule whose cron names a time since it last ran, once, as housekeeping (`ctx.subject` null). A
    /// schedule first seen is marked, not called: as a cron trigger, it runs at the next time its cron names.
    fn schedules(self: &Arc<Self>, now: i64, looked: &mut HashMap<(String, String), i64>) {
        let Some(at) = Utc.timestamp_millis_opt(now).single() else { return };
        let apps: Vec<_> = self.apps.read().unwrap().values().cloned().collect();
        // One from the App Store has no one its schedules are for: it runs for whoever adds it, and the network's own
        // are no stranger's code's to reach (`library`).
        // An app whose Actors run on Workers has its schedules there (`core/edge/mcp/schedules.ts`), as its alarms are.
        let on_workers = self.workers.read().unwrap().clone();
        for app in apps.into_iter().filter(|app| !app.stored() && !on_workers.contains(&app.name)) {
            for trigger in
                app.described["triggers"].as_array().into_iter().flatten().filter(|t| t["kind"] == "schedule")
            {
                let export = trigger["export"].as_str().unwrap_or_default().to_string();
                let Ok(cron) = trigger["cron"].as_str().unwrap_or_default().parse::<croner::Cron>() else { continue };
                let Ok(due) = cron.find_previous_occurrence(&at, true) else { continue };
                let due = due.timestamp_millis();
                if looked.insert((app.name.clone(), export.clone()), due) == Some(due) {
                    continue;
                }
                let (me, name, permissions, owner, served) =
                    (self.clone(), app.name.clone(), trigger["permissions"].clone(), app.owner.clone(), app.clone());
                self.rt.spawn_blocking(move || {
                    let mark = |tx: &mut crate::database::storage::SqlTx<'_>| {
                        let rows = tx.exec("select at from scheduled where export = ?1", &[json!(export)], false)?;
                        let last = rows.first().and_then(|r| r["at"].as_i64());
                        if last.is_some_and(|last| last >= due) {
                            return Ok(false);
                        }
                        let set = "insert into scheduled (export, at) values (?1, ?2) on conflict (export) do update set at = excluded.at";
                        tx.exec(set, &[json!(export), json!(due)], false)?;
                        Ok(last.is_some())
                    };
                    let id = ActorId::new(name.clone(), "schedules");
                    match me.actors.call(&id, &Codec::Plain, &[SCHEDULED], Seen::Any, mark) {
                        Ok((true, _)) => {}
                        Ok((false, _)) | Err(crate::database::storage::StorageError::HeldBy(_)) => return,
                        Err(e) => return eprintln!("{name}'s schedule {export}: {e:?}"),
                    }
                    // One with `permissions` is housekeeping: once, as nobody. One without runs once, as the app's
                    // owner (the network, a group or a person), as the timer runs it for who it was deployed for.
                    let (subject, caller) = if permissions.is_null() {
                        (Some(owner), json!({ "kind": "housekeeping", "permissions": [] }))
                    } else {
                        (None, json!({ "kind": "housekeeping", "permissions": permissions }))
                    };
                    let args = Value::Object(Default::default());
                    // An untrusted app's code is in its own process, behind the wall, not the node's.
                    let answer = match &served.untrusted {
                        Some(process) => me.rt.block_on(process.call(&export, &args, subject.as_deref()).1),
                        None => me.rt.block_on(me.invoke(&name, &export, &args, subject.as_deref(), Some(&caller)).1),
                    };
                    if let Err(why) = answer {
                        eprintln!("{name}'s schedule {export}{}: {why}", subject.map(|s| format!(" for {s}")).unwrap_or_default());
                    }
                });
            }
        }
    }

    /// Runs One Core's own scheduled jobs (Encryption's 10-minute telemetry check and Soft Delete's daily expiry),
    /// deduplicated across servers in the same `schedules` database table used by app schedules.
    fn core_schedules(self: &Arc<Self>, now: i64, looked: &mut HashMap<(String, String), i64>) {
        let Some(at) = Utc.timestamp_millis_opt(now).single() else { return };
        let jobs = [
            ("encryption", "checkEvery10Minutes", "*/10 * * * *"),
            ("soft-delete", "daily", super::soft_delete::DAILY_CRON),
        ];
        for (name, export, expr) in jobs {
            let Ok(cron) = expr.parse::<croner::Cron>() else { continue };
            let Ok(due) = cron.find_previous_occurrence(&at, true) else { continue };
            let due = due.timestamp_millis();
            if looked.insert((name.to_string(), export.to_string()), due) == Some(due) {
                continue;
            }
            let me = self.clone();
            self.rt.spawn_blocking(move || {
                let mark = |tx: &mut crate::database::storage::SqlTx<'_>| {
                    let rows = tx.exec("select at from scheduled where export = ?1", &[json!(export)], false)?;
                    let last = rows.first().and_then(|r| r["at"].as_i64());
                    if last.is_some_and(|last| last >= due) {
                        return Ok(false);
                    }
                    let set =
                        "insert into scheduled (export, at) values (?1, ?2) on conflict (export) do update set at = excluded.at";
                    tx.exec(set, &[json!(export), json!(due)], false)?;
                    Ok(last.is_some())
                };
                let id = ActorId::new(name, "schedules");
                match me.actors.call(&id, &Codec::Plain, &[SCHEDULED], Seen::Any, mark) {
                    Ok((true, _)) => {}
                    Ok((false, _)) | Err(crate::database::storage::StorageError::HeldBy(_)) => return,
                    Err(e) => return eprintln!("{name}'s schedule {export}: {e:?}"),
                }
                let res = match name {
                    "encryption" => me.rt.block_on(me.encryption_checking("network", None)).map(|_| ()),
                    "soft-delete" => me.rt.block_on(me.soft_delete_expire_all()),
                    _ => Ok(()),
                };
                if let Err(why) = res {
                    eprintln!("{name}'s schedule {export} for network: {why}");
                }
            });
        }
    }
}
