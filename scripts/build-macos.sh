#!/usr/bin/env bash
# Builds the One App for macOS (arm64 by default) and packages a minimal .app bundle with fonts.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

BLOOD="${BLOOD:-blood}"
RUST_TARGET="${RUST_TARGET:-aarch64-apple-darwin}"
case "$RUST_TARGET" in
    aarch64-apple-darwin) BLOOD_TARGET="${BLOOD_TARGET:-macos-arm64}" ;;
    x86_64-apple-darwin) BLOOD_TARGET="${BLOOD_TARGET:-macos-x64}" ;;
    *) echo "unsupported macOS RUST_TARGET: $RUST_TARGET" >&2; exit 2 ;;
esac
OUT_DIR="${OUT_DIR:-$root/dist/macos/the One App.app}"

./core/native/build.sh --target "$RUST_TARGET"
mkdir -p "$OUT_DIR/Contents/MacOS" "$OUT_DIR/Contents/Resources/fonts"
"$BLOOD" build app/desktop --release --target "$BLOOD_TARGET" -o "$OUT_DIR/Contents/MacOS/the-one-app"
cp app/fonts/*.ttf app/fonts/*-LICENSE.txt "$OUT_DIR/Contents/Resources/fonts/"

# The iPhone app's icon, in the sizes that a Mac shows.
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
iconset="$work/AppIcon.iconset"
mkdir "$iconset"
for pt in 16 32 128 256 512; do
    sips -z "$pt" "$pt" clients/ios/Assets.xcassets/AppIcon.appiconset/icon-1024.png --out "$iconset/icon_${pt}x${pt}.png" > /dev/null
    sips -z "$((pt * 2))" "$((pt * 2))" clients/ios/Assets.xcassets/AppIcon.appiconset/icon-1024.png --out "$iconset/icon_${pt}x${pt}@2x.png" > /dev/null
done
iconutil -c icns "$iconset" -o "$OUT_DIR/Contents/Resources/AppIcon.icns"

cat > "$OUT_DIR/Contents/Info.plist" << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDisplayName</key>
    <string>the One App</string>
    <key>CFBundleExecutable</key>
    <string>the-one-app</string>
    <key>CFBundleIconFile</key>
    <string>AppIcon</string>
    <key>CFBundleIdentifier</key>
    <string>app.theone.macos</string>
    <key>CFBundleName</key>
    <string>the One App</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>0.1.0</string>
    <key>CFBundleVersion</key>
    <string>1</string>
    <key>NSHighResolutionCapable</key>
    <true/>
</dict>
</plist>
EOF

# Signs the fonts and Info.plist too. The linker signed the program only.
codesign --force --sign - "$OUT_DIR"
echo "$OUT_DIR"
