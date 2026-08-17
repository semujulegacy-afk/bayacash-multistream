package com.bayacash.mobile.overlay

// What the on-stream overlay currently shows. Two independent pieces:
// a transient tip-alert popup (auto-dismissed after TIP_ALERT_VISIBLE_MS)
// and a goal bar that persists until the goal itself changes/completes —
// same two widgets the existing OBS overlay (routes/overlay.js) renders,
// just consumed by this app's own compositor instead of a browser source.
data class OverlayUiState(
    val tipAlert: TipAlertUiState? = null,
    val goalBar: GoalBarUiState? = null,
)

data class TipAlertUiState(
    val headline: String, // "New tip!" or "Sent the Phoenix!" for a named gift
    val amountLabel: String, // pre-formatted, e.g. "$5.00"
    val shownAtMillis: Long,
)

data class GoalBarUiState(
    val label: String,
    val currentAmount: Double,
    val targetAmount: Double,
    val currency: String,
    val completed: Boolean,
) {
    val progressFraction: Float
        get() = if (targetAmount <= 0) 0f else (currentAmount / targetAmount).toFloat().coerceIn(0f, 1f)
}

// Pure reducer — no Android/Compose types, no coroutines — so
// OverlayEventReducerTest can drive it directly. OverlayViewModel is the
// only caller in the real app, wrapping this with `nowMillis()` and the
// auto-dismiss timer.
object OverlayEventReducer {
    fun reduce(current: OverlayUiState, event: OverlayEvent, nowMillis: Long): OverlayUiState = when (event) {
        is OverlayEvent.Tip -> current.copy(
            tipAlert = TipAlertUiState(
                headline = if (event.giftName != null) "Sent the ${event.giftName}!" else "New tip!",
                amountLabel = formatAmount(event.amount, event.currency),
                shownAtMillis = nowMillis,
            ),
        )
        is OverlayEvent.GoalProgress -> current.copy(
            goalBar = GoalBarUiState(
                label = event.label ?: "Goal",
                currentAmount = event.currentAmount,
                targetAmount = event.targetAmount,
                currency = event.currency,
                completed = event.status == "completed",
            ),
        )
        is OverlayEvent.StreamStatus, OverlayEvent.Unknown -> current
    }

    // Called on a tick (e.g. every second) rather than a one-shot delayed
    // job per alert, so overlapping tips just replace shownAtMillis and
    // there's only ever one timer loop to reason about in the ViewModel.
    fun clearExpiredTipAlert(current: OverlayUiState, nowMillis: Long, visibleForMillis: Long): OverlayUiState {
        val alert = current.tipAlert ?: return current
        return if (nowMillis - alert.shownAtMillis >= visibleForMillis) current.copy(tipAlert = null) else current
    }

    private fun formatAmount(amount: Double, currency: String): String {
        val symbol = when (currency.uppercase()) {
            "USD" -> "$"
            "UGX" -> "USh "
            "KES" -> "KSh "
            "NGN" -> "₦"
            else -> "$currency "
        }
        // Two decimal places, no locale-dependent grouping surprises —
        // this is a small on-stream popup, not a financial statement.
        return "$symbol${"%.2f".format(amount)}"
    }

    const val TIP_ALERT_VISIBLE_MS = 5000L
}
