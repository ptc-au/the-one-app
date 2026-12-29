#!/usr/bin/env bash
# Tests deploy-local.sh in a home folder of its own, with fakes for systemd, the server and the build.
#
#   [ONE_V2=path/to/one-v2] scripts/deploy-local-test.sh
#
# With ONE_V2 that program makes and restores the backups. Without it a fake does.
set -euo pipefail

scripts=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT

# A home with four releases, of which $old runs, and a checkout with a newer commit. Sets $home, $sha and $old.
setup() {
    home="$root/$1"
    local lib="$home/.local/lib/one-v2" bin="$home/.blood/bin" repo="$home/repo" name age=5
    mkdir -p "$bin" "$repo/scripts" "$repo"/{plugins,starters,pkg,core/blood_runtime} "$lib/releases" "$home/.local/share/one-v2"
    echo "$2" > "$home/mode"
    old=aaaaaaa04
    for name in aaaaaaa01 aaaaaaa02 aaaaaaa03 $old not-a-release; do
        mkdir "$lib/releases/$name"
        touch -d "$age days ago" "$lib/releases/$name"
        age=$((age - 1))
    done
    ln -s "$lib/releases/$old" "$lib/current"
    sql "CREATE TABLE schema_version(version INT)" > /dev/null
    sql "INSERT INTO schema_version VALUES(1)" > /dev/null

    cat > "$bin/systemctl" <<'S'
#!/usr/bin/env bash
echo "$*" >> "$HOME/systemctl.log"
mode=$(cat "$HOME/mode")
new=$(cat "$HOME/.local/lib/one-v2/current/COMMIT" 2> /dev/null || true)
db="$HOME/.local/share/one-v2/one.sqlite"
case "$*" in
    *" restart "*)
        touch "$HOME/up"
        echo $((RANDOM + 1)) > "$HOME/pid"
        # An old release can't read a migrated database.
        if [ -n "$new" ]; then python3 -c "import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); c.execute('UPDATE schema_version SET version = 2'); c.commit()" "$db"; fi ;;
    *" stop "*) rm -f "$HOME/up" ;;
    *is-active*) [ -e "$HOME/up" ] && ! { [ -n "$new" ] && [ "$mode" = no-device ] && [[ "$*" = *device* ]]; } ;;
    *MainPID*)
        if [ -n "$new" ] && [ "$mode" = crash-loop ] && [[ "$*" = *device* ]]; then echo $(($(cat "$HOME/pid") + 1)) > "$HOME/pid"; fi
        cat "$HOME/pid" ;;
esac
S
    cat > "$bin/curl" <<'S'
#!/usr/bin/env bash
[ -e "$HOME/up" ] || exit 7
new=$(cat "$HOME/.local/lib/one-v2/current/COMMIT" 2> /dev/null || true)
if [ -z "$new" ]; then echo '{"ok":true,"version":"2.0.0"}'; exit; fi
case "$(cat "$HOME/mode")" in
    unhealthy) exit 22 ;;
    other-commit) echo '{"ok":true,"version":"2.0.0","commit":"unknown"}' ;;
    *) echo "{\"ok\":true,\"version\":\"2.0.0\",\"commit\":\"$new\"}" ;;
esac
S
    cat > "$repo/scripts/build-release.sh" <<'S'
#!/usr/bin/env bash
mkdir -p "$2"
cp "$(dirname "$0")/one-v2" "$2/one-v2"
cp "$(dirname "$0")/one-v2" "$2/one-shell"
S
    cat > "$repo/scripts/one-v2" <<'S'
#!/usr/bin/env bash
set -e
[ "$1" != --help ] || exit 0
echo "$*" >> "$HOME/one.log"
case "$1:$(cat "$HOME/mode")" in backup:no-backup) echo "no space" >&2; exit 1 ;; esac
if [ -n "${ONE_V2:-}" ]; then exec "$ONE_V2" "$@"; fi
case "$1" in
    backup) mkdir -p "$5"; cp -a "$3/." "$5/" ;;
    restore) [ ! -e "$HOME/up" ] || { echo "the server runs" >&2; exit 1; }; rm -rf "$5"; cp -a "$3" "$5" ;;
esac
S
    touch "$repo"/{plugins,starters,pkg,core/blood_runtime}/file
    chmod +x "$bin"/* "$repo/scripts"/*
    cp "$scripts/deploy-local.sh" "$repo/scripts/"
    git -C "$repo" init -q
    git -C "$repo" add .
    git -C "$repo" -c user.name=Kim -c user.email=kim@example.com -c commit.gpgsign=false commit -qm New
    sha=$(git -C "$repo" rev-parse --short=9 HEAD)
    touch "$home/up"
}

sql() { python3 -c "import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); print(*[r[0] for r in c.execute(sys.argv[2])]); c.commit()" "$home/.local/share/one-v2/one.sqlite" "$1"; }
deploy() { HOME="$home" "$home/repo/scripts/deploy-local.sh" > "$home/out" 2>&1; }
fail() { echo "FAILED: $*" >&2; cat "$home/out" "$home/systemctl.log" >&2 2> /dev/null; exit 1; }
current() { basename "$(readlink "$home/.local/lib/one-v2/current")"; }
releases() { (cd "$home/.local/lib/one-v2/releases" && echo *); }

works() {
    setup works healthy
    deploy || fail "a good release should stay"
    [ "$(current)" = "$sha" ] && [ "$(cat "$home/.local/lib/one-v2/current/COMMIT")" = "$sha" ] || fail "it isn't the current release"
    ls -d "$home/.local/share/one-v2-backups/pre-$sha-"*/one.sqlite > /dev/null || fail "there is no backup"
    [ "$(sql "SELECT version FROM schema_version")" = 2 ] || fail "the data isn't the new release's"
    # `current` and the two before it. Something that isn't a release stays.
    [ "$(releases | tr ' ' '\n' | sort)" = "$(printf '%s\n' aaaaaaa03 "$old" "$sha" not-a-release | sort)" ] || fail "wrong releases: $(releases)"
}

# $1 is what's wrong with the new release.
goes_back() {
    setup "$1" "$1"
    ! deploy || fail "$1 should fail"
    [ "$(current)" = "$old" ] || fail "$1: the old release isn't back"
    [ "$(sql "SELECT version FROM schema_version")" = 1 ] || fail "$1: the data isn't back"
    grep -q "went back to $old$" "$home/out" || fail "$1: the old release isn't healthy"
    # The old server only starts once the data is back.
    [ "$(grep -oE " (restart|stop|reset-failed) " "$home/systemctl.log" | xargs)" = "restart stop reset-failed restart" ] || fail "$1: wrong order"
    [ "$(releases | wc -w)" = 6 ] || fail "$1: a release is gone"
}

no_backup() {
    setup no-backup no-backup
    ! deploy || fail "without a backup it should fail"
    [ "$(current)" = "$old" ] && ! grep -q " restart " "$home/systemctl.log" 2> /dev/null || fail "something changed without a backup"
}

first_deploy() {
    setup first healthy
    rm -r "$home/.local/lib/one-v2" "$home/.local/share/one-v2"
    # Its server makes the data.
    sed -i 's/^db=.*/&; mkdir -p "${db%\/*}"; [ -e "$db" ] || python3 -c "import sqlite3, sys; sqlite3.connect(sys.argv[1]).execute('"'CREATE TABLE schema_version(version INT)'"')" "$db"/' "$home/.blood/bin/systemctl"
    deploy || fail "the first deploy should work"
    [ "$(releases)" = "$sha" ] && [ ! -e "$home/.local/share/one-v2-backups" ] || fail "the first deploy left something else"
}

# Each has a home of its own, so they can run at the same time.
pids=()
works & pids+=($!)
for wrong in unhealthy other-commit no-device crash-loop; do goes_back "$wrong" & pids+=($!); done
no_backup & pids+=($!)
first_deploy & pids+=($!)
failed=0
for pid in "${pids[@]}"; do wait "$pid" || failed=$((failed + 1)); done
echo "${#pids[@]} deploys tested, $failed failed"
[ "$failed" = 0 ]
