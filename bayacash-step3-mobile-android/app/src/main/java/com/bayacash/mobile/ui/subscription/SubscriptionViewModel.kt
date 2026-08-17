package com.bayacash.mobile.ui.subscription

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.bayacash.mobile.data.RelayRepository
import com.bayacash.mobile.data.RelayResult
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

sealed class SubscriptionStatusUi {
    object Loading : SubscriptionStatusUi()
    object None : SubscriptionStatusUi()
    data class Active(val currentPeriodEnd: String?, val cancelAtPeriodEnd: Boolean) : SubscriptionStatusUi()
    data class PastDue(val currentPeriodEnd: String?) : SubscriptionStatusUi()
    object Cancelled : SubscriptionStatusUi()
}

data class SubscriptionUiState(
    val status: SubscriptionStatusUi = SubscriptionStatusUi.Loading,
    val checkoutUrl: String? = null, // set once, screen opens it in a Custom Tab and clears it
    val errorMessage: String? = null,
    val busy: Boolean = false,
)

// successUrl/cancelUrl are required by POST /api/relay/subscription/checkout
// (routes/relay.js) purely for Stripe's own redirect — this app doesn't
// deep-link handle them (no custom scheme registered in AndroidManifest.xml
// for this MVP); the creator just closes the Custom Tab and taps refresh,
// same as any mobile Stripe Checkout integration without a return deep
// link wired up. A real deep link (bayacash://multistream/return) is a
// small, isolated follow-up once Step 4 gets a device pass — not blocking
// the flow working today.
private const val SUCCESS_URL = "https://bayacash.app/multistream/checkout-complete"
private const val CANCEL_URL = "https://bayacash.app/multistream/checkout-cancelled"

class SubscriptionViewModel(private val relayRepository: RelayRepository) : ViewModel() {

    private val _uiState = MutableStateFlow(SubscriptionUiState())
    val uiState: StateFlow<SubscriptionUiState> = _uiState.asStateFlow()

    init {
        refresh()
    }

    fun refresh() {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(status = SubscriptionStatusUi.Loading, errorMessage = null)
            when (val result = relayRepository.getSubscriptionStatus()) {
                is RelayResult.Success -> {
                    val body = result.value
                    val status = when (body.status) {
                        "active" -> SubscriptionStatusUi.Active(body.currentPeriodEnd, body.cancelAtPeriodEnd)
                        "past_due" -> SubscriptionStatusUi.PastDue(body.currentPeriodEnd)
                        "cancelled" -> SubscriptionStatusUi.Cancelled
                        else -> SubscriptionStatusUi.None
                    }
                    _uiState.value = _uiState.value.copy(status = status)
                }
                is RelayResult.Failure -> _uiState.value = _uiState.value.copy(
                    status = SubscriptionStatusUi.None,
                    errorMessage = result.message,
                )
            }
        }
    }

    fun startCheckout() {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(busy = true, errorMessage = null)
            when (val result = relayRepository.startCheckout(SUCCESS_URL, CANCEL_URL)) {
                is RelayResult.Success -> _uiState.value = _uiState.value.copy(busy = false, checkoutUrl = result.value.checkoutUrl)
                is RelayResult.Failure -> _uiState.value = _uiState.value.copy(busy = false, errorMessage = result.message)
            }
        }
    }

    // Called by the screen once it's launched the Custom Tab for
    // checkoutUrl, so a recomposition doesn't relaunch it.
    fun onCheckoutLaunched() {
        _uiState.value = _uiState.value.copy(checkoutUrl = null)
    }

    fun cancel(atPeriodEnd: Boolean = true) {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(busy = true, errorMessage = null)
            when (val result = relayRepository.cancelSubscription(atPeriodEnd)) {
                is RelayResult.Success -> {
                    _uiState.value = _uiState.value.copy(busy = false)
                    refresh()
                }
                is RelayResult.Failure -> _uiState.value = _uiState.value.copy(busy = false, errorMessage = result.message)
            }
        }
    }
}
