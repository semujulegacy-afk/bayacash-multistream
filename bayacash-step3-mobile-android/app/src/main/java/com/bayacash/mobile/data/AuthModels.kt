package com.bayacash.mobile.data

// Mirrors POST /api/auth/login on the Step 1 backend (routes/auth.js) —
// see that file's header comment for the JWT contract this app relies on.

data class LoginRequest(
    val email: String,
    val password: String,
    val totpCode: String? = null,
)

data class LoginResponse(
    val success: Boolean,
    val token: String? = null,
    val creator: Creator? = null,
    // Present (and true) instead of a token when the account has 2FA
    // enabled and no code was supplied yet — the backend's distinct
    // "ask for a code, don't say invalid password" response shape.
    val requiresTotp: Boolean = false,
    val message: String? = null,
)

data class Creator(
    val username: String,
    val country: String,
    val currency: String,
    val balance: String? = null,
    val payoutHandle: String? = null,
)
