package com.bayacash.mobile.ui.golive

import com.bayacash.mobile.data.IngestUrlResponse
import com.bayacash.mobile.data.RelayRepository
import com.bayacash.mobile.data.RelayResult
import com.bayacash.mobile.overlay.FakeOverlayCompositor
import com.bayacash.mobile.overlay.FakeOverlayEventClient
import com.bayacash.mobile.overlay.OverlayEvent
import com.bayacash.mobile.streaming.FakeStreamController
import com.bayacash.mobile.streaming.StreamState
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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class GoLiveViewModelTest {

    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(dispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun viewModel(
        fake: FakeStreamController = FakeStreamController(),
        relayRepository: RelayRepository = mockk {
            coEvery { getIngestUrl() } returns RelayResult.Failure("ingest unavailable in this test")
        },
        overlayEventClient: FakeOverlayEventClient = FakeOverlayEventClient(),
        overlayCompositor: FakeOverlayCompositor = FakeOverlayCompositor(),
        username: String = "somecreator",
    ) = GoLiveViewModel(fake, relayRepository, overlayEventClient, overlayCompositor, username)

    // ── ingest URL (relay-first target) ─────────────────────────────────

    @Test
    fun `on success, ingestState becomes Ready with a relay target and goLive uses it directly`() = runTest {
        val fake = FakeStreamController()
        val relayRepository = mockk<RelayRepository> {
            coEvery { getIngestUrl() } returns RelayResult.Success(
                IngestUrlResponse(
                    success = true,
                    server = "rtmp://relay.bayacash.com/live/somecreator",
                    streamKey = "abc123",
                    ingestUrl = "rtmp://relay.bayacash.com/live/somecreator?key=abc123",
                ),
            )
        }
        val viewModel = viewModel(fake = fake, relayRepository = relayRepository)
        dispatcher.scheduler.advanceUntilIdle()

        assertTrue(viewModel.uiState.value.ingestState is IngestState.Ready)

        viewModel.goLive()
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals("rtmp://relay.bayacash.com/live/somecreator?key=abc123", fake.lastGoLiveTarget?.asIngestUrl())
        assertNull(viewModel.uiState.value.destination.validationError)
    }

    @Test
    fun `on failure, ingestState becomes Unavailable and goLive falls back to manual validation`() = runTest {
        val fake = FakeStreamController()
        val viewModel = viewModel(fake = fake)
        dispatcher.scheduler.advanceUntilIdle()

        assertTrue(viewModel.uiState.value.ingestState is IngestState.Unavailable)

        viewModel.goLive()
        dispatcher.scheduler.advanceUntilIdle()

        assertNull(fake.lastGoLiveTarget)
        assertEquals(
            "Enter the RTMP server URL from your platform's stream settings.",
            viewModel.uiState.value.destination.validationError,
        )
    }

    @Test
    fun `manual fallback still passes a trimmed target through when ingest is unavailable`() = runTest {
        val fake = FakeStreamController()
        val viewModel = viewModel(fake = fake)
        dispatcher.scheduler.advanceUntilIdle()

        viewModel.onLabelChange("  YouTube  ")
        viewModel.onRtmpUrlChange("  rtmp://a.rtmp.youtube.com/live2  ")
        viewModel.onStreamKeyChange("  mykey  ")
        viewModel.goLive()
        dispatcher.scheduler.advanceUntilIdle()

        val target = fake.lastGoLiveTarget
        assertEquals("YouTube", target?.label)
        assertEquals("rtmp://a.rtmp.youtube.com/live2", target?.rtmpUrl)
        assertEquals("mykey", target?.streamKey)
    }

    @Test
    fun `retryIngestUrl re-queries the repository`() = runTest {
        val relayRepository = mockk<RelayRepository>()
        coEvery { relayRepository.getIngestUrl() } returnsMany listOf(
            RelayResult.Failure("no network"),
            RelayResult.Success(
                IngestUrlResponse(success = true, server = "s", streamKey = "k", ingestUrl = "s?key=k"),
            ),
        )
        val viewModel = viewModel(relayRepository = relayRepository)
        dispatcher.scheduler.advanceUntilIdle()
        assertTrue(viewModel.uiState.value.ingestState is IngestState.Unavailable)

        viewModel.retryIngestUrl()
        dispatcher.scheduler.advanceUntilIdle()

        assertTrue(viewModel.uiState.value.ingestState is IngestState.Ready)
    }

    // ── overlay wiring ───────────────────────────────────────────────────

    @Test
    fun `the compositor is attached to the stream controller on construction`() = runTest {
        val fake = FakeStreamController()
        val compositor = FakeOverlayCompositor()
        viewModel(fake = fake, overlayCompositor = compositor)

        assertEquals(compositor, fake.attachedCompositor)
    }

    @Test
    fun `overlayEventClient is subscribed with the screen's username`() = runTest {
        val client = FakeOverlayEventClient()
        viewModel(username = "another_creator", overlayEventClient = client)
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals("another_creator", client.lastRequestedUsername)
    }

    @Test
    fun `a tip event updates overlay state and pushes a bitmap to the compositor`() = runTest {
        val client = FakeOverlayEventClient(
            script = listOf(OverlayEvent.Tip(amount = 5.0, currency = "USD", txId = "t1", giftId = null, giftName = null)),
        )
        val compositor = FakeOverlayCompositor()
        val viewModel = viewModel(overlayEventClient = client, overlayCompositor = compositor)
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals("$5.00", viewModel.uiState.value.overlay.tipAlert?.amountLabel)
        assertTrue(compositor.bitmapUpdates.isNotEmpty())
    }

    // ── unchanged Step 3 behavior ────────────────────────────────────────

    @Test
    fun `stop delegates to the controller`() = runTest {
        val fake = FakeStreamController()
        val viewModel = viewModel(fake = fake)

        viewModel.stop()

        assertTrue(fake.stopCalled)
    }

    @Test
    fun `uiState reflects the controller's stream state`() = runTest {
        val fake = FakeStreamController()
        val viewModel = viewModel(fake = fake)

        viewModel.uiState.value // force lazy-start collection via WhileSubscribed
        dispatcher.scheduler.advanceUntilIdle()

        fake.setState(StreamState.Live(startedAtMillis = 1000L))
        dispatcher.scheduler.advanceUntilIdle()

        assertTrue(viewModel.uiState.value.streamState is StreamState.Live)
    }

    @Test
    fun `onPermissionsResult false does not start the preview`() {
        val fake = FakeStreamController()
        val viewModel = viewModel(fake = fake)

        viewModel.onPermissionsResult(false)

        assertFalse(fake.previewStarted)
    }

    @Test
    fun `onPermissionsResult true starts the preview`() {
        val fake = FakeStreamController()
        val viewModel = viewModel(fake = fake)

        viewModel.onPermissionsResult(true)

        assertTrue(fake.previewStarted)
    }
}
