---
name: backups
description: Read when someone asks about backups, wants something they lost brought back, or has lost the network's bucket.
metadata:
  title: "Backups"
  subtitle: "Copies of everything, kept safe"
  about: "Backs up your whole network, everyone's, to the network's cloud storage. Bring back anything you lost, or everything at once."
  category: Admin
---

Backups are copies of the whole network, every person's and group's data, to the network's own S3-compatible storage:
its environment has `BACKUPS_BUCKET` (`https://<account>.r2.cloudflarestorage.com/<name>`),
`BACKUPS_ACCESS_KEY_ID` and `BACKUPS_SECRET_ACCESS_KEY`. Every Actor on Workers snapshots its SQLite database to the
bucket (`<subject>/own/<app>/workers/snapshots/<time>`, the last few, and `workers/snapshot`, which points at the newest), so each backup holds those snapshots alongside every other blob
in the bucket. They're the network's: only its owners use these tools.

- A backup holds the network's blobs as they are, so it's trusted as the network's own storage is: what's encrypted
  there, like a Vault item, is encrypted in the backup too, and the rest isn't. Whoever can reach the storage
  restores from it; no key is needed. What's in Recently Deleted as a backup begins or ends isn't in it, since it may
  be moving or being erased a blob at a time, and a restore would bring back part of it.
- `status` says when the last backup finished, how long it took, how big the backups are, how many Actor snapshots are
  in the newest backup, the backups, and what's wrong if anything is. It says how often backups are made and which are
  kept.
- `now` backs up at once and answers with what was sent. `schedule` sets how often it happens by itself: every
  `hour`, `day` (the usual) or `week`, or `never`. Every backup is kept for a day, then one a day for a week, one
  a week for a month and one a month for a year.
- `check` reads the newest backup back whole and compares every object with what was sent. A problem it
  finds, or a backup that failed, shows in `status`.
- `restore` brings back what a backup holds that's gone from the network, by how its names start: `users/alice/`
  for a person, `users/alice/own/notes/` for what one app keeps for them (and `users/alice/made/notes/` for
  what it made them), or one blob's whole name. It changes nothing that's there, so it can't put a database back
  to an earlier moment over what's there now. After restoring a missing Actor snapshot (everything under `*/workers/snapshot`),
  `one apps restore --app <app> --subject <subject>` reloads it into its Durable Object. Settings › Backups does the
  same, for a person, an app or a file.
- When backups have kept failing for 10 minutes (a retry a minute later that works tells no one), or none finished
  within its schedule and a day, it needs the network's owners: it's
  the red count on Backups in Settings (`badge`), a `one.backup` record in the network's telemetry, and the network's owner is notified once, until
  it's backed up again.

When the bucket or sign-in's D1 database is gone, the network is restored on any machine, with no network running:

    one restore --from <destination> --to <empty bucket> --d1 sign-in.sql --edge-secret-out edge.secrets --recovery-key-from <file>

A destination or a bucket is a folder, or `https://<endpoint>/<bucket>[/<folder>]` with `--from-keys` or `--to-keys`
naming a file of `ACCESS_KEY_ID=` and `SECRET_ACCESS_KEY=` lines. `--list` lists a destination's backups, and `--backup`
picks one. `--d1 <file.sql>` verifies sign-in's edge-signed D1 snapshot (`network/own/sign-in/accounts.json`) against
an owner's recovery key (`--recovery-key-from`, checked via `keys/chosen`) or `--edge-key <hex>` and writes SQL that
recreates sign-in's D1 tables (`wrangler d1 execute network-sign-in --remote --file sign-in.sql` after migrations); a
forged or unsigned snapshot is refused. `--edge-secret-out <file>` (with `--recovery-key-from`) also unwraps the
recovery-key-wrapped edge wrapping key (`network/own/sign-in/edge-secret.json`) to a mode-0600 file (`EDGE_SECRET=...`)
for restoring `network-sign-in`'s Worker secret without losing Vault items. Then a server is started on the bucket: the first one is the network's, and its
other servers are added again.
