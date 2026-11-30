AcciSense Gateway for Mac
=========================

The same camera gateway as accisense-gateway.exe on Windows. It relays cameras to the AcciSense dashboard over
Tailscale Funnel and runs the accident detector on them. Several gateways (Windows PCs and Macs) can run at once:
each appears on the dashboard's System status page, and each camera's settings pick the gateway that runs it.

1. Put "AcciSense Gateway.app" in the sjroad_v2/gateway folder (the folder with mediamtx.yml), next to the
   accident detector. Without the detector next to it, the gateway still relays video but does not scan it.
2. For the accident scanner, set up Python once in sjroad_v2:
     python3 -m venv venv && venv/bin/pip install -r requirements.txt
   It runs on the Mac's GPU (Apple silicon, "mps") when available, otherwise on the CPU (slow). Also install ffmpeg
   (brew install ffmpeg).
3. Open the app. The first time, macOS blocks it because it is not notarized: open System Settings > Privacy &
   Security and click "Open Anyway", or right-click the app and choose Open.
4. The window walks through the Supabase key, MediaMTX (downloaded once), Tailscale (install it from the App Store
   or tailscale.com/download/mac, then sign in) and Funnel.
5. In the dashboard, open a camera's settings and choose this Mac under "Gateway". Cameras with no gateway chosen
   run on the primary gateway (the first one that was started).

Closing the window stops everything the gateway started (MediaMTX, the scanners).
