package com.bayacash.mobile.ui.golive

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.bayacash.mobile.data.RelayRepository
import com.bayacash.mobile.data.RelayResult
import com.bayacash.mobile.overlay.GlOverlayCompositor
import com.bayacash.mobile.overlay.OverlayBitmapRenderer
import com.bayacash.mobile.overlay.OverlayCompositor
import com.bayacash.mobile.overlay.OverlayEventClient
import com.bayacash.mobile.overlay.OverlayEventReducer
import com.bayacash.mobile.overlay.OverlayUiState
import com.bayacash.mobile.streaming.StreamController
import com.bayacash.mobile.streaming.StreamState
import com.bayacash.mobile.streaming.StreamTarget
import com.bayacash.mobile.streaming.StreamTargetValidator
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

data class DestinationInputState(
    val label: String = "",
    val rtmpUrl: String = "",
    val streamKey: String = "",
    val validationError: String? = null,
)

// Step 4: the app's push target defaults to the creator's own relay
// ingest URL (GET /api/relay/ingest-url), fetched once per screen visit.
// Manual entry (Step 3's only option) becomes the Unavailable fallback —
// e.g. no network on first load — rather than the default path.
sealed class IngestState {
    object Loading : IngestState()
    data class Ready(val target: StreamTarget) : IngestState()
    data class Unavailable(val message: String) : IngestState()
}

data class GoLiveUiState(
    val destination: DestinationInputState = DestinationInputState(),
    val streamState: StreamState = StreamState.Idle,
    val ingestState: IngestState = IngestState.Loading,
    val overlay: OverlayUiState = OverlayUiState(),
)

class GoLiveViewModel(
    private val streamController: StreamController,
    private val relayRepository: RelayRepository,
    private val overlayEventClient: OverlayEventClient,
    private val overlayCompositor: OverlayCompositor,
    private val username: String,
    // Matches the portrait capture resolution StreamPack's default
    // camera streamer targets — see DECISIONS.md's Step 4 addition for
    // why this isn't read back from the streamer itself yet.
    overlayRenderer: OverlayBitmapRenderer = OverlayBitmapRenderer(widthPx = 1080, heightPx = 1920),
) : ViewModel() {

    private val _destination = MutableStateFlow(DestinationInputState())
    private val _ingestState = MutableStateFlow<IngestState>(IngestState.Loading)
    private val _overlay = MutableStateFlow(OverlayUiState())
    private val renderer = overlayRenderer

    val uiState: StateFlow<GoLiveUiState> = combine(
        streamController.state,
        _destination,
        _ingestState,
        _overlay,
    ) { streamState, destination, ingestState, overlay ->
        GoLiveUiState(destination = destination, streamState = streamState, ingestState = ingestState, overlay = overlay)
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5000),
        initialValue = GoLiveUiState(),
    )

    init {
        streamController.attachOverlayCompositor(overlayCompositor)
        loadIngestUrl()
        observeOverlayEvents()
        expireTipAlertsPeriodically()
    }

    fun onPermissionsResult(granted: Boolean) {
        if (granted) streamController.startPreview()
        // A denial is surfaced by the Go Live screen staying on its
        // permission-explainer UI (it never calls startPreview / renders
        // camera controls without a grant) — no separate state needed
        // here since streamController.state stays StreamState.Idle either way.
    }

    fun onLabelChange(value: String) = updateDestination { it.copy(label = value, validationError = null) }
    fun onRtmpUrlChange(value: String) = updateDestination { it.copy(rtmpUrl = value, validationError = null) }
    fun onStreamKeyChange(value: String) = updateDestination { it.copy(streamKey = value, validationError = null) }

    private fun updateDestination(transform: (DestinationInputState) -> DestinationInputState) {
        _destination.value = transform(_destination.value)
    }

    fun retryIngestUrl() {
        _ingestState.value = IngestState.Loading
        loadIngestUrl()
    }

    private fun loadIngestUrl() {
        viewModelScope.launch {
            when (val result = relayRepository.getIngestUrl()) {
                is RelayResult.Success -> {
                    val body = result.value
                    val target = if (body.success && body.server != null && body.streamKey != null && body.ingestUrl != null) {
                        StreamTarget.relay(server = body.server, streamKey = body.streamKey, ingestUrl = body.ingestUrl)
                    } else {
                        null
                    }
                    _ingestState.value = if (target != null) {
                        IngestState.Ready(target)
                    } else {
                        IngestState.Unavailable(body.message ?: "Couldn't set up relay streaming — enter a destination manually below.")
                    }
                }
                is RelayResult.Failure -> _ingestState.value = IngestState.Unavailable(result.message)
            }
        }
    }

    // GET /tip/:username/events (see overlay/SseOverlayEventClient.kt) —
    // one long-lived subscription for the life of this ViewModel, same
    // lifecycle as the stream itself (both torn down in onCleared()).
    private fun observeOverlayEvents() {
        viewModelScope.launch {
            overlayEventClient.events(username).collect { event ->
                _overlay.value = OverlayEventReducer.reduce(_overlay.value, event, System.currentTimeMillis())
                pushOverlayBitmap()
            }
        }
    }

    // Tip alerts auto-dismiss after OverlayEventReducer.TIP_ALERT_VISIBLE_MS
    // with no server-pushed "hide now" event — polling a coroutine tick is
    // simpler and cheap enough (once/second) than a per-alert delayed job
    // that has to be cancelled/replaced on every overlapping tip.
    private fun expireTipAlertsPeriodically() {
        viewModelScope.launch {
            while (isActive) {
                delay(1000)
                val cleared = OverlayEventReducer.clearExpiredTipAlert(
                    _overlay.value, System.currentTimeMillis(), OverlayEventReducer.TIP_ALERT_VISIBLE_MS,
                )
                if (cleared != _overlay.value) {
                    _overlay.value = cleared
                    pushOverlayBitmap()
                }
            }
        }
    }

    private fun pushOverlayBitmap() {
        overlayCompositor.updateOverlayBitmap(renderer.render(_overlay.value))
    }

    fun goLive() {
        val ready = _ingestState.value as? IngestState.Ready
        if (ready != null) {
            streamController.goLive(ready.target)
            return
        }

        // Fallback path — relay ingest URL wasn't available.
        val d = _destination.value
        val error = StreamTargetValidator.validate(d.rtmpUrl, d.streamKey)
        if (error != null) {
            _destination.value = d.copy(validationError = error)
            return
        }
        streamController.goLive(
            StreamTarget(
                label = d.label.ifBlank { "My stream" },
                rtmpUrl = d.rtmpUrl.trim(),
                streamKey = d.streamKey.trim(),
            ),
        )
    }

    fun stop() = streamController.stop()

    override fun onCleared() {
        streamController.release()
        (overlayCompositor as? GlOverlayCompositor)?.release()
        super.onCleared()
    }
}
