AcciSense Camera Relay (Mac)
============================

Lets the AcciSense laptop watch a camera that only this Mac can reach. The video goes privately through
Tailscale to the AcciSense team. It is not put on the internet or on this Mac's local network.

Before you start
  - Accept the Tailscale invite email from the AcciSense team.
  - Have the camera's RTSP address, for example rtsp://admin:password@192.168.1.64:554/Streaming/Channels/101

Start it
  1. Unzip this file and double-click "Start AcciSense Relay.command".

     The first time, macOS blocks it because it is not from the App Store. Allow it in one of these ways:
       a. Right-click the file > Open > Open.
       b. If there is no Open button: System Settings > Privacy & Security, scroll down,
          click "Open Anyway" next to "Start AcciSense Relay.command", then double-click it again.
       c. Or open Terminal, type   bash   and a space, drag the file into the Terminal window, press Return.

  2. Follow the windows that appear:
       Step 1 installs Tailscale (if it is missing).
       Step 2 signs in to Tailscale with the invited email.
       Step 3 asks for the camera's RTSP address.

  3. If macOS asks whether "mediamtx" may accept incoming network connections, click Allow.

  4. When the camera connects, a window shows the relay address, for example
        rtsp://100.101.102.103:8554/camera-1a2b3c4d
     It is already copied: paste it in a message to the AcciSense team.

Keep it running
  - Leave the Terminal window open and the Mac on and connected to the camera's network.
    The Mac is kept awake while the relay runs. Closing the lid may still put it to sleep.
  - To stop: close the Terminal window.
  - Next time, just double-click the file again. It remembers the camera, and the address stays the same.
  - To change the camera address, start it again and type the new one in step 3.

Where things are kept: ~/Library/Application Support/AcciSense Relay
  (camera.txt holds the camera address and password; only your Mac user can read it)
