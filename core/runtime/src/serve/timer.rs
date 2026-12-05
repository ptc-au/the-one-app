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

/// How often the bucket's alarm markers are looked at, for the databases this server doesn't hold yet. Each look is a
/// listing, which a bucket bills.
const MARKERS_EVERY: u64 = 60;

/// How long after an `alarm()` that threw it's tried again, as a Durable Object's is
/// (https://developers.cloudflare.com/durable-objects/api/alarms/#alarm).
const AGAIN: i64 = 10_000;

const SCHEDULED: &str = "create table if not exists scheduled (export text primary key, at integer not null)";

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

impl Server {
    /// Starts the timer, each second until the server stops.
    pub fn start_timer(self: &Arc<Self>) {
        let me = Arc::downgrade(self);
        self.rt.spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(1));
            let mut ticks = 0u64;
            // Each schedule's time this server last looked at, so the database is asked once for each.
            let mut looked: HashMap<(String, String), i64> = HashMap::new();
            loop {
                tick.tick().await;
                let Some(me) = me.upgrade() else { return };
                let now = now();
                for (id, at) in me.actors.alarms() {
                    if at <= now {
                        me.ring(id, now);
                    }
                }
                if ticks % MARKERS_EVERY == 0 {
                    let actors = me.actors.clone();
                    if let Ok(Ok(marked)) = tokio::task::spawn_blocking(move || actors.marked(now)).await {
                        for id in marked {
                            me.ring(id, now);
                        }
                    }
                }
                if ticks % super::listed::EVERY == 0 {
                    let me = me.clone();
                    tokio::spawn(async move {
                        if let Err(e) = me.listings().await {
                            eprintln!("the listings of the apps deployed: {e:#}");
                        }
                    });
                }
                if ticks % super::servers::EVERY == 0 {
                    let me = me.clone();
                    tokio::spawn(async move {
                        if let Err(e) = me.prune(super::servers::DEAD_AFTER).await {
                            eprintln!("the network's servers: {e}");
                        }
                    });
                }
                ticks += 1;
                me.schedules(now, &mut looked);
            }
        });
    }

    /// Runs `id`'s alarm where it's due: cleared first in its database, then its Actor's `alarm()`, as one server
    /// holds it. One already ringing here isn't rung again until it's done.
    fn ring(self: &Arc<Self>, id: ActorId, now: i64) {
        if !self.ringing.lock().unwrap().insert(id.clone()) {
            return;
        }
        let me = self.clone();
        self.rt.spawn_blocking(move || {
            let class = me.served(&id.app).and_then(|s| s.described["app"]["database"].as_str().map(String::from));
            // An app's events database (`events.rs`) has no class: its alarm tries again what was due, as a database's
            // alarm runs its class's `alarm()`.
            let events = id.key.strip_prefix("events/");
            let codec = match me.codec_for_db(&id.app, events.unwrap_or(&id.key), None) {
                Ok(codec) => codec,
                Err(why) => {
                    eprintln!("{}'s alarm for {} couldn't open its keys: {why}", id.app, id.key);
                    me.ringing.lock().unwrap().remove(&id);
                    return;
                }
            };
            let rung = me.actors.alarm(&id, &codec, now, |_at| {
                if let Some(subject) = events {
                    return me.rt.block_on(me.redeliver(&id.app, subject)).map_err(|why| anyhow::anyhow!(why));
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
                let _ = me.actors.call(&id, &codec, &[], Seen::Any, again);
            }
            me.ringing.lock().unwrap().remove(&id);
        });
    }

    /// Calls each schedule whose cron names a time since it last ran, once, as housekeeping (`ctx.subject` null). A
    /// schedule first seen is marked, not called: as a cron trigger, it runs at the next time its cron names.
    fn schedules(self: &Arc<Self>, now: i64, looked: &mut HashMap<(String, String), i64>) {
        let Some(at) = Utc.timestamp_millis_opt(now).single() else { return };
        let apps: Vec<_> = self.apps.read().unwrap().values().cloned().collect();
        for app in apps {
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
                let (me, name, permissions) = (self.clone(), app.name.clone(), trigger["permissions"].clone());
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
                    // One with `permissions` is housekeeping: once, as nobody. One without runs for each subject that keeps
                    // something with the app, as `OneCore.Jobs` asks for each owner (an app whose data is the network's: once).
                    let (subjects, caller) = if permissions.is_null() {
                        let own = me.served(&name).is_some_and(|s| s.described["app"]["own"] == "network");
                        match me.subjects(&name, own) {
                            Ok(subjects) => (subjects, json!({ "kind": "housekeeping", "permissions": [] })),
                            Err(e) => return eprintln!("{name}'s schedule {export}: who keeps something with it: {e}"),
                        }
                    } else {
                        (vec![None], json!({ "kind": "housekeeping", "permissions": permissions }))
                    };
                    for subject in subjects {
                        let args = Value::Object(Default::default());
                        let (_task, answer) = me.node.call_as(&name, &export, &args, subject.as_deref(), Some(&caller));
                        if let Err(why) = me.rt.block_on(answer) {
                            eprintln!("{name}'s schedule {export}{}: {why}", subject.map(|s| format!(" for {s}")).unwrap_or_default());
                        }
                    }
                });
            }
        }
    }

    /// Who keeps something with `app`, for its schedules to run for: the network, if the app's data is the network's or
    /// it keeps any, and each user it has data of (`users/<name>/own/<app>/`).
    fn subjects(&self, app: &str, own_network: bool) -> anyhow::Result<Vec<Option<String>>> {
        use crate::database::bucket::BucketStore;
        let bucket = super::platform::Prefixed(self.config.bucket.clone(), self.config.prefix.clone());
        let mut who = vec![];
        if own_network || !bucket.list(&format!("network/own/{app}/"))?.is_empty() {
            who.push(Some("network".to_string()));
        }
        if !own_network {
            let within = format!("/own/{app}/");
            let mut users = std::collections::BTreeSet::new();
            for key in bucket.list("users/")? {
                if let Some(at) = key.find(&within) {
                    users.insert(key[..at].to_string());
                }
            }
            who.extend(users.into_iter().map(Some));
        }
        Ok(who)
    }
}
