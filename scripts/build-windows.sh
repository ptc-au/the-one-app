#!/usr/bin/env bash
# Builds the One App for Windows (x86_64-pc-windows-msvc) and stages the binary with bundled fonts.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

BLOOD="${BLOOD:-blood}"
RUST_TARGET="${RUST_TARGET:-x86_64-pc-windows-msvc}"
BLOOD_TARGET="${BLOOD_TARGET:-windows-x64}"
OUT_DIR="${OUT_DIR:-$root/dist/windows}"

./core/native/build.sh --target "$RUST_TARGET"
mkdir -p "$OUT_DIR/fonts"
"$BLOOD" build app/desktop --release --target "$BLOOD_TARGET" -o "$OUT_DIR/the-one-app.exe"
cp app/fonts/*.ttf app/fonts/*-LICENSE.txt "$OUT_DIR/fonts/"

echo "$OUT_DIR/the-one-app.exe"
