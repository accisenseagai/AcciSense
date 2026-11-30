package me.capcom.smsgateway.helpers

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import androidx.preference.PreferenceManager
import me.capcom.smsgateway.BuildConfig
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * AcciSense diagnostics: what the app does with calls and the voice box goes to Supabase (public.debug_events), so the
 * team can see why a spoken call failed without the phone in hand. Insert-only with the public key; only staff read
 * it. Never sends passwords, access codes or full phone numbers. Off with Settings > Advanced > Send diagnostics.
 */
object DebugLog {
    private const val ENDPOINT = "https://ffaoqffqrydnyikjctph.supabase.co/rest/v1/debug_events"
    private const val KEY = "sb_publishable_PKvqvrf8Flx1TC9HCbwU-A_ZZjv5-fW"   // public key: can only add rows here
    const val PREF = "debug.diagnostics"
    private val sender = Executors.newSingleThreadExecutor()

    val device: String get() = "${Build.MANUFACTURER} ${Build.MODEL} · Android ${Build.VERSION.RELEASE} · app ${BuildConfig.VERSION_NAME}"

    fun enabled(context: Context): Boolean =
        PreferenceManager.getDefaultSharedPreferences(context).getBoolean(PREF, true)

    /** Sends one event in the background; never throws. */
    fun send(context: Context, kind: String, detail: JSONObject = JSONObject()) {
        if (!enabled(context)) return
        val body = JSONObject().put("source", "phone").put("device", device.take(120)).put("kind", kind.take(60)).put("detail", detail)
        sender.execute {
            try {
                val conn = URL(ENDPOINT).openConnection() as HttpURLConnection
                conn.requestMethod = "POST"
                conn.connectTimeout = 8_000
                conn.readTimeout = 8_000
                conn.doOutput = true
                conn.setRequestProperty("apikey", KEY)
                conn.setRequestProperty("Content-Type", "application/json")
                conn.setRequestProperty("Prefer", "return=minimal")
                conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
                conn.responseCode
                conn.disconnect()
            } catch (_: Throwable) {
            }
        }
    }

    /** "+639171234567" -> "…567": enough to tell calls apart, not enough to identify anyone. */
    fun maskNumber(number: String): String = "…" + number.filter { it.isDigit() }.takeLast(3)

    /** Where call audio goes right now: the mode, speaker, mute, volumes and every input/output device the phone sees. */
    @android.annotation.SuppressLint("NewApi")
    fun audioSnapshot(context: Context): JSONObject {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return JSONObject().put("sdk", Build.VERSION.SDK_INT)
        val audio = context.getSystemService(AudioManager::class.java)
        val out = JSONObject()
        try {
            out.put("mode", when (audio.mode) {
                AudioManager.MODE_IN_CALL -> "in_call"; AudioManager.MODE_IN_COMMUNICATION -> "in_communication"
                AudioManager.MODE_RINGTONE -> "ringtone"; AudioManager.MODE_NORMAL -> "normal"; else -> audio.mode.toString()
            })
            @Suppress("DEPRECATION")
            out.put("speakerphone", audio.isSpeakerphoneOn)
            out.put("mic_muted", audio.isMicrophoneMute)
            out.put("call_volume", "${audio.getStreamVolume(AudioManager.STREAM_VOICE_CALL)}/${audio.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL)}")
            out.put("alarm_volume", "${audio.getStreamVolume(AudioManager.STREAM_ALARM)}/${audio.getStreamMaxVolume(AudioManager.STREAM_ALARM)}")
            out.put("inputs", JSONArray(audio.getDevices(AudioManager.GET_DEVICES_INPUTS).map { deviceName(it) }))
            out.put("outputs", JSONArray(audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { deviceName(it) }))
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                out.put("call_device", audio.communicationDevice?.let { deviceName(it) } ?: "none")
            }
            // a wired headset WITH a microphone is what the voice box cable must look like to the phone
            out.put("wired_headset_mic", audio.getDevices(AudioManager.GET_DEVICES_INPUTS).any { it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET || it.type == AudioDeviceInfo.TYPE_USB_HEADSET })
        } catch (e: Throwable) {
            out.put("error", e.toString())
        }
        return out
    }

    @android.annotation.SuppressLint("NewApi")
    private fun deviceName(d: AudioDeviceInfo): String {
        val type = when (d.type) {
            AudioDeviceInfo.TYPE_BUILTIN_MIC -> "builtin_mic"; AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "builtin_speaker"
            AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "earpiece"; AudioDeviceInfo.TYPE_WIRED_HEADSET -> "wired_headset"
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "wired_headphones"; AudioDeviceInfo.TYPE_USB_HEADSET -> "usb_headset"
            AudioDeviceInfo.TYPE_USB_DEVICE -> "usb_device"; AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "bluetooth_sco"
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP -> "bluetooth_a2dp"; AudioDeviceInfo.TYPE_TELEPHONY -> "telephony"
            else -> "type_${d.type}"
        }
        return "$type (${d.productName})"
    }
}
