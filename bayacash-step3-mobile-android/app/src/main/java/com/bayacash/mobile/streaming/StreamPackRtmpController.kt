package com.bayacash.mobile.streaming

import android.content.Context
import android.util.Log
import com.bayacash.mobile.overlay.NoOpOverlayCompositor
import com.bayacash.mobile.overlay.OverlayCompositor
import io.github.thibaultbee.streampack.core.streamers.single.cameraSingleStreamer
import io.github.thibaultbee.streampack.core.streamers.single.SingleStreamer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * Wraps StreamPack's camera streamer for single-destination RTMP push.
 *
 * IMPORTANT — API surface note: this targets StreamPack 3.2.0's
 * documented shape (`cameraSingleStreamer(context)`, `startStream`,
 * `stopStream`, `close`/`release`, RTMP endpoint inferred from the URL
 * scheme — see the StreamPack README's Quick Start and the migration
 * guide from the 3.0.0-RC package-rename release). This file wasn't
 * compiled against a real Android SDK/Gradle toolchain in the environment
 * this was written in (no Android build tooling available there) — the
 * calls below are written to match StreamPack's published API, but
 * treat this file as needing a real `./gradlew build` + a StreamPack
 * demo-app diff check before it ships. If a method name has drifted,
 * this is the one file to fix — see StreamController.kt for why the
 * rest of the app is isolated from that risk.
 */
class StreamPackRtmpController(
    private val context: Context,
    private val maxReconnectAttempts: Int = 5,
    private val reconnectBaseDelayMs: Long = 1500,
) : StreamController {

    private val _state = MutableStateFlow<StreamState>(StreamState.Idle)
    override val state: StateFlow<StreamState> = _state.asStateFlow()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var streamer: SingleStreamer? = null
    private var currentTarget: StreamTarget? = null
    private var reconnectAttempt = 0
    private var overlayCompositor: OverlayCompositor = NoOpOverlayCompositor

    private fun ensureStreamer(): SingleStreamer {
        return streamer ?: cameraSingleStreamer(context = context).also {
            streamer = it
            overlayCompositor.attach(it) // no-op if overlayCompositor is still NoOpOverlayCompositor
        }
    }

    // Step 4 addition. Typically called once by GoLiveViewModel before
    // startPreview()/goLive() — if a streamer already exists, attach
    // immediately; otherwise ensureStreamer() attaches it the moment one
    // is created, so overlay drawing is live for the whole session
    // regardless of call order.
    override fun attachOverlayCompositor(compositor: OverlayCompositor) {
        overlayCompositor = compositor
        streamer?.let { compositor.attach(it) }
    }

    override fun startPreview() {
        scope.launch {
            try {
                // Hardware-encoded capture pipeline: StreamPack's default
                // camera streamer uses Camera2 + MediaCodec, i.e. hardware
                // encode, out of the box — no explicit "use hardware
                // encoder" flag needed, that's the library's default
                // behavior rather than a software fallback path.
                ensureStreamer()
                _state.value = StreamState.PreviewReady
            } catch (e: Exception) {
                Log.e(TAG, "startPreview failed", e)
                _state.value = StreamState.Error(StreamError.CAMERA_OR_MIC_FAILURE, describeError(e))
            }
        }
    }

    override fun stopPreview() {
        // Preview-only teardown short of a full release() — camera stays
        // initialized-but-idle so re-entering the Go Live screen doesn't
        // pay camera-open latency again. release() is the hard stop.
        _state.value = StreamState.Idle
    }

    override fun goLive(target: StreamTarget) {
        StreamTargetValidator.validate(target.rtmpUrl, target.streamKey)?.let { validationMessage ->
            _state.value = StreamState.Error(StreamError.INVALID_TARGET, validationMessage)
            return
        }

        currentTarget = target
        reconnectAttempt = 0
        connect(target)
    }

    private fun connect(target: StreamTarget) {
        scope.launch {
            _state.value = StreamState.Connecting
            try {
                val activeStreamer = ensureStreamer()
                // StreamPack infers the endpoint (RTMP vs RTMPS vs other)
                // from the URL scheme — no separate "set endpoint type"
                // call needed. See README: streamer.startStream("rtmp://...")
                activeStreamer.startStream(target.asIngestUrl())
                reconnectAttempt = 0
                _state.value = StreamState.Live(startedAtMillis = System.currentTimeMillis())
                monitorConnection(activeStreamer, target)
            } catch (e: Exception) {
                Log.e(TAG, "goLive connect failed", e)
                handleConnectionFailure(target, e)
            }
        }
    }

    // Polls the streamer's own "is still streaming" signal rather than
    // assuming success == still connected forever. StreamPack's exact
    // connection-lost callback name may differ by version (see the class
    // header note) — isStreaming is the more version-stable signal to
    // poll if a dedicated listener API isn't wired up yet.
    private fun monitorConnection(activeStreamer: SingleStreamer, target: StreamTarget) {
        scope.launch {
            while (_state.value is StreamState.Live || _state.value is StreamState.Reconnecting) {
                delay(CONNECTION_POLL_INTERVAL_MS)
                val stillStreaming = try {
                    activeStreamer.isStreamingFlow.value
                } catch (e: Exception) {
                    false
                }
                if (!stillStreaming && _state.value is StreamState.Live) {
                    Log.w(TAG, "Connection appears lost mid-stream for ${target.label}")
                    handleConnectionFailure(target, IllegalStateException("Stream reported not-streaming"))
                    return@launch
                }
            }
        }
    }

    private fun handleConnectionFailure(target: StreamTarget, cause: Exception) {
        if (reconnectAttempt >= maxReconnectAttempts) {
            _state.value = StreamState.Error(classifyError(cause), describeError(cause))
            return
        }
        reconnectAttempt += 1
        _state.value = StreamState.Reconnecting(attempt = reconnectAttempt)

        scope.launch {
            val delayMs = reconnectBaseDelayMs * (1 shl (reconnectAttempt - 1)) // exponential backoff
            delay(delayMs)
            // Re-check we weren't stopped/replaced while waiting.
            if (currentTarget == target) connect(target)
        }
    }

    override fun stop() {
        scope.launch {
            try {
                streamer?.stopStream()
            } catch (e: Exception) {
                Log.w(TAG, "stopStream threw during stop()", e)
            } finally {
                currentTarget = null
                reconnectAttempt = 0
                _state.value = StreamState.Stopped
            }
        }
    }

    override fun release() {
        scope.launch {
            try {
                overlayCompositor.detach()
                streamer?.stopStream()
                streamer?.close()
                streamer?.release()
            } catch (e: Exception) {
                Log.w(TAG, "release() cleanup threw", e)
            } finally {
                streamer = null
                _state.value = StreamState.Idle
            }
        }
    }

    private fun classifyError(e: Exception): StreamError = when {
        e.message?.contains("auth", ignoreCase = true) == true -> StreamError.AUTH_REJECTED
        e.message?.contains("network", ignoreCase = true) == true -> StreamError.NETWORK_UNAVAILABLE
        else -> StreamError.CONNECTION_LOST
    }

    private fun describeError(e: Exception): String =
        e.message ?: "Something went wrong with the stream. Check your connection and stream key."

    private companion object {
        const val TAG = "StreamPackRtmpController"
        const val CONNECTION_POLL_INTERVAL_MS = 2000L
    }
}
