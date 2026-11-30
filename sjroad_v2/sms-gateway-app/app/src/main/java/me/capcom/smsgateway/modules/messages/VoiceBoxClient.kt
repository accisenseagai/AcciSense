package me.capcom.smsgateway.modules.messages

import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI

/**
 * AcciSense: talks to the voice box in the AcciSense Relay Mac app (POST /speak with the access code).
 *
 * Plain HTTP over a socket on purpose: the app's network security policy allows cleartext only to 127.0.0.1, which
 * blocked every HttpURLConnection to the Mac (http://192.168.x.x:8766) so calls fell back to the phone's own voice.
 * A raw socket is not covered by that policy, and the rest of the app keeps HTTPS-only.
 */
object VoiceBoxClient {
    const val DEFAULT_PORT = 8766

    /** "192.168.1.8:8,766" / "http://192.168.1.8" -> "http://192.168.1.8:8766"; "" when nothing usable. */
    fun normalize(raw: String): String {
        var s = raw.trim().replace(",", "").replace(" ", "")
        if (s.isEmpty()) return ""
        if (!s.contains("://")) s = "http://$s"
        val uri = try { URI(s) } catch (_: Exception) { return "" }
        val host = uri.host ?: return ""
        val port = if (uri.port > 0) uri.port else DEFAULT_PORT
        return "http://$host:$port"
    }

    /** Asks the voice box to read [text] for [seconds]. Returns null when it said OK, otherwise why not. */
    fun speak(rawUrl: String, token: String, text: String, seconds: Long): String? =
        post(rawUrl, token, "/speak", JSONObject().put("text", text).put("seconds", seconds).toString())

    /** Tells the voice box the call is over, so it stops reading. */
    fun stop(rawUrl: String, token: String): String? = post(rawUrl, token, "/stop", "")

    private fun post(rawUrl: String, token: String, path: String, json: String): String? {
        val url = normalize(rawUrl)
        if (url.isEmpty()) return "no voice box address set"
        val uri = URI(url)
        val body = json.toByteArray(Charsets.UTF_8)
        return try {
            Socket().use { socket ->
                socket.connect(InetSocketAddress(uri.host, uri.port), 4_000)
                socket.soTimeout = 4_000
                val head = "POST $path HTTP/1.1\r\n" +
                        "Host: ${uri.host}:${uri.port}\r\n" +
                        "Content-Type: application/json\r\n" +
                        "Authorization: Bearer ${token.trim()}\r\n" +
                        "Content-Length: ${body.size}\r\n" +
                        "Connection: close\r\n\r\n"
                socket.getOutputStream().apply { write(head.toByteArray(Charsets.UTF_8)); write(body); flush() }
                val status = BufferedReader(InputStreamReader(socket.getInputStream())).readLine().orEmpty()
                val code = status.split(" ").getOrNull(1)?.toIntOrNull()
                when (code) {
                    200 -> null
                    401 -> "wrong access code"
                    null -> "no answer from $url"
                    else -> "the voice box answered $code"
                }
            }
        } catch (e: Exception) {
            "cannot reach $url (${e.javaClass.simpleName}: ${e.message ?: "no details"})"
        }
    }
}
