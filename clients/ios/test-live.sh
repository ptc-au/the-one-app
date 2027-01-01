#!/usr/bin/env bash
# Proves the app on a booted simulator (SIM is its UDID, or "booted"): starts a server of its own on 127.0.0.1:$PORT with
# a workspace, a device and a session, then the UI tests type its invite link, join, send a message and turn the phone.
# Pictures of every step go to clients/ios/build/shots. Run build-ios.sh first.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
BLOOD="${BLOOD:-blood}"
PORT="${PORT:-8092}"
SIM="${SIM:-$(xcrun simctl list devices booted | sed -n 's/.*(\([0-9A-F-]\{36\}\)) (Booted).*/\1/p' | head -1)}"
url="http://127.0.0.1:$PORT"
shots="$here/build/shots"
data="$(mktemp -d)"
server=
camera=
trap 'kill $server $camera 2>/dev/null; rm -rf "$data"' EXIT

cd "$root"
mkdir -p "$here/build"
rm -rf "$shots" "$here/build/tests.xcresult"
"$BLOOD" build core/server --release -o "$here/build/one-server"
"$here/build/one-server" init --db "$data/one.db" --name "Acme" --public-url "$url" --admin-name "Ada" --admin-email "ada@example.com" --json > "$data/init.json"
"$here/build/one-server" serve --listen "127.0.0.1:$PORT" --db "$data/one.db" > "$data/server.log" 2>&1 &
server=$!
for _ in $(seq 50); do curl -fs "$url/api/snapshot" > /dev/null 2>&1 && break; sleep 0.1; done

read -r person invite < <(python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r["admin_person_id"], r["invite_link"])' "$data/init.json")
ask() {
    local reply
    reply="$(curl -s -H 'Content-Type: application/json' -d "$1" "$url/api/commands")"
    case "$reply" in *CommandOk*) ;; *) echo "$1 -> $reply" >&2; exit 1 ;; esac
}
ask '{"CreateWorkspace":{"id":{"raw":"product"},"parent_id":{"raw":"global"},"name":"Product","private":false}}'
ask '{"EnrollDevice":{"id":{"raw":"laptop"},"owner_id":{"raw":"'"$person"'"},"workspace_id":null,"thing_id":null,"name":"Ada'"'"'s laptop","platform":"MacOS","capabilities":{"run_harness":true,"terminal":true,"worktrees":true},"iroh_endpoint_id":"laptop"}}'
ask '{"SetDeviceOnline":{"id":{"raw":"laptop"},"online":true}}'
ask '{"CreateSession":{"id":{"raw":"plan"},"workspace_id":{"raw":"product"},"actor_id":{"raw":"'"$person"'"},"device_id":{"raw":"laptop"},"title":"Plan the spring release"}}'
ask '{"ConfigureSession":{"session_id":{"raw":"plan"},"actor_id":{"raw":"'"$person"'"},"device_id":null,"harness":"claude-code","model":null}}'
ask '{"AppendMessage":{"id":{"raw":"m1"},"session_id":{"raw":"plan"},"author_id":{"raw":"'"$person"'"},"role":"user","content":"What has to be done before we can announce it?","parts":[]}}'
ask '{"AppendMessage":{"id":{"raw":"m2"},"session_id":{"raw":"plan"},"author_id":null,"role":"assistant","content":"Two things are open: the pricing page and the login crash.","parts":[]}}'

# The tests ask for a picture with an empty file named like it, and go on once the picture is there.
mkdir -p "$shots"
(
    while :; do
        for want in "$shots"/*.want; do
            [ -e "$want" ] || continue
            xcrun simctl io "$SIM" screenshot --type=png "${want%.want}.tmp" > /dev/null 2>&1 && mv "${want%.want}.tmp" "${want%.want}.png"
            rm -f "$want"
        done
        sleep 0.2
    done
) &
camera=$!

xcrun simctl uninstall "$SIM" app.theone.ios 2> /dev/null || true
status=0
TEST_RUNNER_INVITE="$invite" TEST_RUNNER_PERSON="$person" TEST_RUNNER_SHOTS="$shots" xcodebuild \
    -project "$here/OneApp.xcodeproj" -scheme OneApp -derivedDataPath "$here/build/xcode" -quiet \
    -destination "platform=iOS Simulator,id=$SIM" -parallel-testing-enabled NO -resultBundlePath "$here/build/tests.xcresult" test || status=$?

# The server has what was typed on the phone.
curl -fs "$url/api/sessions/plan/messages" > "$here/build/messages.json" || status=1
grep -q "Ship it on Friday" "$here/build/messages.json" || { echo "the message typed on the phone isn't on the server" >&2; status=1; }
exit "$status"
