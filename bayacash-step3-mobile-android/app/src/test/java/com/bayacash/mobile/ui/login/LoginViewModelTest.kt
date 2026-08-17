package com.bayacash.mobile.ui.login

import com.bayacash.mobile.data.AuthRepository
import com.bayacash.mobile.data.Creator
import com.bayacash.mobile.data.LoginResult
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class LoginViewModelTest {

    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(dispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `submit with blank fields sets an error and never calls the repository`() = runTest {
        val repo = mockk<AuthRepository>()
        val viewModel = LoginViewModel(repo)

        viewModel.submit()
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals("Enter your email and password.", viewModel.uiState.value.errorMessage)
    }

    @Test
    fun `successful login populates loggedInUsername`() = runTest {
        val repo = mockk<AuthRepository>()
        val creator = Creator(username = "somecreator", country = "UG", currency = "UGX")
        coEvery { repo.login("someone@example.com", "password123", null) } returns
            LoginResult.Success("jwt-token", creator)

        val viewModel = LoginViewModel(repo)
        viewModel.onEmailChange("someone@example.com")
        viewModel.onPasswordChange("password123")
        viewModel.submit()
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals("somecreator", viewModel.uiState.value.loggedInUsername)
        assertNull(viewModel.uiState.value.errorMessage)
    }

    @Test
    fun `RequiresTotp switches the form into 2FA mode instead of showing an error`() = runTest {
        val repo = mockk<AuthRepository>()
        coEvery { repo.login("someone@example.com", "password123", null) } returns LoginResult.RequiresTotp

        val viewModel = LoginViewModel(repo)
        viewModel.onEmailChange("someone@example.com")
        viewModel.onPasswordChange("password123")
        viewModel.submit()
        dispatcher.scheduler.advanceUntilIdle()

        assertTrue(viewModel.uiState.value.awaitingTotp)
        assertNull(viewModel.uiState.value.loggedInUsername)
    }

    @Test
    fun `a totp code is passed through once awaiting 2FA`() = runTest {
        val repo = mockk<AuthRepository>()
        val creator = Creator(username = "somecreator", country = "UG", currency = "UGX")
        coEvery { repo.login("someone@example.com", "password123", null) } returns LoginResult.RequiresTotp
        coEvery { repo.login("someone@example.com", "password123", "123456") } returns
            LoginResult.Success("jwt-token", creator)

        val viewModel = LoginViewModel(repo)
        viewModel.onEmailChange("someone@example.com")
        viewModel.onPasswordChange("password123")
        viewModel.submit()
        dispatcher.scheduler.advanceUntilIdle()

        viewModel.onTotpChange("123456")
        viewModel.submit()
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals("somecreator", viewModel.uiState.value.loggedInUsername)
    }

    @Test
    fun `failure surfaces the repository's message`() = runTest {
        val repo = mockk<AuthRepository>()
        coEvery { repo.login("someone@example.com", "wrongpass", null) } returns
            LoginResult.Failure("Invalid email or password.")

        val viewModel = LoginViewModel(repo)
        viewModel.onEmailChange("someone@example.com")
        viewModel.onPasswordChange("wrongpass")
        viewModel.submit()
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals("Invalid email or password.", viewModel.uiState.value.errorMessage)
        assertNull(viewModel.uiState.value.loggedInUsername)
    }
}
