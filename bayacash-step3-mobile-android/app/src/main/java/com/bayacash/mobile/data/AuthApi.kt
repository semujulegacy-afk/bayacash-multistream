package com.bayacash.mobile.data

import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.POST

// Only what Step 3 needs. Destination CRUD (POST/GET/PATCH/DELETE
// /api/relay/destinations) and the multistream subscription endpoints
// belong to Step 4, which wires this app into the Step 2 relay — see the
// blueprint. Adding them here now, unused, would just be dead surface
// area to keep in sync until then.
interface AuthApi {
    @POST("/api/auth/login")
    suspend fun login(@Body request: LoginRequest): Response<LoginResponse>
}
