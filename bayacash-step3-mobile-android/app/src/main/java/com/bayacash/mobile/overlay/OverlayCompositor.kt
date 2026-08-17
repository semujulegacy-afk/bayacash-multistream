package com.bayacash.mobile.overlay

import android.graphics.Bitmap

// Isolation boundary for the highest-risk piece of Step 4 (see the
// blueprint's own callout). The rest of the app — OverlayViewModel,
// GoLiveViewModel — depends only on this interface, never on
// GlOverlayCompositor's StreamPack-internals-dependent implementation
// directly, for the same reason StreamController isolates StreamPack's
// RTMP API: whatever turns out to be wrong here once this is actually
// run against a real StreamPack build should be a one-file fix.
interface OverlayCompositor {
    // Attaches to whatever the active StreamController is currently
    // streaming from. No-op if compositing isn't supported for the
    // current controller (see NoOpOverlayCompositor) — the app must
    // never crash or block Go Live just because compositing isn't wired
    // up on a given device/build.
    fun attach(target: Any)
    fun detach()

    // Pushes a freshly-rendered overlay frame (tip alert popup / goal
    // bar, rendered off the Compose UI thread — see
    // ui/overlay/OverlayBitmapRenderer.kt) to be composited onto the next
    // encoded video frame. `null` clears the overlay (nothing to show
    // right now) without tearing down the compositor itself.
    fun updateOverlayBitmap(bitmap: Bitmap?)
}

// Default no-op — used whenever compositing hasn't attached successfully
// (e.g. GlOverlayCompositor's setup failed, or performance testing
// on a given low-end device profile disables it per DEVICE_TESTING.md's
// Step 4 addition). Streaming itself must keep working with no overlay
// baked in rather than fail outright.
object NoOpOverlayCompositor : OverlayCompositor {
    override fun attach(target: Any) {}
    override fun detach() {}
    override fun updateOverlayBitmap(bitmap: Bitmap?) {}
}
