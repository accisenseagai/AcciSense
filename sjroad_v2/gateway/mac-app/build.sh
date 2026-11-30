#!/bin/bash
# Builds "AcciSense Relay.app" (universal: Apple silicon + Intel) with MediaMTX inside, checks it, and packs
# dist/AcciSense-Relay.dmg. Runs on a Mac (GitHub Actions: .github/workflows/mac-relay.yml).
set -euo pipefail
cd "$(dirname "$0")"
VERSION="v1.21.4"                          # MediaMTX, same as the Windows gateway
SHA_ARM64="20dfa23c1db149b935c2f23439ffbf0820a0ac1d6979a6eb9b21f74fc8376647"   # from the GitHub release checksums
SHA_AMD64="c8e2423944731bfa11f29029786961492639ffbacd30c0013aa0556a37d112b8"
APP="build/AcciSense Relay.app"

rm -rf build dist
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" dist

echo "== compile (arm64 + x86_64)"
for arch in arm64 x86_64; do
  swiftc -parse-as-library -O -target "$arch-apple-macos13" Sources/*.swift -o "build/relay-$arch"
done
lipo -create build/relay-arm64 build/relay-x86_64 -output "$APP/Contents/MacOS/AcciSense Relay"

echo "== MediaMTX $VERSION (checksums checked)"
for arch in arm64 amd64; do
  file="mediamtx_${VERSION}_darwin_${arch}.tar.gz"
  curl -fsSL -o "build/$file" "https://github.com/bluenviron/mediamtx/releases/download/$VERSION/$file"
  mkdir -p "build/mtx-$arch"
  tar -xzf "build/$file" -C "build/mtx-$arch" mediamtx
done
echo "$SHA_ARM64  build/mediamtx_${VERSION}_darwin_arm64.tar.gz" | shasum -a 256 -c -
echo "$SHA_AMD64  build/mediamtx_${VERSION}_darwin_amd64.tar.gz" | shasum -a 256 -c -
lipo -create build/mtx-arm64/mediamtx build/mtx-amd64/mediamtx -output "$APP/Contents/MacOS/mediamtx"
chmod +x "$APP/Contents/MacOS/mediamtx"

echo "== resources"
cp Info.plist "$APP/Contents/Info.plist"
cp Resources/logo.png "$APP/Contents/Resources/logo.png"
mkdir -p build/AppIcon.iconset
for s in 16 32 128 256 512; do
  sips -z $s $s Resources/icon-1024.png --out "build/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) Resources/icon-1024.png --out "build/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns build/AppIcon.iconset -o "$APP/Contents/Resources/AppIcon.icns"

echo "== sign (ad-hoc: Apple silicon runs only signed code; not notarized)"
codesign --force --sign - "$APP/Contents/MacOS/mediamtx"
codesign --force --sign - "$APP"
codesign --verify --deep --strict --verbose=2 "$APP"

echo "== checks"
"$APP/Contents/MacOS/AcciSense Relay" --selftest
open "$APP"
sleep 8
if pgrep -f "AcciSense Relay.app/Contents/MacOS/AcciSense Relay" >/dev/null; then
  echo "app window launched and is still running"
  pkill -f "AcciSense Relay.app/Contents/MacOS/AcciSense Relay" || true
else
  echo "the app quit right after launch"; exit 1
fi

echo "== dmg"
mkdir -p build/dmg
cp -R "$APP" build/dmg/
ln -s /Applications build/dmg/Applications
cp README.txt "build/dmg/Read me first.txt"
# explicit size with room to spare: hdiutil's own estimate from -srcfolder can come out too small ("No space left")
size_mb=$(( $(du -sm build/dmg | cut -f1) + 40 ))
hdiutil create -volname "AcciSense Relay" -srcfolder build/dmg -size "${size_mb}m" -ov -format UDZO dist/AcciSense-Relay.dmg
hdiutil verify dist/AcciSense-Relay.dmg
ls -la dist
