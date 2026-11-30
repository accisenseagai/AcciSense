AcciSense Camera Relay (Mac)
============================

Lets the AcciSense laptop watch a camera that only this Mac can reach. The video goes privately through
Tailscale to the AcciSense team. It is not put on the internet or on this Mac's local network.

Install
  1. Drag "AcciSense Relay" onto the Applications folder in this window.
  2. Open it from Applications. The first time, macOS blocks it because it is not from the App Store:
       System Settings > Privacy & Security, scroll down, click "Open Anyway" next to "AcciSense Relay",
       then open it again and click Open.

Use
  The window walks you through it:
    1. Install Tailscale (button in the app).
    2. Accept the Tailscale invite email from the AcciSense team, then sign in to Tailscale.
    3. Type the camera's RTSP address, for example rtsp://admin:password@192.168.1.64:554/Streaming/Channels/101,
       and press Start relay.
  If macOS asks whether "mediamtx" may accept incoming network connections, click Allow.
  When the camera connects, the address to send (like rtsp://100.x.x.x:8554/camera-1a2b3c4d) is copied for you.
  Paste it in a message to the AcciSense team.

Keep it running
  Leave the app open and the Mac on and connected to the camera's network. The Mac is kept awake while the
  relay runs; closing the lid may still put it to sleep. Quitting the app stops the relay. Next time, open it
  and press Start relay: it remembers the camera, and the address stays the same.

Settings are kept in ~/Library/Application Support/AcciSense Relay (the camera address and password are in
camera.txt, readable only by your Mac user).

Voice box (spoken calls): turn it on in the app, run an audio cable from this Mac's headphone jack into the AcciSense
Gateway phone's headset microphone (TRRS headset splitter), and enter the address and access code it shows in the
phone app under Settings > Texts and calls > Spoken calls, then tap Test voice box.
Without a cable, place the phone next to this Mac's speakers instead (some room noise gets into the call). When the phone calls a responder, this Mac reads the alert into the call.
