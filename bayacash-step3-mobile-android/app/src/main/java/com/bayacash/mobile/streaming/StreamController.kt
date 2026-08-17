package com.bayacash.mobile.streaming

import com.bayacash.mobile.overlay.OverlayCompositor
import kotlinx.coroutines.flow.StateFlow

// The ViewModel (ui/golive/GoLiveViewModel.kt) depends on this interface,
// not on StreamPack directly — two reasons:
//   1. Third-party live-streaming SDKs' APIs shift between major versions
//      (StreamPack itself did a package rename/move at 3.0.0 — see
//      DECISIONS.md). Isolating it behind one interface means an SDK
//      upgrade only touches StreamPackRtmpController, not the ViewModel
//      or its tests.
//   2. Testability — GoLiveViewModelTest uses FakeStreamController
//      (tests/) instead of needing a real camera/encoder/network stack,
//      which plain JVM unit tests can't exercise anyway (no Android
//      framework classes available under `node --test`-equivalent JVM
//      unit tests; that's what androidTest/instrumented tests are for).
interface StreamController {
    val state: StateFlow<StreamState>

    // Starts camera+mic preview without pushing anywhere yet — lets the
    // creator see themselves before hitting Go Live.
    fun startPreview()
    fun stopPreview()

    fun goLive(target: StreamTarget)
    fun stop()

    // Step 4 addition — hands the controller an OverlayCompositor to
    // attach to whatever internal video pipeline object it streams from
    // (StreamPackRtmpController passes its SingleStreamer; FakeStreamController
    // just records the call for tests). Defaults to a no-op so existing
    // callers/tests from Step 3 that never call this keep compiling and
    // behaving exactly as before.
    fun attachOverlayCompositor(compositor: OverlayCompositor) {}

    // Releases the camera/encoder/RTMP resources entirely. Call on
    // Activity/Screen teardown, not just on stop() — stop() alone leaves
    // the preview running so the creator can immediately go live again.
    fun release()
}
