# Camera gateway

Browsers cannot play RTSP. The gateway runs on a PC on the same network as the cameras. It turns each camera's RTSP address into HLS video that the dashboard can play.

```
camera --RTSP--> MediaMTX (this PC) --HLS--> Tailscale Funnel (HTTPS) --> dashboard
                    ^
       stream_gateway.py keeps MediaMTX in sync with the RTSP addresses admins enter in the dashboard
```

## Set up once

1. `sjroad_v2/supabase.env` must hold `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`. This is the same file `upload_supabase.py` uses.
2. Install [Tailscale](https://tailscale.com/download) on this PC and sign in.
3. Publish the HLS port over HTTPS:
   ```powershell
   tailscale funnel --bg 8888
   ```
   The command prints the address, for example `https://camera-pc.your-tailnet.ts.net`. Funnel is free, stays on across reboots, and is turned off with `tailscale funnel --bg 8888 off`.
4. In the dashboard, open Settings › Integrations › Camera gateway and paste that address.

## Run

Double-click `gateway\start_gateway.bat`, or run it from the `sjroad_v2` folder:

```powershell
.\gateway\start_gateway.bat
```

(The `.bat` starts `start_gateway.ps1`. Windows blocks `.ps1` files by default, and the `.bat` gets past that for this run only.)

- **First run:** it downloads MediaMTX v1.21.4 and checks its SHA-256 before installing it.
- **Every run:** it starts MediaMTX and `stream_gateway.py`, installing the Python package `requests` first if it is missing. Ctrl+C stops both.

## Add a camera

In the dashboard, open Footage › the camera's settings icon (or "Set up camera"). Type the camera's RTSP address, for example `rtsp://admin:password@192.168.1.64:554/Streaming/Channels/101`.

Within about 10 seconds the gateway:
- starts pulling the camera,
- fills in its stream address,
- marks it live, or offline if the camera does not answer.

## Notes

- **Who sees what:**
  - RTSP addresses usually contain the camera's password. Only admins can read them, in the `camera_sources` table.
  - Stream names include a random part, and only signed-in staff can see stream addresses.
- **What is exposed:** only HLS (port 8888) goes through the tunnel. The MediaMTX API (127.0.0.1:9997) stays on this PC.
- **Changing cameras:**
  - Deleting a camera in the dashboard, or clearing its RTSP address, removes it from MediaMTX.
  - A "maintenance" status set by hand is left alone.
- **Restarts:** MediaMTX forgets API changes when it restarts. The script puts them back on its next pass.
- **Checking the script:** `python gateway\stream_gateway.py --once` makes one pass and prints what it changed.
