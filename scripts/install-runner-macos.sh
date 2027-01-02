#!/usr/bin/env bash
# Builds one-runner and has launchd keep it running for this user. It serves every network that the app has joined,
# so threads go on while the app is closed or updated. Run it again to update. To take it out:
#   launchctl bootout "gui/$(id -u)/app.theone.runner" && rm ~/Library/LaunchAgents/app.theone.runner.plist
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

BLOOD="${BLOOD:-blood}"
LABEL="app.theone.runner"
DATA_DIR="${DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/the-one-app}"
WORKDIR="${WORKDIR:-$HOME}"
BIN="${BIN:-$HOME/.local/bin/one-runner}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

[ -d "$WORKDIR" ] || { echo "WORKDIR $WORKDIR isn't a folder" >&2; exit 2; }
mkdir -p "$(dirname "$BIN")" "$(dirname "$PLIST")" "$DATA_DIR"
"$BLOOD" build core/runner_cli --release -o "$BIN.new"
# A running program keeps its old file this way.
mv -f "$BIN.new" "$BIN"

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>$LABEL</string>
    <key>ProgramArguments</key>
    <array>
        <string>$(xml "$BIN")</string>
        <string>--from-app-data</string>
        <string>$(xml "$DATA_DIR")</string>
        <string>--workdir</string>
        <string>$(xml "$WORKDIR")</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>$(xml "$HOME/.local/bin:$HOME/.opencode/bin:$HOME/.cargo/bin:$HOME/.bun/bin:$HOME/.vite-plus/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ExitTimeOut</key>
    <integer>20</integer>
    <key>StandardErrorPath</key>
    <string>$(xml "$DATA_DIR/one-runner.log")</string>
</dict>
</plist>
PLIST
plutil -lint "$PLIST" > /dev/null

domain="gui/$(id -u)"
if launchctl print "$domain/$LABEL" > /dev/null 2>&1; then
    launchctl bootout "$domain/$LABEL"
    # The old one says goodbye to its servers first.
    for _ in $(seq 100); do launchctl print "$domain/$LABEL" > /dev/null 2>&1 || break; sleep 0.2; done
fi
launchctl bootstrap "$domain" "$PLIST"
echo "one-runner serves the networks in $DATA_DIR and works in $WORKDIR. Its log is $DATA_DIR/one-runner.log"
