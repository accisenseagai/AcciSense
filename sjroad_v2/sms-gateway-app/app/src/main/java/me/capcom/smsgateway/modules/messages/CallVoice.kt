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
import kotlinx.coroutines.delay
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
internal class CallVoice(private val context: Context, private val mode: MessagesSettings.CallVoiceMode) {

    /** Speaks [text] over and over until SystemClock.elapsedRealtime() reaches [untilMs]; returns then. */
    suspend fun speakUntil(text: String, untilMs: Long) {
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
                MessagesSettings.CallVoiceMode.Alarm, MessagesSettings.CallVoiceMode.AlarmSpeaker ->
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
            while (SystemClock.elapsedRealtime() < untilMs) {
                withTimeoutOrNull(SPEAK_TIMEOUT_MS) { say(tts, text) }
                delay(PAUSE_MS)
            }
        } finally {
            if (mode != MessagesSettings.CallVoiceMode.Alarm) speakerOff(audio)
            restoreVolume()
            tts.shutdown()
        }
    }

    private var restoreVolume: () -> Unit = {}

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
