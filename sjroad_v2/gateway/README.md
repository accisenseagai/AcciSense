# Camera gateway

Browsers cannot play RTSP, and the accident detector has to see every camera. The gateway runs on the PC that runs the detector (the laptop). It turns each camera's RTSP address into HLS video for the dashboard and runs the accident scanner on every camera.

```
camera --RTSP--> MediaMTX (laptop) --HLS--> Tailscale Funnel (HTTPS) --> dashboard
                    |
                    +--RTSP 127.0.0.1:8554--> detect_accidents.py --> upload_supabase.py --> dashboard alerts

far camera --RTSP--> Mac relay (teammate's Mac) --RTSP over Tailscale--> MediaMTX (laptop) ...
```

## Run (laptop)

Double-click `gateway\accisense-gateway.exe`. A window shows the setup steps and does them in order:

1. **Supabase:** asks for the URL and service key if `sjroad_v2\supabase.env` is missing, and saves them there.
2. **MediaMTX:** downloads v1.21.4 once and checks its SHA-256.
3. **Tailscale:** an "Install Tailscale" button (winget) if it is missing. For sign-in and Funnel it shows the `login.tailscale.com` link to click, with the steps to follow, and continues by itself afterwards.
4. **Dashboard address:** saves the public `https://<pc>.<tailnet>.ts.net` address in the dashboard by itself, then checks once a minute that it reaches this PC.
5. **Camera sync and scanning:** every 10 seconds:
   - It keeps MediaMTX in sync with the RTSP addresses entered in the dashboard.
   - It starts `detect_accidents.py` on each streaming camera.
   - It uploads the camera's alerts with photo, clip and AI clip (`upload_supabase.py --camera <id> --min-age 20`).

The Cameras table shows each camera's video, scanner and last alert. Use the Scan checkbox to switch a camera's scanner off, for example when the laptop is short on GPU memory. Scanner output goes to `sjroad_v2\incidents_live\<camera>\` (`detector.log` holds its log). A scanner that stops is restarted after 10 s, then 20 s, 40 s, up to 2 min apart.

Closing the window stops everything it started (MediaMTX, the scanners): they are in the program's job object.

Windows SmartScreen may warn the first time because the exe is not signed: choose "More info" > "Run anyway".

From a terminal:

```powershell
.\gateway\accisense-gateway.exe --once          # one sync pass, printed, no window, no scanner
.\gateway\accisense-gateway.exe --no-tailscale  # keep the address set in the dashboard (for example a Cloudflare Tunnel)
```

## A camera somewhere else (teammate's Mac or Windows PC)

1. In the Tailscale admin page, invite the teammate's email to your tailnet (Users > Invite).
2. Send them the Mac app, `AcciSense-Relay.dmg` (dashboard: Settings › Integrations › Camera gateway › "Camera relay for Mac", or https://github.com/accisenseagai/Accisense/releases/download/mac-relay-latest/AcciSense-Relay.dmg). They drag it to Applications and open it (the first time: System Settings › Privacy & Security › Open Anyway, because it is not signed by Apple). Its window walks them through Tailscale and asks for the camera's RTSP address. The MediaMTX inside the app then pulls the camera and offers it on their Tailscale address only.
3. When the camera connects, the relay copies an address like `rtsp://100.x.x.x:8554/camera-1a2b3c4d` for them to send.
4. Paste that address as the camera's RTSP address in the dashboard (Footage › camera settings). The laptop's gateway pulls it, shows it on the dashboard and scans it.

The relay keeps the Mac awake while it runs. The window must stay open. Its settings live in `~/Library/Application Support/AcciSense Relay`.

On Windows they use `AcciSense-Relay-Windows.zip` instead (`AcciSense Relay.exe`, source `gateway\app\src\relay.rs`, same steps and window). It downloads MediaMTX once, keeps the PC awake while relaying, and keeps its settings in `%LOCALAPPDATA%\AcciSense Relay`. Its end-to-end test: `RELAY_TEST_CAMERA=rtsp://... cargo test --release --bin accisense-relay -- --ignored`.

Both relay apps and the gateway have a System / Light / Dark switch at the top right.

The Mac app's source is `gateway\mac-app` (SwiftUI). It cannot be built on Windows: every push that changes it is built, self-tested, launched and packed into the DMG on a GitHub Mac runner (`.github/workflows/mac-relay.yml`), which publishes it as the release `mac-relay-latest`. A failed build publishes its log as the pre-release `mac-relay-ci-log`. The older double-click script (`gateway\mac-relay`, in `AcciSense-Camera-Relay-Mac.zip`) still works and uses the same settings folder.

## Add a camera

In the dashboard, open Footage › the camera's settings icon (or "Set up camera"). Type the camera's RTSP address (or a YouTube live link, below), for example `rtsp://admin:password@192.168.1.64:554/Streaming/Channels/101`. Within about 10 seconds the gateway pulls it, fills in its stream address and marks it live. If the camera does not answer, it is marked offline and `mediamtx.log` says why, for example `dial tcp 192.168.1.64:554: i/o timeout` (this PC cannot reach the camera).

### YouTube live streams (public cameras)

Instead of an RTSP address, paste a YouTube live link (`https://www.youtube.com/watch?v=...`, `https://youtu.be/...`,
`https://www.youtube.com/live/...` or a channel's `https://www.youtube.com/@name/live`). The gateway looks up the
stream's HLS address with yt-dlp, has MediaMTX pull it like a camera, and scans it the same way. YouTube's addresses
expire, so it looks them up again every 3 hours, and every 2 minutes while the stream is not playing (for example
when it is not live). yt-dlp is taken from PATH, else downloaded once next to the gateway (a pinned version, checksum
checked). When YouTube changes and lookups fail, update yt-dlp (`yt-dlp -U`, or bump `YTDLP_VERSION` in `core.rs`).

## Several gateways (Windows and Mac)

Run a gateway on every PC that should relay or scan cameras, for example one next to each group of cameras, or a
second PC with a GPU to spread the accident scanning:

- Each gateway registers itself in the `gateways` table under an id kept in `gateway_id.txt` (its name is the
  computer's name). It checks in every 10 s with its CPU, RAM and GPU: the dashboard's
  System status page shows one card per gateway.
- A camera's settings have a **Gateway** choice once there are two. The chosen gateway pulls the camera, publishes it
  under its own Funnel address and runs the scanner on it. Cameras with no choice go to the **primary** gateway, the
  first one that was started (`gateways.is_primary`; only one can be primary).
- The primary gateway also keeps `alert_settings.stream_gateway_*` up to date, as a single gateway did before.

The Mac build is `AcciSense-Gateway-Mac.dmg` (release `mac-gateway-latest`, built by `.github/workflows/mac-gateway.yml`
from the same source; see `app/macos/README.txt`). It carries the scanner (detector, uploader, models) and, on first
run, installs its own Python, PyTorch, ultralytics, OpenCV and ffmpeg in `~/Library/Application Support/AcciSense`
(`app/src/bundle.rs`), so a Mac needs nothing else. It scans on the Mac's GPU (MPS) on Apple silicon.

## Notes

- **Who sees what:**
  - RTSP addresses usually contain the camera's password. Only admins can read them, in the `camera_sources` table.
  - Stream names include a random part, and only signed-in staff can see stream addresses.
- **What is exposed:**
  - Only HLS (port 8888) goes through Funnel.
  - The MediaMTX API (9997) and the scanner's RTSP feed (8554) stay on 127.0.0.1.
  - The Mac relay listens on its Tailscale address only.
- **Changing cameras:**
  - Deleting a camera, or clearing its RTSP address, removes it from MediaMTX and stops its scanner.
  - A "maintenance" status set by hand is left alone.
- **Alerts:** live alerts are real incidents. With alerts set to Live they send the SMS and calls.

## Build

The source is in `gateway\app` (Rust). No crate compiles C, so the Rust GNU toolchain is enough (no Visual Studio). It needs `dlltool.exe` on PATH, from MSYS2's `mingw-w64-ucrt-x86_64-binutils`.

```powershell
rustup default stable-x86_64-pc-windows-gnu
cd gateway\app
cargo test --release
cargo build --release
copy target\release\accisense-gateway.exe ..\
cd ..\..
venv\Scripts\python.exe gateway\make_zips.py    # the two downloads, into gateway\dist and the dashboard's downloads\
```
