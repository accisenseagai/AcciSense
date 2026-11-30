#!/bin/bash
# Builds "AcciSense Gateway.app" (universal: Apple silicon + Intel) from the same Rust source as
# accisense-gateway.exe, with the accident scanner inside (detector, uploader, models), checks it, and packs
# dist/AcciSense-Gateway-Mac.dmg. Runs on a Mac (GitHub Actions: .github/workflows/mac-gateway.yml).
# On first run the app installs the scanner's Python and packages itself (see src/bundle.rs); MediaMTX is downloaded
# by the app too. Checksums are checked for every download.
set -euo pipefail
cd "$(dirname "$0")/.."
APP="macos/build/AcciSense Gateway.app"

rm -rf macos/build macos/dist
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" macos/dist

echo "== compile (arm64 + x86_64)"
rustup target add aarch64-apple-darwin x86_64-apple-darwin
for target in aarch64-apple-darwin x86_64-apple-darwin; do
  MACOSX_DEPLOYMENT_TARGET=11.0 cargo build --release --locked --bin accisense-gateway --target "$target"
done
cargo test --release --locked --bin accisense-gateway
lipo -create target/aarch64-apple-darwin/release/accisense-gateway target/x86_64-apple-darwin/release/accisense-gateway \
  -output "$APP/Contents/MacOS/accisense-gateway"

echo "== resources: the scanner"
mkdir -p "$APP/Contents/Resources/scanner"
for f in detect_accidents.py upload_supabase.py demo_runner.py training_sync.py accm.pt damage.pt; do
  cp "../../$f" "$APP/Contents/Resources/scanner/$f"
done
cp macos/Info.plist "$APP/Contents/Info.plist"
mkdir -p macos/build/AppIcon.iconset
for s in 16 32 128 256 512; do
  sips -z $s $s ../mac-app/Resources/icon-1024.png --out "macos/build/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) ../mac-app/Resources/icon-1024.png --out "macos/build/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns macos/build/AppIcon.iconset -o "$APP/Contents/Resources/AppIcon.icns"

echo "== sign (ad-hoc: Apple silicon runs only signed code; not notarized)"
codesign --force --sign - "$APP"
codesign --verify --deep --strict --verbose=2 "$APP"

echo "== checks"
"$APP/Contents/MacOS/accisense-gateway" --help
"$APP/Contents/MacOS/accisense-gateway" --tls-check https://ffaoqffqrydnyikjctph.supabase.co/rest/v1/   # HTTPS to Supabase from a Mac (401 = reached)
mkdir -p macos/build/try && cp -R "$APP" macos/build/try/
open "macos/build/try/AcciSense Gateway.app"
sleep 8
if pgrep -f "AcciSense Gateway.app/Contents/MacOS/accisense-gateway" >/dev/null; then
  echo "app window launched and is still running"
  pkill -f "AcciSense Gateway.app/Contents/MacOS/accisense-gateway" || true
else
  echo "the app quit right after launch"; exit 1
fi

echo "== first-run scanner setup, as a Mac would do it (this runner: $(uname -m)), then the detector and models load"
"$APP/Contents/MacOS/accisense-gateway" --setup-scanner
du -sh "$HOME/Library/Application Support/AcciSense" || true

echo "== dmg"
mkdir -p macos/build/dmg
cp -R "$APP" macos/build/dmg/
ln -s /Applications macos/build/dmg/Applications
cp macos/README.txt "macos/build/dmg/Read me first.txt"
# explicit size with room to spare: hdiutil's own estimate from -srcfolder can come out too small ("No space left")
size_mb=$(( $(du -sm macos/build/dmg | cut -f1) + 40 ))
hdiutil create -volname "AcciSense Gateway" -srcfolder macos/build/dmg -size "${size_mb}m" -ov -format UDZO macos/dist/AcciSense-Gateway-Mac.dmg
hdiutil verify macos/dist/AcciSense-Gateway-Mac.dmg
ls -la macos/dist
