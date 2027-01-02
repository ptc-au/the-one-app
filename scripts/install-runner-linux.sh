#!/usr/bin/env bash
# Builds one-runner and has systemd keep it running for this user. It serves every network that the app has joined,
# so threads go on while the app is closed or updated. Run it again to update. To take it out:
#   systemctl --user disable --now one-runner && rm ~/.config/systemd/user/one-runner.service
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

BLOOD="${BLOOD:-blood}"
DATA_DIR="${DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/the-one-app}"
WORKDIR="${WORKDIR:-$HOME}"
BIN="${BIN:-$HOME/.local/bin/one-runner}"
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/one-runner.service"

# A path in quotes, with what systemd would read in it kept as it is.
quoted() { printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g' -e 's/\$/$$/g')"; }

[ -d "$WORKDIR" ] || { echo "WORKDIR $WORKDIR isn't a folder" >&2; exit 2; }
mkdir -p "$(dirname "$BIN")" "$(dirname "$UNIT")" "$DATA_DIR"
"$BLOOD" build core/runner_cli --release -o "$BIN.new"
# A running program keeps its old file this way.
mv -f "$BIN.new" "$BIN"

cat > "$UNIT" <<UNIT
[Unit]
Description=Runs the One App's threads on this computer

[Service]
ExecStart=$(quoted "$BIN") --from-app-data $(quoted "$DATA_DIR") --workdir $(quoted "$WORKDIR")
Environment="PATH=%h/.local/bin:%h/.opencode/bin:%h/.cargo/bin:%h/.bun/bin:%h/.vite-plus/bin:/usr/local/bin:/usr/bin:/bin"
Restart=always
RestartSec=2
# Only the runner gets the signal, so that it can stop its agents and say goodbye itself.
KillMode=mixed
TimeoutStopSec=20

[Install]
WantedBy=default.target
UNIT

systemctl --user daemon-reload
systemctl --user enable one-runner
systemctl --user restart one-runner
echo "one-runner serves the networks in $DATA_DIR and works in $WORKDIR. Its log: journalctl --user -u one-runner"
echo "To keep it running while you are logged out: loginctl enable-linger"
