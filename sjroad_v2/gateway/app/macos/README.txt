AcciSense Gateway for Mac
=========================

The same camera gateway as accisense-gateway.exe on Windows, with the accident scanner inside. It relays cameras to
the AcciSense dashboard over Tailscale Funnel and runs the accident detector on them. Several gateways (Windows PCs
and Macs) can run at once: each appears on the dashboard's System status page, and each camera's settings pick the
gateway that runs it.

1. Drag "AcciSense Gateway" to Applications, then open it. The first time, macOS blocks it because it is not
   notarized: open System Settings > Privacy & Security and click "Open Anyway" (or right-click the app > Open).
2. The window walks through the Supabase key, MediaMTX (downloaded once), Tailscale (install it from the App Store
   or tailscale.com/download/mac, then sign in) and Funnel.
3. First run only: the "Accident scanner" step installs the scanner's Python, PyTorch, ultralytics, OpenCV and ffmpeg
   (about 1.5 GB, a few minutes; progress shows in that step). Cameras already stream meanwhile; scanning starts when
   it is done.
4. In the dashboard, open a camera's settings and choose this Mac under "Gateway". Cameras with no gateway chosen
   run on the primary gateway (the first one that was started).

Apple silicon (M1 or later) runs the scanner on its GPU. An Intel Mac runs it on the CPU: fine for relaying video,
too slow for live scanning.

Everything the gateway keeps (scanner Python, logs, alerts, settings) is in
~/Library/Application Support/AcciSense. Delete that folder to start over.

Closing the window stops everything the gateway started (MediaMTX, the scanners).
