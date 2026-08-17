package com.bayacash.mobile.ui.destinations

import com.bayacash.mobile.data.RelayDestination
import com.bayacash.mobile.data.RelayRepository
import com.bayacash.mobile.data.RelayResult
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
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class DestinationsViewModelTest {

    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() = Dispatchers.setMain(dispatcher)

    @After
    fun tearDown() = Dispatchers.resetMain()

    @Test
    fun `loads destinations on construction`() = runTest {
        val destinations = listOf(RelayDestination("d1", "youtube", "Main", "rtmp://a", "abcd", true))
        val repo = mockk<RelayRepository> {
            coEvery { listDestinations() } returns RelayResult.Success(destinations)
        }

        val viewModel = DestinationsViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()

        assertFalse(viewModel.uiState.value.loading)
        assertEquals(destinations, viewModel.uiState.value.destinations)
    }

    @Test
    fun `a listDestinations failure surfaces an error message`() = runTest {
        val repo = mockk<RelayRepository> {
            coEvery { listDestinations() } returns RelayResult.Failure("Couldn't reach BayaCash.")
        }

        val viewModel = DestinationsViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals("Couldn't reach BayaCash.", viewModel.uiState.value.errorMessage)
    }

    @Test
    fun `addDestination with a blank platform sets a validation error and never calls the repository`() = runTest {
        val repo = mockk<RelayRepository> {
            coEvery { listDestinations() } returns RelayResult.Success(emptyList())
        }
        val viewModel = DestinationsViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()

        viewModel.onRtmpUrlChange("rtmp://a.example.com/live")
        viewModel.onStreamKeyChange("key")
        viewModel.addDestination()
        dispatcher.scheduler.advanceUntilIdle()

        assertNotNull(viewModel.uiState.value.form.validationError)
        io.mockk.coVerify(exactly = 0) { repo.addDestination(any(), any(), any(), any()) }
    }

    @Test
    fun `addDestination on success appends to the list and clears the form`() = runTest {
        val added = RelayDestination("d2", "twitch", "Backup", "rtmp://b", "wxyz", true)
        val repo = mockk<RelayRepository> {
            coEvery { listDestinations() } returns RelayResult.Success(emptyList())
            coEvery { addDestination("twitch", "Backup", "rtmp://b.example.com/live", "secretkey") } returns RelayResult.Success(added)
        }
        val viewModel = DestinationsViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()

        viewModel.onPlatformChange("twitch")
        viewModel.onLabelChange("Backup")
        viewModel.onRtmpUrlChange("rtmp://b.example.com/live")
        viewModel.onStreamKeyChange("secretkey")
        viewModel.addDestination()
        dispatcher.scheduler.advanceUntilIdle()

        assertTrue(viewModel.uiState.value.destinations.contains(added))
        assertEquals("", viewModel.uiState.value.form.platform)
    }

    @Test
    fun `toggleEnabled replaces the destination with the updated one`() = runTest {
        val original = RelayDestination("d1", "youtube", "Main", "rtmp://a", "abcd", enabled = true)
        val toggled = original.copy(enabled = false)
        val repo = mockk<RelayRepository> {
            coEvery { listDestinations() } returns RelayResult.Success(listOf(original))
            coEvery { setEnabled("d1", false) } returns RelayResult.Success(toggled)
        }
        val viewModel = DestinationsViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()

        viewModel.toggleEnabled(original)
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals(false, viewModel.uiState.value.destinations.first().enabled)
    }

    @Test
    fun `delete removes the destination from the list on success`() = runTest {
        val destination = RelayDestination("d1", "youtube", "Main", "rtmp://a", "abcd", true)
        val repo = mockk<RelayRepository> {
            coEvery { listDestinations() } returns RelayResult.Success(listOf(destination))
            coEvery { deleteDestination("d1") } returns RelayResult.Success(Unit)
        }
        val viewModel = DestinationsViewModel(repo)
        dispatcher.scheduler.advanceUntilIdle()

        viewModel.delete(destination)
        dispatcher.scheduler.advanceUntilIdle()

        assertTrue(viewModel.uiState.value.destinations.isEmpty())
    }
}
