package com.bayacash.mobile.data

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

// Backend JWTs expire after 24h (see routes/auth.js's header comment) and
// carry no refresh mechanism yet — this store just persists whatever was
// issued at last login; AuthRepository below is responsible for treating
// a 401 from any future authenticated call as "log the creator out",
// once Step 4 adds calls that actually need the token.
class TokenStore(context: Context) {

    private val masterKey = MasterKey.Builder(context)
        .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
        .build()

    private val prefs = EncryptedSharedPreferences.create(
        context,
        "bayacash_auth",
        masterKey,
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )

    fun saveSession(token: String, username: String) {
        prefs.edit()
            .putString(KEY_TOKEN, token)
            .putString(KEY_USERNAME, username)
            .apply()
    }

    fun token(): String? = prefs.getString(KEY_TOKEN, null)
    fun username(): String? = prefs.getString(KEY_USERNAME, null)
    fun isLoggedIn(): Boolean = token() != null

    fun clear() {
        prefs.edit().clear().apply()
    }

    private companion object {
        const val KEY_TOKEN = "jwt_token"
        const val KEY_USERNAME = "username"
    }
}
