package com.bayacash.mobile.data

// Thin wrapper turning AuthApi's Retrofit Response into a small sealed
// result the ViewModel can switch on without HTTP-status knowledge
// leaking into the UI layer.
sealed class LoginResult {
    data class Success(val token: String, val creator: Creator) : LoginResult()
    // Password was correct but the account has 2FA enabled and no code
    // was supplied — backend signals this with 200 + requiresTotp:true,
    // not an error status, precisely so the UI can prompt for a code
    // instead of showing "invalid email or password" (see routes/auth.js).
    object RequiresTotp : LoginResult()
    data class Failure(val message: String) : LoginResult()
}

class AuthRepository(
    private val api: AuthApi,
    private val tokenStore: TokenStore,
) {
    suspend fun login(email: String, password: String, totpCode: String? = null): LoginResult {
        return try {
            val response = api.login(LoginRequest(email = email.trim(), password = password, totpCode = totpCode))
            val body = response.body()

            when {
                response.isSuccessful && body?.requiresTotp == true -> LoginResult.RequiresTotp
                response.isSuccessful && body?.success == true && body.token != null && body.creator != null -> {
                    tokenStore.saveSession(body.token, body.creator.username)
                    LoginResult.Success(body.token, body.creator)
                }
                else -> LoginResult.Failure(body?.message ?: genericErrorFor(response.code()))
            }
        } catch (e: Exception) {
            // Network failure, timeout, malformed JSON, etc. — never leak
            // the exception message verbatim to the UI (could contain a
            // raw stack/URL); keep it generic and let logging (not built
            // in this MVP) carry the detail if that's added later.
            LoginResult.Failure("Couldn't reach BayaCash. Check your connection and try again.")
        }
    }

    fun logout() = tokenStore.clear()
    fun isLoggedIn(): Boolean = tokenStore.isLoggedIn()
    fun currentUsername(): String? = tokenStore.username()

    private fun genericErrorFor(httpCode: Int): String = when (httpCode) {
        401 -> "Invalid email or password."
        403 -> "Please verify your email before logging in."
        else -> "Something went wrong. Please try again."
    }
}
