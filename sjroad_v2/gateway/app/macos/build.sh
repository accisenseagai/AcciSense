#!/bin/bash
# Builds "AcciSense Gateway.app" (universal: Apple silicon + Intel) from the same Rust source as
# accisense-gateway.exe, checks it, and packs dist/AcciSense-Gateway-Mac.zip.
# Runs on a Mac (GitHub Actions: .github/workflows/mac-gateway.yml).
# The app goes in sjroad_v2/gateway on the Mac, next to the accident detector, like the .exe on Windows. MediaMTX and
# (for YouTube cameras) yt-dlp are downloaded by the app itself on first run, checksums checked.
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

echo "== resources"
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
mkdir -p macos/build/try && cp -R "$APP" macos/build/try/
open "macos/build/try/AcciSense Gateway.app"
sleep 8
if pgrep -f "AcciSense Gateway.app/Contents/MacOS/accisense-gateway" >/dev/null; then
  echo "app window launched and is still running"
  pkill -f "AcciSense Gateway.app/Contents/MacOS/accisense-gateway" || true
else
  echo "the app quit right after launch"; exit 1
fi

echo "== zip"
cp macos/README.txt "macos/build/Read me first.txt"
(cd macos/build && ditto -c -k --keepParent "AcciSense Gateway.app" ../dist/AcciSense-Gateway-Mac.zip && zip -q ../dist/AcciSense-Gateway-Mac.zip "Read me first.txt")
unzip -l macos/dist/AcciSense-Gateway-Mac.zip | tail -3
ls -la macos/dist
