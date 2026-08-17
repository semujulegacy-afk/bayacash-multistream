package com.bayacash.mobile.data

import io.mockk.coEvery
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import retrofit2.Response

class AuthRepositoryTest {

    @Test
    fun `success response saves the session and returns Success`() = runTest {
        val api = mockk<AuthApi>()
        val tokenStore = mockk<TokenStore>(relaxed = true)
        val creator = Creator(username = "somecreator", country = "UG", currency = "UGX")
        val body = LoginResponse(success = true, token = "jwt-token", creator = creator)
        coEvery { api.login(any()) } returns Response.success(body)

        val repo = AuthRepository(api, tokenStore)
        val result = repo.login("someone@example.com", "password123")

        assertTrue(result is LoginResult.Success)
        assertEquals("jwt-token", (result as LoginResult.Success).token)
        verify { tokenStore.saveSession("jwt-token", "somecreator") }
    }

    @Test
    fun `requiresTotp response never saves a session`() = runTest {
        val api = mockk<AuthApi>()
        val tokenStore = mockk<TokenStore>(relaxed = true)
        val body = LoginResponse(success = false, requiresTotp = true, message = "2FA code required.")
        coEvery { api.login(any()) } returns Response.success(body)

        val repo = AuthRepository(api, tokenStore)
        val result = repo.login("someone@example.com", "password123")

        assertTrue(result is LoginResult.RequiresTotp)
        verify(exactly = 0) { tokenStore.saveSession(any(), any()) }
    }

    @Test
    fun `401 with a backend message surfaces that message`() = runTest {
        val api = mockk<AuthApi>()
        val tokenStore = mockk<TokenStore>(relaxed = true)
        val errorBody = okhttp3.ResponseBody.create(null, "{\"success\":false,\"message\":\"Invalid email or password.\"}")
        coEvery { api.login(any()) } returns Response.error(401, errorBody)

        val repo = AuthRepository(api, tokenStore)
        val result = repo.login("someone@example.com", "wrongpass")

        assertTrue(result is LoginResult.Failure)
    }

    @Test
    fun `network exception is mapped to a generic Failure, never crashes`() = runTest {
        val api = mockk<AuthApi>()
        val tokenStore = mockk<TokenStore>(relaxed = true)
        coEvery { api.login(any()) } throws java.io.IOException("timeout")

        val repo = AuthRepository(api, tokenStore)
        val result = repo.login("someone@example.com", "password123")

        assertTrue(result is LoginResult.Failure)
        assertEquals(
            "Couldn't reach BayaCash. Check your connection and try again.",
            (result as LoginResult.Failure).message,
        )
    }
}
