package me.capcom.smsgateway.modules.messages

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import kotlinx.coroutines.Dispatchers
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume

/**
 * AcciSense: reads an alert aloud during a call. Android gives apps no way to send audio into a phone call, so the
 * phone switches the call to its loudspeaker and speaks the words there (text-to-speech): the microphone carries them
 * to the person called. It sounds like someone talking next to the phone, so the gateway phone should sit somewhere
 * quiet. The app cannot tell when the call is answered, so the words repeat until [untilMs].
 */
internal class CallVoice(
    private val context: Context,
    private var mode: MessagesSettings.CallVoiceMode,
    private val boxUrl: String = "",
    private val boxToken: String = "",
) {

    /** Speaks [text] over and over until SystemClock.elapsedRealtime() reaches [untilMs]; returns then. */
    suspend fun speakUntil(text: String, untilMs: Long) {
        me.capcom.smsgateway.helpers.DebugLog.send(context, "call_audio", me.capcom.smsgateway.helpers.DebugLog.audioSnapshot(context).put("voice_mode", mode.name))
        if (mode == MessagesSettings.CallVoiceMode.Computer) {
            if (askComputer(text, untilMs)) {   // the computer speaks into the cable; the phone only keeps the call
                waitWhileInCall(untilMs)
                withContext(Dispatchers.IO) { VoiceBoxClient.stop(boxUrl, boxToken) }   // the call is over: the Mac stops too
                return
            }
            mode = MessagesSettings.CallVoiceMode.Alarm   // voice box unreachable: try the phone's own speaker
            me.capcom.smsgateway.helpers.DebugLog.send(context, "voicebox_fallback", JSONObject().put("now_using", "phone alarm voice (not heard in the call while the cable is plugged in)"))
        }
        val audio = context.getSystemService(AudioManager::class.java)
        val tts = withTimeoutOrNull(INIT_TIMEOUT_MS) { start() }
        if (tts == null) {   // no speech engine on this phone: the call still rings
            waitUntil(untilMs)
            return
        }
        try {
            // Sound played on the call's own path is the echo canceller's reference, so the phone removes it from the
            // microphone and the person called hears nothing. An alarm or media sound is not removed.
            val (usage, stream) = when (mode) {
                MessagesSettings.CallVoiceMode.Alarm, MessagesSettings.CallVoiceMode.AlarmSpeaker,
                MessagesSettings.CallVoiceMode.Computer ->
                    AudioAttributes.USAGE_ALARM to AudioManager.STREAM_ALARM
                MessagesSettings.CallVoiceMode.Media -> AudioAttributes.USAGE_MEDIA to AudioManager.STREAM_MUSIC
                MessagesSettings.CallVoiceMode.CallAudio -> AudioAttributes.USAGE_VOICE_COMMUNICATION to AudioManager.STREAM_VOICE_CALL
            }
            tts.setAudioAttributes(
                AudioAttributes.Builder().setUsage(usage).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
            )
            tts.setSpeechRate(0.9f)
            if (mode != MessagesSettings.CallVoiceMode.Alarm) speakerOn(audio)
            val volumeBefore = audio.getStreamVolume(stream)
            try {
                audio.setStreamVolume(stream, audio.getStreamMaxVolume(stream), 0)
            } catch (_: Throwable) {   // Do Not Disturb can refuse; speak at the volume it has
            }
            restoreVolume = { try { audio.setStreamVolume(stream, volumeBefore, 0) } catch (_: Throwable) {} }
            // until the time is up or the person hangs up, whichever comes first (a reading is cut off mid-sentence)
            while (SystemClock.elapsedRealtime() < untilMs && inCall()) {
                coroutineScope {
                    val reading = launch { withTimeoutOrNull(SPEAK_TIMEOUT_MS) { say(tts, text) } }
                    while (reading.isActive) {
                        if (!inCall()) { tts.stop(); reading.cancel() }
                        delay(300)
                    }
                }
                if (inCall()) delay(PAUSE_MS)
            }
        } finally {
            if (mode != MessagesSettings.CallVoiceMode.Alarm) speakerOff(audio)
            restoreVolume()
            tts.shutdown()
        }
    }

    private var restoreVolume: () -> Unit = {}

    /**
     * Asks the voice box (AcciSense Relay on a Mac) to read [text] aloud until the call ends. Its sound goes through an
     * audio cable into the phone's headset microphone, so it enters the call like a person speaking into a headset.
     */
    private suspend fun askComputer(text: String, untilMs: Long): Boolean = withContext(Dispatchers.IO) {
        if (boxUrl.isBlank()) return@withContext false
        val seconds = ((untilMs - SystemClock.elapsedRealtime()) / 1000).coerceAtLeast(5)
        val started = SystemClock.elapsedRealtime()
        val problem = VoiceBoxClient.speak(boxUrl, boxToken, text, seconds)
        if (problem != null) android.util.Log.w("CallVoice", "voice box: $problem")
        me.capcom.smsgateway.helpers.DebugLog.send(context, "voicebox_request", JSONObject()
            .put("url", VoiceBoxClient.normalize(boxUrl)).put("ok", problem == null).put("problem", problem ?: "")
            .put("ms", SystemClock.elapsedRealtime() - started).put("seconds", seconds).put("token_set", boxToken.isNotBlank()))
        problem == null
    }

    /** A call is still going (dialling, ringing or talking). */
    private fun inCall(): Boolean = try {
        context.getSystemService(android.telecom.TelecomManager::class.java).isInCall
    } catch (_: SecurityException) {   // no phone-state permission: the audio mode tells the same
        context.getSystemService(AudioManager::class.java).mode.let { it == AudioManager.MODE_IN_CALL || it == AudioManager.MODE_IN_COMMUNICATION }
    }

    private suspend fun waitWhileInCall(untilMs: Long) {
        while (SystemClock.elapsedRealtime() < untilMs && inCall()) delay(500)
    }

    private suspend fun waitUntil(untilMs: Long) {
        val left = untilMs - SystemClock.elapsedRealtime()
        if (left > 0) delay(left)
    }

    // TextToSpeech binds to the phone's speech engine; it answers on the main thread once ready.
    private suspend fun start(): TextToSpeech? = withContext(Dispatchers.Main) {
        suspendCancellableCoroutine { cont ->
            lateinit var engine: TextToSpeech
            engine = TextToSpeech(context) { status ->
                if (cont.isActive) cont.resume(if (status == TextToSpeech.SUCCESS) engine else null)
            }
            cont.invokeOnCancellation { engine.shutdown() }
        }
    }

    private suspend fun say(tts: TextToSpeech, text: String) = suspendCancellableCoroutine { cont ->
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {}
            override fun onDone(utteranceId: String?) { if (cont.isActive) cont.resume(Unit) }
            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) { if (cont.isActive) cont.resume(Unit) }
        })
        if (tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "accisense-alert") != TextToSpeech.SUCCESS && cont.isActive) {
            cont.resume(Unit)
        }
    }

    @Suppress("DEPRECATION")
    private fun speakerOn(audio: AudioManager) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                audio.availableCommunicationDevices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
                    ?.let { audio.setCommunicationDevice(it) }
            }
            audio.isSpeakerphoneOn = true
        } catch (_: Throwable) {
        }
    }

    @Suppress("DEPRECATION")
    private fun speakerOff(audio: AudioManager) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) audio.clearCommunicationDevice()
            audio.isSpeakerphoneOn = false
        } catch (_: Throwable) {
        }
    }

    private companion object {
        const val INIT_TIMEOUT_MS = 5_000L
        const val SPEAK_TIMEOUT_MS = 30_000L
        const val PAUSE_MS = 1_500L
    }
}
