# Camera gateway

Browsers cannot play RTSP. The gateway runs on a PC on the same network as the cameras. It turns each camera's RTSP address into HLS video that the dashboard can play.

```
camera --RTSP--> MediaMTX (this PC) --HLS--> Tailscale Funnel (HTTPS) --> dashboard
                    ^
       accisense-gateway.exe sets it all up, then keeps MediaMTX in sync with the RTSP addresses admins enter in the dashboard
```

## Run

Double-click `gateway\accisense-gateway.exe`. That is the whole setup. On the first run it:

1. asks for the Supabase URL and service key if `sjroad_v2\supabase.env` is missing, and saves them there (the same file `upload_supabase.py` uses),
2. downloads MediaMTX v1.21.4 and checks its SHA-256 before installing it,
3. installs Tailscale with winget if it is missing (it asks first), opens the browser to sign in, and turns on Funnel for the video port. If Tailscale prints a `login.tailscale.com/f/funnel...` link, open it and allow Funnel,
4. saves the public `https://<pc>.<tailnet>.ts.net` address in the dashboard by itself,
5. starts MediaMTX (its output goes to `gateway\mediamtx.log`) and syncs every 10 seconds.

Later runs skip what is already done and start in a few seconds. Stop it with Ctrl+C or by closing the window: MediaMTX stops with it.

Windows SmartScreen may warn the first time because the exe is not signed: choose "More info" > "Run anyway".

Options, from a terminal:

```powershell
.\gateway\accisense-gateway.exe --once          # one sync pass, then exit: for testing
.\gateway\accisense-gateway.exe --no-tailscale  # keep the address set in the dashboard (for example a Cloudflare Tunnel)
```

## Add a camera

In the dashboard, open Footage › the camera's settings icon (or "Set up camera"). Type the camera's RTSP address, for example `rtsp://admin:password@192.168.1.64:554/Streaming/Channels/101`.

Within about 10 seconds the gateway:
- starts pulling the camera,
- fills in its stream address,
- marks it live, or offline if the camera does not answer. `mediamtx.log` says why (for example `dial tcp 192.168.1.64:554: i/o timeout`: this PC cannot reach the camera).

## Notes

- **Who sees what:**
  - RTSP addresses usually contain the camera's password. Only admins can read them, in the `camera_sources` table.
  - Stream names include a random part, and only signed-in staff can see stream addresses.
- **What is exposed:** only HLS (port 8888) goes through the tunnel. The MediaMTX API (127.0.0.1:9997) stays on this PC.
- **Address check:** once a minute the gateway opens the dashboard's gateway address and checks that this PC's MediaMTX answers. Settings › Integrations shows "Address not reachable" and the reason if not.
- **Changing cameras:**
  - Deleting a camera in the dashboard, or clearing its RTSP address, removes it from MediaMTX.
  - A "maintenance" status set by hand is left alone.
- **Restarts:** MediaMTX forgets API changes when it restarts. The gateway puts them back on its next pass, and restarts MediaMTX if it stops.

## Build

The source is in `gateway\app` (Rust). No crate compiles C, so the Rust GNU toolchain is enough (no Visual Studio):

```powershell
rustup default stable-x86_64-pc-windows-gnu
cd gateway\app
cargo test --release
cargo build --release
copy target\release\accisense-gateway.exe ..\
```

The GNU toolchain needs `dlltool.exe` on PATH (from MSYS2's `mingw-w64-ucrt-x86_64-binutils`).
