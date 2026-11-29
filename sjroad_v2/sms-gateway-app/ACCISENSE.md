# AcciSense Gateway (Android)

A copy of [SMS Gateway for Android](https://github.com/capcom6/android-sms-gateway) by capcom6 (Apache License 2.0,
see LICENSE), taken at upstream commit `6aacabe38b5421e62a97988024ddb18bec9ddd64`, with one addition for AcciSense: **calls**.

## What was added
- A text message whose text starts with `[call]` is not texted: the phone rings each recipient from its SIM and hangs
  up after 30 seconds (`CALL_RING_MS`). It is an alarm that goes with the alert SMS: Android gives apps no way to play
  a spoken message into a call. It travels like any other message (local API or the public cloud server), so the
  cloud server needs no change. Code: `MessagesService.placeCalls`, constants in `modules/messages/Module.kt`.
- Permissions CALL_PHONE and ANSWER_PHONE_CALLS (hang up, Android 9+), asked together with the SMS permissions.
- Its own app id, `ai.accisense.smsgateway` (name "AcciSense Gateway"), so it installs next to the official app.
- No Firebase project: this build has no google-services.json, so push goes over the app's SSE connection instead of
  FCM (`PushService.register`). Messages arrive the same way, with a persistent notification while it runs.
- Signing: the CI workflow writes `app/accisense-gateway.jks` (alias and passwords `accisense`) from the repo secret
  `GATEWAY_KEYSTORE_B64`, or makes a new key when the secret is not set. The key is not in git. With the secret, each
  build installs over the last one; without it, uninstall the old app before installing a newer APK.

## Build
GitHub Actions (`.github/workflows/sms-gateway-app.yml`) builds `assembleDebug` on every change in this folder and
publishes `AcciSense-Gateway.apk` as the release `sms-gateway-latest`.

## Spoken alerts

A call reads the words after `[call]` aloud: the phone puts the call on its loudspeaker and speaks them with the phone's
text-to-speech engine, repeating them until it hangs up (45 s). Android lets no app send audio into a call, so the
microphone carries the speaker's sound: keep the gateway phone somewhere quiet, with its volume up.

Phones remove their own call audio from the microphone (echo cancellation), so by default the words play as an
alarm sound, which the microphone keeps. Settings > Messages > "How calls play the spoken alert" switches between
alarm sound, alarm + speakerphone, media + speakerphone, and the call's own audio, for phones that behave differently.

## Spoken alerts through an audio cable (voice box)

Phones filter their own speaker out of calls, so the dependable way is a cable: from a Mac's headphone jack into this
phone's headset microphone (TRRS headset splitter). Turn on "Voice box" in the AcciSense Relay Mac app, then in this
app set "How calls play the spoken alert" to "Audio cable from a computer" and enter the Mac's address and access code.
For each call the app sends `POST <address>/speak {"text", "seconds"}` and the Mac reads the alert into the cable; if
the Mac does not answer, the phone falls back to its own alarm-sound reading.

## Which SIM

Settings > Messages > "SIM for texts and calls": the phone's default, round robin, random, or always SIM 1, 2 or 3 (each
listed with its carrier). Calls use the chosen SIM on Android 11 and later; older phones use the default calling SIM.

## Send a call
```
curl -X POST -u "USERNAME:PASSWORD" -H "Content-Type: application/json"   -d '{"textMessage":{"text":"[call] AcciSense alert"},"phoneNumbers":["+639171234567"]}'   https://api.sms-gate.app/3rdparty/v1/messages
```
