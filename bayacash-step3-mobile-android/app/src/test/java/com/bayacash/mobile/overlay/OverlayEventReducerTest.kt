package com.bayacash.mobile.overlay

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class OverlayEventReducerTest {

    @Test
    fun `a tip event sets the tip alert with a formatted amount`() {
        val state = OverlayEventReducer.reduce(
            OverlayUiState(),
            OverlayEvent.Tip(amount = 5.0, currency = "USD", txId = "t1", giftId = null, giftName = null),
            nowMillis = 1000L,
        )

        assertEquals("New tip!", state.tipAlert?.headline)
        assertEquals("$5.00", state.tipAlert?.amountLabel)
        assertEquals(1000L, state.tipAlert?.shownAtMillis)
    }

    @Test
    fun `a named gift tip uses the gift name in the headline`() {
        val state = OverlayEventReducer.reduce(
            OverlayUiState(),
            OverlayEvent.Tip(amount = 10.0, currency = "USD", txId = "t1", giftId = "g1", giftName = "Phoenix"),
            nowMillis = 1000L,
        )

        assertEquals("Sent the Phoenix!", state.tipAlert?.headline)
    }

    @Test
    fun `a second tip replaces the first rather than stacking`() {
        val first = OverlayEventReducer.reduce(
            OverlayUiState(),
            OverlayEvent.Tip(amount = 5.0, currency = "USD", txId = "t1", giftId = null, giftName = null),
            nowMillis = 1000L,
        )
        val second = OverlayEventReducer.reduce(
            first,
            OverlayEvent.Tip(amount = 20.0, currency = "USD", txId = "t2", giftId = null, giftName = null),
            nowMillis = 2000L,
        )

        assertEquals("$20.00", second.tipAlert?.amountLabel)
        assertEquals(2000L, second.tipAlert?.shownAtMillis)
    }

    @Test
    fun `goal progress updates the goal bar and leaves the tip alert untouched`() {
        val withTip = OverlayEventReducer.reduce(
            OverlayUiState(),
            OverlayEvent.Tip(amount = 5.0, currency = "USD", txId = "t1", giftId = null, giftName = null),
            nowMillis = 1000L,
        )
        val withGoal = OverlayEventReducer.reduce(
            withTip,
            OverlayEvent.GoalProgress(goalId = "g1", label = "New mic", targetAmount = 200.0, currentAmount = 50.0, currency = "USD", status = "active"),
            nowMillis = 1500L,
        )

        assertNotNull(withGoal.tipAlert)
        assertEquals(0.25f, withGoal.goalBar?.progressFraction ?: -1f, 0.001f)
        assertEquals(false, withGoal.goalBar?.completed)
    }

    @Test
    fun `a completed goal is flagged completed`() {
        val state = OverlayEventReducer.reduce(
            OverlayUiState(),
            OverlayEvent.GoalProgress(goalId = "g1", label = "New mic", targetAmount = 200.0, currentAmount = 200.0, currency = "USD", status = "completed"),
            nowMillis = 1000L,
        )

        assertEquals(true, state.goalBar?.completed)
        assertEquals(1.0f, state.goalBar?.progressFraction)
    }

    @Test
    fun `stream_status and Unknown events are no-ops`() {
        val state = OverlayUiState(tipAlert = TipAlertUiState("New tip!", "$5.00", 1000L))

        val afterStatus = OverlayEventReducer.reduce(state, OverlayEvent.StreamStatus(isLive = true), nowMillis = 2000L)
        val afterUnknown = OverlayEventReducer.reduce(state, OverlayEvent.Unknown, nowMillis = 2000L)

        assertEquals(state, afterStatus)
        assertEquals(state, afterUnknown)
    }

    @Test
    fun `clearExpiredTipAlert clears an alert past its visible window`() {
        val state = OverlayUiState(tipAlert = TipAlertUiState("New tip!", "$5.00", shownAtMillis = 1000L))

        val cleared = OverlayEventReducer.clearExpiredTipAlert(state, nowMillis = 6001L, visibleForMillis = 5000L)

        assertNull(cleared.tipAlert)
    }

    @Test
    fun `clearExpiredTipAlert leaves a fresh alert alone`() {
        val state = OverlayUiState(tipAlert = TipAlertUiState("New tip!", "$5.00", shownAtMillis = 1000L))

        val stillThere = OverlayEventReducer.clearExpiredTipAlert(state, nowMillis = 3000L, visibleForMillis = 5000L)

        assertNotNull(stillThere.tipAlert)
    }

    @Test
    fun `clearExpiredTipAlert with no alert is a no-op`() {
        val state = OverlayUiState()

        val result = OverlayEventReducer.clearExpiredTipAlert(state, nowMillis = 10_000L, visibleForMillis = 5000L)

        assertEquals(state, result)
    }
}
