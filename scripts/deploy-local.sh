#!/usr/bin/env bash
# Builds this checkout and switches this computer's server and device over to it, or back when it doesn't start.
#
#   scripts/deploy-local.sh
#
# Each release has a folder of its own in ~/.local/lib/one-v2/releases, and `current` is a link to the one that runs.
# Nothing that runs changes before the whole release is there and its server starts.
set -euo pipefail
export PATH="$HOME/.blood/bin:$HOME/.cargo/bin:$HOME/.local/bin:$PATH"

repo=$(cd "$(dirname "$0")/.." && pwd)
lib="$HOME/.local/lib/one-v2"
services=(one-v2-server.service one-v2-device.service)
health=http://127.0.0.1:8780/health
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
# Left over from a deploy that was stopped or went back. Nothing uses it, because it isn't `current`.
rm -rf "$REL"
mv -T "$stage" "$REL"

"$REL/bin/one-v2" --help > /dev/null || { say "the new one-v2 doesn't start, so nothing changed"; exit 1; }
[ -x "$REL/bin/one-shell" ] || { say "one-shell is missing, so nothing changed"; exit 1; }

# A rename replaces the link in one step, so there is a `current` at every moment.
point_to() {
    ln -sfn "$1" "$lib/.current.new"
    mv -Tf "$lib/.current.new" "$lib/current"
}

# Whether the server answers within 10 seconds, and both services stay up.
is_healthy() {
    local end=$((SECONDS + 10))
    until curl -fsS --max-time 2 "$health" > /dev/null 2>&1; do
        [ "$SECONDS" -lt "$end" ] || return 1
        sleep 0.25
    done
    # One at a time, because for several `is-active` is happy when any of them is up.
    local s
    for s in "${services[@]}"; do systemctl --user --quiet is-active "$s" || return 1; done
}

restart() { systemctl --user restart "${services[@]}"; }

point_to "$REL"
if restart && is_healthy; then
    say "$sha is running"
    exit 0
fi

say "$sha didn't get healthy"
if [ -z "$old" ]; then say "there is no release to go back to"; exit 1; fi
point_to "$old"
# After too many failed starts systemd refuses another one, until this.
systemctl --user reset-failed "${services[@]}" || true
if restart && is_healthy; then say "went back to $(basename "$old")"; else say "went back to $(basename "$old"), but it isn't healthy either"; fi
exit 1
