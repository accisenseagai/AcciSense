AcciSense Camera Relay (Windows)
================================

Lets the AcciSense laptop watch a camera that only this PC can reach. The video goes privately through
Tailscale to the AcciSense team. It is not put on the internet or on this PC's local network.

Start it
  1. Unzip this file anywhere (for example Documents) and double-click "AcciSense Relay.exe".
     If Windows SmartScreen warns (the app is not signed): More info > Run anyway.
  2. Follow the window:
       Step 1 installs Tailscale (button in the app; click Yes if Windows asks).
       Step 2 signs in to Tailscale: accept the Tailscale invite email from the AcciSense team first,
              then press Sign in and use that email in the browser page that opens.
       Step 3 asks for the camera's RTSP address, for example
              rtsp://admin:password@192.168.1.64:554/Streaming/Channels/101  - then press Start relay.
  3. If Windows Firewall asks about "mediamtx", allow it (private networks).
  4. When the camera connects, copy the address the window shows (like rtsp://100.x.x.x:8554/camera-1a2b3c4d)
     and send it to the AcciSense team.

Keep it running
  Leave the window open and the PC on and connected to the camera's network. The PC is kept awake while the
  relay runs. Closing the window stops the relay. Next time, open it and press Start relay: it remembers the
  camera, and the address stays the same. The theme switch (System / Light / Dark) is at the top right.

Settings are kept in %LOCALAPPDATA%\AcciSense Relay (the camera address and password are in camera.txt).
