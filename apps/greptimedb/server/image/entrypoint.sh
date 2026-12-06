#!/bin/bash
# GreptimeDB's container's one process (`Dockerfile`): GreptimeDB standalone, whose data is in its bucket, and whose
# metadata (its tables, their regions), which it keeps on disk, is kept in the bucket too, as `snapshot/metadata.fb`,
# made by GreptimeDB's own `greptime cli meta snapshot`: restored as it starts, as its disk is new each time; saved
# once it answers, each minute, and as it's stopped (SIGTERM, as Podman and Cloudflare stop a container), from a copy
# of it, as GreptimeDB holds the lock on its own, and put in the bucket whole, in place of the one before, by one
# request (S3's PutObject). What's lost with a container killed outright is what was written since the last save and
# flush, up to its flush interval (`config.toml`). Its users are `one`, which writes, and `reader`, read-only, whose passwords it's given
# (`ONE_PASSWORD`, `READER_PASSWORD`), with its bucket and keys (`GREPTIMEDB_BUCKET`,
# `https://<account>.r2.cloudflarestorage.com/<name>`, `GREPTIMEDB_ACCESS_KEY_ID`, `GREPTIMEDB_SECRET_ACCESS_KEY`).
#
# It runs only while the server that started it, `HOLDER`, holds the bucket's `hold.json` (`GreptimeDB.Hold`), which it
# reads as it starts and every `CHECK` seconds after: once it's another's or has run out, GreptimeDB is stopped, killed
# 10 s after, and nothing more is saved, so a server that started it late, or lost its hold, never writes beside the
# next one's.
set -euo pipefail
: "${GREPTIMEDB_BUCKET:?}" "${GREPTIMEDB_ACCESS_KEY_ID:?}" "${GREPTIMEDB_SECRET_ACCESS_KEY:?}" "${ONE_PASSWORD:?}" "${READER_PASSWORD:?}" "${HOLDER:?}"
CHECK=20
export GREPTIMEDB_STANDALONE__STORAGE__BUCKET=${GREPTIMEDB_BUCKET##*/}
export GREPTIMEDB_STANDALONE__STORAGE__ENDPOINT=${GREPTIMEDB_BUCKET%/*}
export GREPTIMEDB_STANDALONE__STORAGE__ACCESS_KEY_ID=$GREPTIMEDB_ACCESS_KEY_ID
export GREPTIMEDB_STANDALONE__STORAGE__SECRET_ACCESS_KEY=$GREPTIMEDB_SECRET_ACCESS_KEY
greptime=/greptime/bin/greptime
data=/data
snapshots=/snapshots
mkdir -p "$data" "$snapshots"
(umask 077 && printf 'one=%s\nreader:ro=%s\n' "$ONE_PASSWORD" "$READER_PASSWORD" >/users)

# A request to the bucket with no body, signed with its keys (S3's Signature Version 4, as R2 takes it), saying its
# HTTP status, `000` where it never got one (the bucket didn't answer), which `set -e` must not stop the script for. The image's curl (7.81) signs the empty body's hash but doesn't send it, which R2 requires
# (`x-amz-content-sha256`), so it's sent here; and it signs that hash for a file it streams (`-T`) too, so a file goes
# as a body read whole (`put`), with its own.
empty=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
# curl 7.81 signs the host without its port but sends it with, which a bucket at an address with a port (the
# network's own on a developer's machine) refuses as a wrong signature, so the host is sent as it's signed; and it
# signs a query as it's written, which the bucket refuses unless its names are in order and its values encoded.
host=${GREPTIMEDB_BUCKET#*//}
host=${host%%/*}
host=${host%%:*}
s3() {
  curl -s -o "${OUT:-/dev/null}" -w '%{http_code}' --aws-sigv4 "aws:amz:${GREPTIMEDB_REGION:-auto}:s3" \
    --user "$GREPTIMEDB_ACCESS_KEY_ID:$GREPTIMEDB_SECRET_ACCESS_KEY" -H "Host: $host" -H "x-amz-content-sha256: ${HASH:-$empty}" "$@" || true
}

# The file `$1` put in the bucket as `$2`, whole.
put() {
  HASH=$(sha256sum "$1" | cut -d' ' -f1) s3 -X PUT -H "content-type: application/octet-stream" --data-binary "@$1" "$2"
}

# Whether `HOLDER` holds the bucket's `hold.json` now: `{"by":<key>,"epoch":<n>,"until":<ms>}`, as the server writes it.
# A hold is a lease, so one that couldn't be read (the bucket didn't answer) still holds until the `until` last read, which
# the server renews each minute; one read as another's, or run out, doesn't.
last=0
holds() {
  local hold by until
  hold=$(OUT=/dev/stdout s3 "$GREPTIMEDB_BUCKET/hold.json")
  if [ "${hold: -3}" = 200 ]; then
    by=$(printf '%s' "$hold" | sed -n 's/.*"by":"\([^"]*\)".*/\1/p')
    until=$(printf '%s' "$hold" | sed -n 's/.*"until":\([0-9]*\).*/\1/p')
    [ "$by" = "$HOLDER" ] && [ -n "$until" ] || { last=0; return 1; }
    last=$until
  fi
  [ "$(date +%s%3N)" -lt "$last" ]
}

if ! holds; then echo "This server doesn't hold GreptimeDB's bucket, so it doesn't start" >&2; exit 1; fi

# GreptimeDB's own snapshot tool on metadata at `$2` (raft-engine, as standalone keeps it): `save` writes
# `metadata.metadata.fb` in `$snapshots`, which `restore` reads by its whole name.
snapshot() {
  local name=metadata
  if [ "$1" = restore ]; then name=metadata.metadata.fb; fi
  (cd "$snapshots" && "$greptime" cli meta snapshot "$1" --backend raft-engine-store --store-addrs "raftengine://$2" --file-path "$name")
}

# Restored where the bucket has one. Where it has none, it starts with none only where the bucket has no data either:
# one started with no metadata would make tables that take the bucket's data of others for their own, by the same
# numbers. A bucket it couldn't read stops the start.
case $(OUT=$snapshots/metadata.metadata.fb s3 "$GREPTIMEDB_BUCKET/snapshot/metadata.fb") in
  200) saved=$(sha256sum "$snapshots/metadata.metadata.fb" | cut -d' ' -f1); snapshot restore "$data/metadata" ;;
  404)
    listed=$(OUT=/dev/stdout s3 "$GREPTIMEDB_BUCKET?list-type=2&max-keys=1&prefix=data%2F")
    case "$listed" in
      *"<KeyCount>0</KeyCount>"*200) echo "A new bucket: GreptimeDB starts with no metadata" ;;
      *) echo "The bucket has data but no snapshot of GreptimeDB's metadata, so it doesn't start: $listed" >&2; exit 1 ;;
    esac
    ;;
  *) echo "The bucket didn't give GreptimeDB's snapshot" >&2; exit 1 ;;
esac

save() {
  holds || return 0
  rm -rf "$data/metadata_copy" "$snapshots/metadata.metadata.fb"
  cp -r "$data/metadata" "$data/metadata_copy" && rm -f "$data/metadata_copy/LOCK"
  if snapshot save "$data/metadata_copy" >/dev/null 2>&1; then
    # Put where it changed from the one in the bucket: each put is a billed write.
    now=$(sha256sum "$snapshots/metadata.metadata.fb" | cut -d' ' -f1)
    [ "$now" = "${saved:-}" ] && return 0
    status=$(put "$snapshots/metadata.metadata.fb" "$GREPTIMEDB_BUCKET/snapshot/metadata.fb")
    if [ "$status" = 200 ]; then saved=$now; else echo "The bucket didn't keep GreptimeDB's snapshot: $status" >&2; fi
  else
    echo "GreptimeDB's snapshot wasn't made" >&2
  fi
}

"$greptime" standalone start -c /config.toml --user-provider=static_user_provider:file:/users &
child=$!
stopping=
# Every table flushed to the bucket, 16 at a time, as it's stopped while its hold is its server's: what's only in its
# write-ahead log, on a disk that goes with the container, is kept, as a hand-over stops it so.
flush() {
  holds || return 0
  curl -sf -u "one:$ONE_PASSWORD" --data-urlencode "sql=SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'" "http://127.0.0.1:4000/v1/sql?format=csv" |
    xargs -r -P 16 -I{} curl -s -o /dev/null -u "one:$ONE_PASSWORD" --data-urlencode "sql=ADMIN flush_table('{}')" "http://127.0.0.1:4000/v1/sql" || true
}
stop() { stopping=1; flush; save; kill -TERM "$child"; }
# Stopped, with nothing saved, as its hold is another's: killed where it hasn't stopped within 10 s.
lost() {
  stopping=1
  echo "This server no longer holds GreptimeDB's bucket, so it stops" >&2
  kill -TERM "$child" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$child" 2>/dev/null || return 0; sleep 1; done
  kill -KILL "$child" 2>/dev/null || true
}
trap stop TERM INT

# Waits `$1` seconds, or until it's told to stop: bash runs a trap as soon as a `wait` is interrupted, and only once
# any other command has ended.
pause() {
  sleep "$1" &
  wait $! || true
}

# Saved once it answers, and each minute after, while it runs.
until curl -sf -o /dev/null "http://127.0.0.1:4000/health"; do
  kill -0 "$child" 2>/dev/null || exit 1
  holds || { lost; exit 1; }
  pause 1
done
curl -sf -o /dev/null -u "one:$ONE_PASSWORD" --data-urlencode "sql=ALTER DATABASE public SET 'ttl'='${TTL:-14d}'" "http://127.0.0.1:4000/v1/sql" || true
save
checked=0
while kill -0 "$child" 2>/dev/null && [ -z "$stopping" ]; do
  pause "$CHECK"
  [ -n "$stopping" ] && break
  if ! holds; then lost; break; fi
  checked=$((checked + CHECK))
  if [ "$checked" -ge 60 ]; then checked=0; save; fi
done
wait "$child" || true
