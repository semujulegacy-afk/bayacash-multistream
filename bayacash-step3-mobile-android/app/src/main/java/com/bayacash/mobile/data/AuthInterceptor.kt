package com.bayacash.mobile.data

import okhttp3.Interceptor
import okhttp3.Response

// AuthApi (login) needs no token — this interceptor is only ever attached
// to the RelayApi client (NetworkModule.createRelayApi()). A missing
// token still lets the request through unmodified rather than throwing
// here; the backend's verifyToken middleware is the actual authority and
// returns a normal 401 the repository layer already knows how to surface
// (see RelayRepository's genericErrorFor, mirroring AuthRepository's).
class AuthInterceptor(private val tokenStore: TokenStore) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val original = chain.request()
        val token = tokenStore.token()
        val request = if (token != null) {
            original.newBuilder().addHeader("Authorization", "Bearer $token").build()
        } else {
            original
        }
        return chain.proceed(request)
    }
}
