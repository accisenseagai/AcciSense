#!/bin/bash
# AcciSense camera relay for macOS. Double-click it (the first time: right-click > Open, see README.txt).
#
# For a camera that only this Mac can reach: MediaMTX pulls the camera's RTSP stream and offers it again on this
# Mac's Tailscale address only (not on the local network, not on the internet). The AcciSense laptop, in the same
# tailnet, pulls it from there for the dashboard and the accident scanner.
#
# It walks through Tailscale (install, sign in), asks for the camera's RTSP address, downloads MediaMTX once
# (checked against its published SHA-256), keeps the Mac awake while it runs, and copies the address to send.
# Settings and MediaMTX live in ~/Library/Application Support/AcciSense Relay. Close this window to stop.

set -u
TITLE="AcciSense Camera Relay"
VERSION="v1.21.4"
SHA_ARM64="20dfa23c1db149b935c2f23439ffbf0820a0ac1d6979a6eb9b21f74fc8376647"   # from the GitHub release checksums
SHA_AMD64="c8e2423944731bfa11f29029786961492639ffbacd30c0013aa0556a37d112b8"
PORT=8554
TS="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
HOME_DIR="$HOME/Library/Application Support/AcciSense Relay"
mkdir -p "$HOME_DIR" && cd "$HOME_DIR" || exit 1

# ---- dialogs (text goes in as arguments, so quotes in it are safe)
dialog() {   # dialog "message" "Button 1" ["Button 2" ["Button 3"]]   -> prints the button clicked
  osascript - "$TITLE" "$@" <<'APPLESCRIPT'
on run argv
  set theButtons to items 3 thru -1 of argv
  set answer to display dialog (item 2 of argv) with title (item 1 of argv) buttons theButtons default button (count of theButtons) with icon note
  return button returned of answer
end run
APPLESCRIPT
}
ask() {      # ask "message" "default text"   -> prints the text typed (empty when cancelled)
  osascript - "$TITLE" "$1" "$2" <<'APPLESCRIPT' 2>/dev/null
on run argv
  set answer to display dialog (item 2 of argv) with title (item 1 of argv) default answer (item 3 of argv) buttons {"Quit", "Continue"} default button "Continue" cancel button "Quit" with icon note
  return text returned of answer
end run
APPLESCRIPT
}
notify() { osascript -e 'on run argv' -e 'display notification (item 2 of argv) with title (item 1 of argv)' -e 'end run' "$TITLE" "$1" >/dev/null 2>&1; }
json_get() { # json_get "<json>" "Self.DNSName"
  osascript -l JavaScript -e 'function run(a){try{const v=a[1].split(".").reduce((o,k)=>o==null?o:o[k],JSON.parse(a[0]));return v==null?"":String(v)}catch(e){return ""}}' "$1" "$2"
}
log() { echo "$(date +%H:%M:%S)  $*"; }

echo "AcciSense camera relay  ($HOME_DIR)"
echo

# ---- 1. Tailscale installed
while [ ! -x "$TS" ]; do
  choice=$(dialog "Step 1 of 3: install Tailscale.

Tailscale connects this Mac to the AcciSense laptop privately.

1. Click \"Open download page\" and install Tailscale (the Mac App Store version is fine).
2. Open Tailscale. Allow the VPN configuration when macOS asks.
3. Come back here and click Continue." "Quit" "Open download page" "Continue") || exit 0
  case "$choice" in
    Quit) exit 0 ;;
    "Open download page") open "https://tailscale.com/download/mac" ;;
  esac
done

# ---- 2. Tailscale signed in, in the AcciSense tailnet
while :; do
  status=$("$TS" status --json 2>/dev/null)
  state=$(json_get "$status" "BackendState")
  [ "$state" = "Running" ] && break
  choice=$(dialog "Step 2 of 3: sign in to Tailscale.

1. Click the Tailscale icon in the menu bar (top right) and choose Log in.
2. Sign in with the email address the AcciSense team invited (check your inbox for the Tailscale invite and accept it first).
3. Come back here and click Continue.

Tailscale now says: ${state:-not running}" "Quit" "Open Tailscale" "Continue") || exit 0
  case "$choice" in
    Quit) exit 0 ;;
    "Open Tailscale") open -a Tailscale ;;
  esac
done
TS_IP=$("$TS" ip -4 2>/dev/null | head -n 1)
TS_NAME=$(json_get "$status" "Self.DNSName"); TS_NAME=${TS_NAME%.}
if [ -z "$TS_IP" ]; then
  dialog "Tailscale is signed in but has no address yet. Wait a moment and open this relay again." "OK" >/dev/null; exit 1
fi
log "Tailscale: $TS_NAME ($TS_IP)"

# ---- 3. the camera's RTSP address
saved=$(cat camera.txt 2>/dev/null)
while :; do
  camera=$(ask "Step 3 of 3: the camera's RTSP address.

It is in the camera's app or manual, for example:
rtsp://admin:password@192.168.1.64:554/Streaming/Channels/101

The password may be typed as it is. It stays on this Mac." "${saved:-rtsp://}")
  [ -z "$camera" ] && exit 0
  case "$camera" in
    rtsp://?*|rtsps://?*|RTSP://?*) break ;;
  esac
  dialog "That is not an RTSP address: it must start with rtsp://" "OK" >/dev/null
done
printf '%s' "$camera" > camera.txt && chmod 600 camera.txt
# user name and password percent-encoded (a password like p@ss#1 would break the address otherwise)
source_url=$(osascript -l JavaScript -e 'function run(a){const u=a[0].trim();const m=u.match(/^(rtsps?:\/\/)(.*)@([^@\/]+)(\/.*)?$/i);if(!m)return u;const e=s=>{try{s=decodeURIComponent(s)}catch(_){};return encodeURIComponent(s).replace(/[!*()\x27]/g,c=>"%"+c.charCodeAt(0).toString(16).toUpperCase())};const i=m[2].indexOf(":");const cred=i<0?e(m[2]):e(m[2].slice(0,i))+":"+e(m[2].slice(i+1));return m[1]+cred+"@"+m[3]+(m[4]||"")}' "$camera")

# stream name with a random part, kept between runs
[ -s stream.txt ] || printf 'camera-%s' "$(openssl rand -hex 4)" > stream.txt
STREAM=$(cat stream.txt)
ADDRESS="rtsp://$TS_IP:$PORT/$STREAM"

# ---- MediaMTX, downloaded once and checked
if [ ! -x mediamtx ]; then
  case "$(uname -m)" in arm64) arch=arm64; sha=$SHA_ARM64 ;; *) arch=amd64; sha=$SHA_AMD64 ;; esac
  file="mediamtx_${VERSION}_darwin_${arch}.tar.gz"
  log "downloading MediaMTX $VERSION ($arch, once)..."
  if ! curl -fsSL -o "$file" "https://github.com/bluenviron/mediamtx/releases/download/$VERSION/$file"; then
    dialog "MediaMTX could not be downloaded. Check the internet connection and open the relay again." "OK" >/dev/null; exit 1
  fi
  actual=$(shasum -a 256 "$file" | cut -d' ' -f1)
  if [ "$actual" != "$sha" ]; then
    rm -f "$file"
    dialog "The MediaMTX download did not match its checksum, so it was not installed. Try again later." "OK" >/dev/null; exit 1
  fi
  tar -xzf "$file" mediamtx && rm -f "$file" && chmod +x mediamtx
  xattr -d com.apple.quarantine mediamtx 2>/dev/null
fi

# ---- MediaMTX settings: pull the camera, offer it on the Tailscale address only, nothing else
cat > mediamtx.yml <<YAML
# written by Start AcciSense Relay.command on every start
logLevel: info
api: false
metrics: false
pprof: false
playback: false
hls: false
webrtc: false
rtmp: false
srt: false
moq: false
rtsp: true
rtspAddress: $TS_IP:$PORT
rtspTransports: [tcp]
authMethod: internal
authInternalUsers:
  - user: any
    pass:
    ips: []
    permissions:
      - action: read
paths:
  $STREAM:
    source: "$(printf '%s' "$source_url" | sed 's/\\/\\\\/g; s/"/\\"/g')"
    sourceOnDemand: false
    rtspTransport: tcp
YAML
chmod 600 mediamtx.yml

echo
log "relay address: $ADDRESS"
log "keeping this Mac awake while the relay runs. Close this window to stop."
echo

# ---- run, keep awake, and tell her when the camera is connected (dialogs run in the background so the log keeps flowing)
connected=""; warned=""
caffeinate -i ./mediamtx mediamtx.yml 2>&1 | while IFS= read -r line; do
  echo "$line" | sed -E 's#(rtsps?://)[^@/ ]*@#\1***@#g'   # never print the camera password
  case "$line" in
    *"[path $STREAM]"*"available and online"*)
      if [ -z "$connected" ]; then
        connected=1; warned=""
        printf '%s' "$ADDRESS" | pbcopy
        notify "Camera connected. Relay address copied."
        dialog "The camera is connected.

Send this address to the AcciSense team (it is already copied, just paste it):

$ADDRESS

Keep this window open and the Mac on: the relay stops when it closes." "OK" >/dev/null &
      fi ;;
    *"[path $STREAM]"*ERR*|*ERR*"[path $STREAM]"*)
      connected=""
      if [ -z "$warned" ]; then
        warned=1
        reason=$(printf '%s' "$line" | sed -E 's/^.*\[RTSP source\] //; s#(rtsps?://)[^@/ ]*@#\1***@#g')
        dialog "This Mac cannot get video from the camera yet. It keeps trying.

Reason: $reason

Check the RTSP address (open the relay again to change it) and that this Mac is on the camera's network." "OK" >/dev/null &
      fi ;;
    *"address already in use"*)
      dialog "Port $PORT is already used on this Mac (is the relay already open in another window?)." "OK" >/dev/null & ;;
  esac
done
