#!/usr/bin/env bash
# Builds this checkout and switches this computer's server and device over to it, or back when it doesn't start.
#
#   scripts/deploy-local.sh
#
# Each release has a folder of its own in ~/.local/lib/one-v2/releases, and `current` is a link to the one that runs.
# Nothing that runs changes before the whole release is there, its server starts, and the data has a backup. When the
# new release doesn't get healthy, the data goes back too, since the old one can't read what the new one migrated.
set -euo pipefail
export PATH="$HOME/.blood/bin:$HOME/.cargo/bin:$HOME/.local/bin:$PATH"

repo=$(cd "$(dirname "$0")/.." && pwd)
lib="$HOME/.local/lib/one-v2"
services=(one-v2-server.service one-v2-device.service)
health=http://127.0.0.1:8780/health
data="$HOME/.local/share/one-v2"
backups="$HOME/.local/share/one-v2-backups"
say() { echo "deploy-local.sh: $*" >&2; }

cd "$repo"
# The folder is named after the commit, so it has to hold exactly that.
[ -z "$(git status --porcelain)" ] || { say "commit or remove your changes first"; exit 1; }
sha=$(git rev-parse --short=9 HEAD)
REL="$lib/releases/$sha"
mkdir -p "$lib/releases"

# Only one deploy at a time.
exec 9> "$lib/.deploy.lock"
flock -n 9 || { say "another deploy is running"; exit 1; }

old=$(readlink "$lib/current" || true)
[ "$old" != "$REL" ] || { say "$sha is already the current release"; exit 0; }

stage=$(mktemp -d "$lib/releases/.$sha.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
chmod 755 "$stage"
# Without the lock, which something that a build leaves running would otherwise keep.
[ -d pkg ] || scripts/stage-deps.sh 9>&-
scripts/build-release.sh --out-dir "$stage/bin" 9>&-
mkdir "$stage/core"
cp -a plugins starters pkg "$stage/"
cp -a core/blood_runtime "$stage/core/"
# The server's /health says this.
echo "$sha" > "$stage/COMMIT"
# Left over from a deploy that was stopped or went back. Nothing uses it, because it isn't `current`.
rm -rf "$REL"
mv -T "$stage" "$REL"

"$REL/bin/one-v2" --help > /dev/null || { say "the new one-v2 doesn't start, so nothing changed"; exit 1; }
[ -x "$REL/bin/one-shell" ] || { say "one-shell is missing, so nothing changed"; exit 1; }

# With the new program, because an old release may not have these commands. A first deploy has no data yet.
backup=
if [ -e "$data/one.sqlite" ]; then
    backup="$backups/pre-$sha-$(date +%Y%m%d-%H%M%S)"
    "$REL/bin/one-v2" backup --data-dir "$data" --out "$backup" >&2 || { say "the backup failed, so nothing changed"; exit 1; }
fi

# A rename replaces the link in one step, so there is a `current` at every moment.
point_to() {
    ln -sfn "$1" "$lib/.current.new"
    mv -Tf "$lib/.current.new" "$lib/current"
}

# The process of each service, or a failure when one isn't up. One at a time, because for several `is-active` is happy
# when any of them is up.
running() {
    local s
    for s in "${services[@]}"; do
        systemctl --user --quiet is-active "$s" || return 1
        systemctl --user show --property MainPID --value "$s"
    done
}

# Whether the server answers within 10 seconds, from commit $1 if that's given, and both services then stay up. One that
# keeps crashing is up for a moment each time, but as another process.
is_healthy() {
    local end=$((SECONDS + 10)) before said
    until said=$(curl -fsS --max-time 2 "$health" 2> /dev/null) && grep -q '"ok":true' <<< "$said" && { [ -z "${1:-}" ] || grep -qF "\"commit\":\"$1\"" <<< "$said"; }; do
        [ "$SECONDS" -lt "$end" ] || return 1
        sleep 0.25
    done
    before=$(running) || return 1
    sleep 3
    [ "$(running)" = "$before" ]
}

# Removes all releases but the current one, the one before it, and the newest other one.
prune() {
    local dir others=2
    if [ -n "$old" ]; then others=1; fi
    ls -1dt "$lib"/releases/*/ | while read -r dir; do
        dir=${dir%/}
        [[ $(basename "$dir") =~ ^[0-9a-f]{7,40}$ && "$dir" != "$REL" && "$dir" != "$old" ]] || continue
        if [ "$others" -gt 0 ]; then others=$((others - 1)); else rm -rf "$dir"; fi
    done
}

# Removes all backups that deploys made but the five newest, going by the time at the end of their names.
prune_backups() {
    local name
    ls -1 "$backups" | sed -nE 's/^pre-[0-9a-f]{7,40}-([0-9]{8}-[0-9]{6})$/\1 &/p' | sort -r | tail -n +6 | while read -r _ name; do rm -rf "${backups:?}/$name"; done
}

restart() { systemctl --user restart "${services[@]}"; }

point_to "$REL"
if restart && is_healthy "$sha"; then
    say "$sha is running"
    prune || say "couldn't remove all old releases"
    [ ! -d "$backups" ] || prune_backups || say "couldn't remove all old backups"
    exit 0
fi

say "$sha didn't get healthy"
if [ -z "$old" ]; then say "there is no release to go back to${backup:+. The data from before is in $backup}"; exit 1; fi
point_to "$old"
if [ -n "$backup" ]; then
    # The release that ran before is known to work, and this one isn't. Only a release from before there was a `restore` can't do it.
    good="$old/bin/one-v2"
    grep -qw restore <<< "$("$good" --help 2> /dev/null)" || good="$REL/bin/one-v2"
    # The restore moves what's there now to a folder in the data's `backups`.
    if systemctl --user stop "${services[@]}" && "$good" restore --from "$backup" --data-dir "$data" --force >&2; then
        say "the data is as it was before the deploy"
    else
        say "THE DATA DIDN'T GO BACK: stop ${services[*]}, then run: $good restore --from $backup --data-dir $data --force"
    fi
fi
# After too many failed starts systemd refuses another one, until this.
systemctl --user reset-failed "${services[@]}" || true
if restart && is_healthy; then say "went back to $(basename "$old")"; else say "went back to $(basename "$old"), but it isn't healthy either"; fi
exit 1
