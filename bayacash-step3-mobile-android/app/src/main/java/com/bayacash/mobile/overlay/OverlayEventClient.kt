package com.bayacash.mobile.overlay

import kotlinx.coroutines.flow.Flow

// Same isolation reasoning as streaming/StreamController.kt: the
// ViewModel (ui/overlay/OverlayViewModel.kt) depends on this interface,
// not on OkHttp/SSE plumbing directly, so tests use a fake Flow instead
// of a real socket, and a future transport swap (e.g. moving this feed
// to WebSocket) only touches SseOverlayEventClient.
interface OverlayEventClient {
    // A cold Flow — connecting happens on collection and disconnecting on
    // cancellation, so the caller's lifecycle (typically
    // viewModelScope + repeatOnLifecycle in the real Activity) controls
    // the connection directly rather than this class managing its own.
    fun events(username: String): Flow<OverlayEvent>
}
