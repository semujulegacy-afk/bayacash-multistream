package com.bayacash.mobile.overlay

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow

/** Test double — emits a fixed script of events, then simply suspends (no more events) rather than closing, mirroring the real SSE client's long-lived-connection shape. */
class FakeOverlayEventClient(private val script: List<OverlayEvent> = emptyList()) : OverlayEventClient {
    var lastRequestedUsername: String? = null
        private set

    override fun events(username: String): Flow<OverlayEvent> = flow {
        lastRequestedUsername = username
        for (event in script) emit(event)
        // Deliberately never completes — a real SSE connection doesn't
        // either until cancelled — so collectors relying on
        // viewModelScope cancellation (not flow completion) to stop are
        // exercised the same way they would be against the real client.
        kotlinx.coroutines.awaitCancellation()
    }
}

/** Test double — records calls without touching any GL/Android API. */
class FakeOverlayCompositor : OverlayCompositor {
    var attachedTarget: Any? = null
        private set
    var detachCalled = false
        private set
    val bitmapUpdates = mutableListOf<android.graphics.Bitmap?>()

    override fun attach(target: Any) {
        attachedTarget = target
    }

    override fun detach() {
        detachCalled = true
    }

    override fun updateOverlayBitmap(bitmap: android.graphics.Bitmap?) {
        bitmapUpdates += bitmap
    }
}
