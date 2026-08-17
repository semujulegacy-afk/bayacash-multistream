package com.bayacash.mobile.ui.login

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.bayacash.mobile.data.AuthRepository
import com.bayacash.mobile.data.LoginResult
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

data class LoginUiState(
    val email: String = "",
    val password: String = "",
    val totpCode: String = "",
    val awaitingTotp: Boolean = false,
    val isLoading: Boolean = false,
    val errorMessage: String? = null,
    val loggedInUsername: String? = null,
)

class LoginViewModel(private val authRepository: AuthRepository) : ViewModel() {

    private val _uiState = MutableStateFlow(LoginUiState())
    val uiState: StateFlow<LoginUiState> = _uiState.asStateFlow()

    fun onEmailChange(value: String) {
        _uiState.value = _uiState.value.copy(email = value, errorMessage = null)
    }

    fun onPasswordChange(value: String) {
        _uiState.value = _uiState.value.copy(password = value, errorMessage = null)
    }

    fun onTotpChange(value: String) {
        _uiState.value = _uiState.value.copy(totpCode = value, errorMessage = null)
    }

    fun submit() {
        val state = _uiState.value
        if (state.email.isBlank() || state.password.isBlank()) {
            _uiState.value = state.copy(errorMessage = "Enter your email and password.")
            return
        }

        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(isLoading = true, errorMessage = null)
            val result = authRepository.login(
                email = state.email,
                password = state.password,
                totpCode = state.totpCode.ifBlank { null },
            )
            _uiState.value = when (result) {
                is LoginResult.Success -> _uiState.value.copy(
                    isLoading = false,
                    loggedInUsername = result.creator.username,
                )
                is LoginResult.RequiresTotp -> _uiState.value.copy(
                    isLoading = false,
                    awaitingTotp = true,
                    errorMessage = "Enter your 2FA code to finish signing in.",
                )
                is LoginResult.Failure -> _uiState.value.copy(
                    isLoading = false,
                    errorMessage = result.message,
                )
            }
        }
    }
}
