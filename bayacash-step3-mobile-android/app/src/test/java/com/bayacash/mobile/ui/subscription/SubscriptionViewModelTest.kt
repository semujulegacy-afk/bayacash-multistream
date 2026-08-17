package com.bayacash.mobile.ui.subscription

import com.bayacash.mobile.data.CheckoutResponse
import com.bayacash.mobile.data.RelayRepository
import com.bayacash.mobile.data.RelayResult
import com.bayacash.mobile.data.SubscriptionStatusResponse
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
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SubscriptionViewModelTest {

    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() = Dispatchers.setMain(dispatcher)

    @After
    fun tearDown() = Dispatchers.resetMain()

    @Test
    fun `active status maps to SubscriptionStatusUi Active`() = runTest {
        val repo = mockk<RelayRepository> {
            coEvery { getSubscriptionStatus() } returns RelayResult.Success(
                SubscriptionStatusResponse(success = true, subscribed = true, status = "active", currentPeriodEnd = "2026-09-01", cancelAtPeriodEnd = false),
            )
        }
        val viewModel = SubscriptionViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()

        val status = viewModel.uiState.value.status
        assertTrue(status is SubscriptionStatusUi.Active)
        assertEquals("2026-09-01", (status as SubscriptionStatusUi.Active).currentPeriodEnd)
    }

    @Test
    fun `none status maps to SubscriptionStatusUi None`() = runTest {
        val repo = mockk<RelayRepository> {
            coEvery { getSubscriptionStatus() } returns RelayResult.Success(
                SubscriptionStatusResponse(success = true, subscribed = false, status = "none"),
            )
        }
        val viewModel = SubscriptionViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()

        assertTrue(viewModel.uiState.value.status is SubscriptionStatusUi.None)
    }

    @Test
    fun `past_due status maps to SubscriptionStatusUi PastDue`() = runTest {
        val repo = mockk<RelayRepository> {
            coEvery { getSubscriptionStatus() } returns RelayResult.Success(
                SubscriptionStatusResponse(success = true, subscribed = true, status = "past_due"),
            )
        }
        val viewModel = SubscriptionViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()

        assertTrue(viewModel.uiState.value.status is SubscriptionStatusUi.PastDue)
    }

    @Test
    fun `a status failure falls back to None and surfaces the error`() = runTest {
        val repo = mockk<RelayRepository> {
            coEvery { getSubscriptionStatus() } returns RelayResult.Failure("Couldn't reach BayaCash.")
        }
        val viewModel = SubscriptionViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()

        assertTrue(viewModel.uiState.value.status is SubscriptionStatusUi.None)
        assertEquals("Couldn't reach BayaCash.", viewModel.uiState.value.errorMessage)
    }

    @Test
    fun `startCheckout stores the checkout URL for the screen to launch`() = runTest {
        val repo = mockk<RelayRepository> {
            coEvery { getSubscriptionStatus() } returns RelayResult.Success(SubscriptionStatusResponse(success = true, status = "none"))
            coEvery { startCheckout(any(), any()) } returns RelayResult.Success(
                CheckoutResponse(success = true, checkoutUrl = "https://checkout.stripe.com/xyz", monthlyPrice = 17.0, currency = "USD"),
            )
        }
        val viewModel = SubscriptionViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()

        viewModel.startCheckout()
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals("https://checkout.stripe.com/xyz", viewModel.uiState.value.checkoutUrl)
    }

    @Test
    fun `onCheckoutLaunched clears the checkout URL so it isn't relaunched`() = runTest {
        val repo = mockk<RelayRepository> {
            coEvery { getSubscriptionStatus() } returns RelayResult.Success(SubscriptionStatusResponse(success = true, status = "none"))
            coEvery { startCheckout(any(), any()) } returns RelayResult.Success(
                CheckoutResponse(success = true, checkoutUrl = "https://checkout.stripe.com/xyz"),
            )
        }
        val viewModel = SubscriptionViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()
        viewModel.startCheckout()
        dispatcher.scheduler.advanceUntilIdle()

        viewModel.onCheckoutLaunched()

        assertEquals(null, viewModel.uiState.value.checkoutUrl)
    }

    @Test
    fun `cancel refreshes status on success`() = runTest {
        val repo = mockk<RelayRepository> {
            coEvery { getSubscriptionStatus() } returnsMany listOf(
                RelayResult.Success(SubscriptionStatusResponse(success = true, subscribed = true, status = "active")),
                RelayResult.Success(SubscriptionStatusResponse(success = true, subscribed = true, status = "active", cancelAtPeriodEnd = true)),
            )
            coEvery { cancelSubscription(true) } returns RelayResult.Success(Unit)
        }
        val viewModel = SubscriptionViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()

        viewModel.cancel()
        dispatcher.scheduler.advanceUntilIdle()

        val status = viewModel.uiState.value.status as SubscriptionStatusUi.Active
        assertTrue(status.cancelAtPeriodEnd)
    }
}
