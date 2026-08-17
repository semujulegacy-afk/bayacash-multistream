package com.bayacash.mobile.data

import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import retrofit2.Response

class RelayRepositoryTest {

    @Test
    fun `listDestinations returns the list on success`() = runTest {
        val api = mockk<RelayApi>()
        val destinations = listOf(RelayDestination("d1", "youtube", "Main", "rtmp://a", "abcd", true))
        coEvery { api.listDestinations() } returns Response.success(DestinationListResponse(success = true, destinations = destinations))

        val result = RelayRepository(api).listDestinations()

        assertTrue(result is RelayResult.Success)
        assertEquals(destinations, (result as RelayResult.Success).value)
    }

    @Test
    fun `addDestination surfaces the backend's validation message on 400`() = runTest {
        val api = mockk<RelayApi>()
        val errorBody = "{\"success\":false,\"message\":\"rtmpUrl must start with rtmp:// or rtmps://\"}"
            .toResponseBody(null)
        coEvery { api.addDestination(any()) } returns Response.error(400, errorBody)

        val result = RelayRepository(api).addDestination("youtube", "Main", "http://bad", "key")

        assertTrue(result is RelayResult.Failure)
        assertEquals("rtmpUrl must start with rtmp:// or rtmps://", (result as RelayResult.Failure).message)
    }

    @Test
    fun `getIngestUrl maps the ingest fields straight through`() = runTest {
        val api = mockk<RelayApi>()
        val body = IngestUrlResponse(
            success = true,
            server = "rtmp://relay.bayacash.com/live/somecreator",
            streamKey = "abc123",
            ingestUrl = "rtmp://relay.bayacash.com/live/somecreator?key=abc123",
        )
        coEvery { api.getIngestUrl() } returns Response.success(body)

        val result = RelayRepository(api).getIngestUrl()

        assertTrue(result is RelayResult.Success)
        assertEquals(body, (result as RelayResult.Success).value)
    }

    @Test
    fun `getIngestUrl network exception is mapped to a generic Failure, never crashes`() = runTest {
        val api = mockk<RelayApi>()
        coEvery { api.getIngestUrl() } throws java.io.IOException("no network")

        val result = RelayRepository(api).getIngestUrl()

        assertTrue(result is RelayResult.Failure)
    }

    @Test
    fun `setEnabled returns the updated destination`() = runTest {
        val api = mockk<RelayApi>()
        val updated = RelayDestination("d1", "youtube", "Main", "rtmp://a", "abcd", enabled = false)
        coEvery { api.updateDestination("d1", PatchDestinationRequest(enabled = false)) } returns
            Response.success(DestinationResponse(success = true, destination = updated))

        val result = RelayRepository(api).setEnabled("d1", false)

        assertTrue(result is RelayResult.Success)
        assertEquals(false, (result as RelayResult.Success).value.enabled)
    }

    @Test
    fun `deleteDestination on 404 surfaces a generic not-found message`() = runTest {
        val api = mockk<RelayApi>()
        coEvery { api.deleteDestination("missing") } returns Response.error(
            404,
            "{}".toResponseBody(null),
        )

        val result = RelayRepository(api).deleteDestination("missing")

        assertTrue(result is RelayResult.Failure)
        assertEquals("Not found.", (result as RelayResult.Failure).message)
    }

    @Test
    fun `startCheckout returns the checkout URL on success`() = runTest {
        val api = mockk<RelayApi>()
        val body = CheckoutResponse(success = true, checkoutUrl = "https://checkout.stripe.com/xyz", monthlyPrice = 17.0, currency = "USD")
        coEvery { api.startCheckout(any()) } returns Response.success(body)

        val result = RelayRepository(api).startCheckout("https://a", "https://b")

        assertTrue(result is RelayResult.Success)
        assertEquals("https://checkout.stripe.com/xyz", (result as RelayResult.Success).value.checkoutUrl)
    }

    @Test
    fun `getSubscriptionStatus maps through unchanged`() = runTest {
        val api = mockk<RelayApi>()
        val body = SubscriptionStatusResponse(success = true, subscribed = true, status = "active", currentPeriodEnd = "2026-09-01")
        coEvery { api.getSubscriptionStatus() } returns Response.success(body)

        val result = RelayRepository(api).getSubscriptionStatus()

        assertTrue(result is RelayResult.Success)
        assertEquals("active", (result as RelayResult.Success).value.status)
    }
}
