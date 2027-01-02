#!/usr/bin/env bash
# Proves the app on a booted simulator (SIM is its UDID, or "booted"): starts a server of its own on 127.0.0.1:$PORT with
# a workspace, a device and an AI thread, then the UI tests type its invite link, join, send a message and turn the phone.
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
for _ in $(seq 50); do curl -fs "$url/health" > /dev/null 2>&1 && break; sleep 0.1; done

read -r person invite < <(python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r["admin_person_id"], r["invite_link"])' "$data/init.json")
auth="Authorization: Bearer ${invite##*token=}"
actor="X-Actor-Id: $person"
# What only the laptop's runner may say.
runner="X-Device-Id: laptop"
ask() {
    local reply
    reply="$(curl -s -H "$auth" -H "${2:-$actor}" -H 'Content-Type: application/json' -d "$1" "$url/api/commands")"
    case "$reply" in *CommandOk*) ;; *) echo "$1 -> $reply" >&2; exit 1 ;; esac
}
ask '{"CreateWorkspace":{"id":{"raw":"product"},"parent_id":{"raw":"global"},"name":"Product","private":false}}'
ask '{"EnrollDevice":{"id":{"raw":"laptop"},"owner_id":{"raw":"'"$person"'"},"workspace_id":null,"thing_id":null,"name":"Ada'"'"'s laptop","platform":"MacOS","capabilities":{"run_harness":true,"terminal":true,"worktrees":true},"iroh_endpoint_id":"laptop"}}'
ask '{"SetDeviceOnline":{"id":{"raw":"laptop"},"online":true}}' "$runner"
# A new person has no computer of their own, so Ada lets everyone in the workspace use the laptop.
ask '{"ShareDevice":{"device_id":{"raw":"laptop"},"workspace_id":{"raw":"product"},"thing_id":{"raw":"laptop-thing"}}}'
ask '{"CreateThread":{"id":{"raw":"plan"},"workspace_id":{"raw":"product"},"actor_id":{"raw":"'"$person"'"},"device_id":{"raw":"laptop"},"title":"Plan the spring release"}}'
ask '{"ConfigureThread":{"thread_id":{"raw":"plan"},"actor_id":{"raw":"'"$person"'"},"device_id":null,"harness":"claude-code","model":null}}'
ask '{"AppendMessage":{"id":{"raw":"m1"},"thread_id":{"raw":"plan"},"author_id":{"raw":"'"$person"'"},"role":"user","content":"What has to be done before we can announce it?","parts":[]}}'
ask '{"AppendMessage":{"id":{"raw":"m2"},"thread_id":{"raw":"plan"},"author_id":null,"role":"assistant","content":"Two things are open: the pricing page and the login crash.","parts":[]}}' "$runner"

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
TEST_RUNNER_INVITE="$invite" TEST_RUNNER_SHOTS="$shots" xcodebuild \
    -project "$here/OneApp.xcodeproj" -scheme OneApp -derivedDataPath "$here/build/xcode" -quiet \
    -destination "platform=iOS Simulator,id=$SIM" -parallel-testing-enabled NO -resultBundlePath "$here/build/tests.xcresult" test || status=$?

# The server has what was typed on the phone, from the person the app made up for itself and then registered.
curl -fs -H "$auth" -H "$actor" "$url/api/threads/plan/messages" > "$here/build/messages.json" || status=1
curl -fs -H "$auth" -H "$actor" "$url/api/snapshot" > "$here/build/snapshot.json" || status=1
python3 - "$here/build/messages.json" "$here/build/snapshot.json" << 'PY' || status=1
import json, sys
messages, snapshot = json.load(open(sys.argv[1])), json.load(open(sys.argv[2]))["snapshot"]
authors = [m["author_id"] for m in messages if m["content"] == "Ship it on Friday"]
assert len(authors) == 1, "the message typed on the phone isn't on the server once"
author = authors[0]
assert author["raw"].startswith("person-"), f"{author} isn't a new install's person"
assert author in [p["id"] for p in snapshot["people"]], "the server doesn't know the author"
assert [d["platform"] for d in snapshot["devices"] if d["owner_id"] == author] == ["IOS"], "the phone isn't registered once"
roles = [g["role"] for g in snapshot["grants"] if g["subject"] == {"Person": {"0": author}}]
assert roles == ["Editor"], f"the author's roles are {roles}"
assert "Check the login page" in [s["title"] for s in snapshot["threads"]], "the AI thread started on the phone isn't on the server"
print(f"{author['raw']} joined, was registered and used two AI threads")
PY
exit "$status"
