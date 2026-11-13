package edu.iter.eduhub.core.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import edu.iter.eduhub.core.model.AppSession
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

class SessionStore(context: Context) {
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    private fun openPreferences(): SharedPreferences {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()

        return EncryptedSharedPreferences.create(
            context,
            PREFS_NAME,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
    }

    // Creating the encrypted store throws when the Keystore key no longer matches the file
    // (for example after the app data was restored onto a new device). That used to crash
    // the app on launch. Discard the unreadable store once and start signed out instead.
    private val sharedPreferences: SharedPreferences? by lazy {
        try {
            openPreferences()
        } catch (firstFailure: Exception) {
            runCatching { context.deleteSharedPreferences(PREFS_NAME) }
            runCatching { openPreferences() }.getOrNull()
        }
    }

    fun readSession(): AppSession? {
        val raw = runCatching { sharedPreferences?.getString(KEY_SESSION, null) }.getOrNull() ?: return null
        return runCatching { json.decodeFromString(AppSession.serializer(), raw) }.getOrNull()
    }

    fun writeSession(session: AppSession) {
        sharedPreferences?.edit()?.putString(KEY_SESSION, json.encodeToString(session))?.apply()
    }

    fun clear() {
        sharedPreferences?.edit()?.remove(KEY_SESSION)?.apply()
    }

    companion object {
        private const val PREFS_NAME = "iter_eduhub_secure_session"
        private const val KEY_SESSION = "session_json"
    }
}
