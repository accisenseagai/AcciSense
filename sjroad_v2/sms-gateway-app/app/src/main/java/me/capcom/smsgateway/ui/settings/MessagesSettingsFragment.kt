package me.capcom.smsgateway.ui.settings

import android.app.TimePickerDialog
import android.content.SharedPreferences
import android.os.Bundle
import android.text.InputType
import androidx.preference.DropDownPreference
import androidx.preference.EditTextPreference
import androidx.preference.Preference
import me.capcom.smsgateway.R

class MessagesSettingsFragment : BasePreferenceFragment() {

    override fun onResume() {
        super.onResume()

        onPreferenceChanged.onSharedPreferenceChanged(
            preferenceManager.sharedPreferences,
            "messages.limit_period"
        )
        preferenceManager.sharedPreferences?.registerOnSharedPreferenceChangeListener(
            onPreferenceChanged
        )
    }

    override fun onPause() {
        preferenceManager.sharedPreferences?.unregisterOnSharedPreferenceChangeListener(
            onPreferenceChanged
        )

        super.onPause()
    }

    override fun onCreatePreferences(savedInstanceState: Bundle?, rootKey: String?) {
        setPreferencesFromResource(R.xml.messages_preferences, rootKey)
        labelSims()
        // the voice box address is stored cleaned up: "192.168.1.8:8,766" -> "http://192.168.1.8:8766"
        findPreference<EditTextPreference>("messages.voice_box_url")?.setOnPreferenceChangeListener { pref, value ->
            (pref as EditTextPreference).text = me.capcom.smsgateway.modules.messages.VoiceBoxClient.normalize(value as String)
            false
        }
        // the voice box access code is a secret: never shown on screen
        findPreference<EditTextPreference>("messages.voice_box_token")?.summaryProvider =
            Preference.SummaryProvider<EditTextPreference> { p ->
                getString(if (p.text.isNullOrEmpty()) R.string.not_set else R.string.hidden_value_set)
            }
    }

    // AcciSense: "SIM 1" -> "SIM 1 · Smart", and "(not in this phone)" for an empty slot
    private fun labelSims() {
        val pref = findPreference<DropDownPreference>("messages.sim_selection_mode") ?: return
        val sims = me.capcom.smsgateway.helpers.SubscriptionsHelper.getActiveSimCards(requireContext()).associateBy { it.slotIndex }
        pref.entries = pref.entries.mapIndexed { i, title ->
            val slot = pref.entryValues[i].toString().removePrefix("Sim").toIntOrNull()?.minus(1)
            when {
                slot == null -> title
                sims[slot] != null -> listOfNotNull("SIM ${slot + 1}", sims[slot]?.carrierName, sims[slot]?.phoneNumber).joinToString(" · ")
                else -> "SIM ${slot + 1} (not in this phone)"
            }
        }.toTypedArray()
    }

    override fun onPreferenceTreeClick(preference: Preference): Boolean {
        if (preference.key == "transient.voice_box_test") {
            val prefs = preferenceManager.sharedPreferences
            val url = prefs?.getString("messages.voice_box_url", "").orEmpty()
            val token = prefs?.getString("messages.voice_box_token", "").orEmpty()
            showToast(R.string.voice_box_testing)
            val appContext = requireContext().applicationContext
            Thread {
                val started = android.os.SystemClock.elapsedRealtime()
                val problem = me.capcom.smsgateway.modules.messages.VoiceBoxClient.speak(
                    url, token, "This is an AcciSense voice box test from the gateway phone.", 6
                )
                me.capcom.smsgateway.helpers.DebugLog.send(appContext, "voicebox_test", me.capcom.smsgateway.helpers.DebugLog.audioSnapshot(appContext)
                    .put("url", me.capcom.smsgateway.modules.messages.VoiceBoxClient.normalize(url)).put("ok", problem == null)
                    .put("problem", problem ?: "").put("ms", android.os.SystemClock.elapsedRealtime() - started).put("token_set", token.isNotBlank()))
                android.os.Handler(android.os.Looper.getMainLooper()).post {
                    android.widget.Toast.makeText(
                        appContext,
                        if (problem == null) appContext.getString(R.string.voice_box_test_ok)
                        else appContext.getString(R.string.voice_box_test_failed, problem),
                        android.widget.Toast.LENGTH_LONG
                    ).show()
                }
            }.start()
            return true
        }
        return super.onPreferenceTreeClick(preference)
    }

    override fun onDisplayPreferenceDialog(preference: Preference) {
        when (preference.key) {
            "messages.voice_box_token" -> (preference as EditTextPreference).setOnBindEditTextListener {
                it.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                it.setSelectAllOnFocus(true)
                it.selectAll()
            }

            "messages.voice_box_url" -> (preference as EditTextPreference).setOnBindEditTextListener {
                it.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            }

            "messages.limit_value",
            "messages.log_lifetime_days",
            "messages.send_interval_min",
            "messages.send_interval_max" -> {
                (preference as EditTextPreference).setOnBindEditTextListener {
                    it.inputType = InputType.TYPE_CLASS_NUMBER
                    it.setSelectAllOnFocus(true)
                    it.selectAll()
                }
            }

            "messages.work_hours_start", "messages.work_hours_end" -> {
                val pref = preference as EditTextPreference
                val currentText = pref.text ?: "09:00"
                val parts = currentText.split(":")
                val hour = parts.getOrNull(0)?.toIntOrNull()?.coerceIn(0, 23) ?: 9
                val minute = parts.getOrNull(1)?.toIntOrNull()?.coerceIn(0, 59) ?: 0

                TimePickerDialog(
                    requireContext(),
                    { _, h, m ->
                        pref.text = String.format(java.util.Locale.US, "%02d:%02d", h, m)
                    },
                    hour,
                    minute,
                    true
                ).show()
                return
            }
        }

        super.onDisplayPreferenceDialog(preference)
    }

    private val onPreferenceChanged =
        SharedPreferences.OnSharedPreferenceChangeListener { sharedPreferences, key ->
            if (key == "messages.limit_period") {
                findPreference<EditTextPreference>("messages.limit_value")?.isEnabled =
                    sharedPreferences?.getString(key, "Disabled") != "Disabled"
            }
        }
}