package com.bayacash.mobile.streaming

import com.bayacash.mobile.overlay.OverlayCompositor
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/** Test double — lets ViewModel tests drive state transitions without a real camera/RTMP stack. */
class FakeStreamController : StreamController {
    private val _state = MutableStateFlow<StreamState>(StreamState.Idle)
    override val state: StateFlow<StreamState> = _state

    var previewStarted = false
        private set
    var lastGoLiveTarget: StreamTarget? = null
        private set
    var stopCalled = false
        private set
    var releaseCalled = false
        private set
    var attachedCompositor: OverlayCompositor? = null
        private set

    fun setState(newState: StreamState) {
        _state.value = newState
    }

    override fun startPreview() {
        previewStarted = true
        _state.value = StreamState.PreviewReady
    }

    override fun stopPreview() {
        _state.value = StreamState.Idle
    }

    override fun goLive(target: StreamTarget) {
        lastGoLiveTarget = target
        _state.value = StreamState.Connecting
    }

    override fun stop() {
        stopCalled = true
        _state.value = StreamState.Stopped
    }

    override fun release() {
        releaseCalled = true
    }

    override fun attachOverlayCompositor(compositor: OverlayCompositor) {
        attachedCompositor = compositor
    }
}
