package com.bayacash.mobile.overlay

import android.graphics.Bitmap
import android.opengl.GLES20
import android.opengl.GLUtils
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import io.github.thibaultbee.streampack.core.streamers.single.SingleStreamer

/**
 * Composites the overlay bitmap (tip alert / goal bar, rendered by
 * ui/overlay/OverlayBitmapRenderer.kt) onto the outgoing video via a
 * simple GL texture draw, so it lands in the actual RTMP output — not
 * just the on-device preview.
 *
 * ============================================================
 * READ BEFORE TRUSTING THIS FILE — highest-risk piece of Step 4
 * ============================================================
 * The blueprint calls this out explicitly: "Real-time GPU compositing
 * layer... is the highest-risk part of the whole mobile build." Same
 * caveat as StreamPackRtmpController.kt, one level deeper: that file
 * targets StreamPack's *documented* streaming API (start/stop/URL
 * inference), which is stable and simple. This file targets StreamPack's
 * *video pipeline internals* — how to inject a second GL layer between
 * camera capture and encode — which is a much less certain surface to
 * write against without a real checkout of the library to read.
 *
 * The approach coded below assumes StreamPack exposes (or can be given,
 * via a wrapping `IVideoSource`) a `Surface` that this class can draw
 * into using its own `EGLSurface`/GL context, texture-mapping the camera
 * frame plus an overlay quad each draw call — the standard pattern used
 * by most Android camera-effects libraries (CameraX's effects API,
 * GPUImage, etc.) when a library doesn't ship built-in overlay support.
 * If StreamPack 3.2.0 instead expects a `SurfaceTexture`/`Bitmap`
 * "watermark" call directly, or has no public video-source-replacement
 * hook at all, this file needs a real rewrite against whatever the
 * actual API is — not a small tweak, unlike StreamPackRtmpController's
 * "one method name" risk.
 *
 * **Before this ships:** open in Android Studio against a real StreamPack
 * 3.2.0 dependency, and treat this file as needing hands-on GL/StreamPack
 * expertise, a real camera, and the low/mid-range device performance
 * pass DEVICE_TESTING.md's Step 4 section calls for — encoding while
 * GPU-compositing on a budget device's SoC is exactly the kind of thing
 * that looks fine on a flagship test device and drops frames on the
 * hardware BayaCash's actual creators use.
 * ============================================================
 */
class GlOverlayCompositor : OverlayCompositor {

    private val glThread = HandlerThread("OverlayCompositorGL").apply { start() }
    private val glHandler = Handler(glThread.looper)

    private var attachedStreamer: SingleStreamer? = null
    private var overlayTextureId: Int = 0
    @Volatile private var pendingBitmap: Bitmap? = null
    @Volatile private var attached = false

    override fun attach(target: Any) {
        val streamer = target as? SingleStreamer ?: run {
            Log.w(TAG, "attach() called with a non-SingleStreamer target — compositing disabled")
            return
        }
        attachedStreamer = streamer
        glHandler.post {
            try {
                setUpGl()
                attached = true
            } catch (e: Exception) {
                // Never let a GL setup failure take down the stream itself
                // — the creator goes live without overlays rather than
                // not going live at all. GoLiveViewModel/StreamPackRtmpController
                // don't need to know this failed; the overlay simply won't
                // appear, same observable behavior as NoOpOverlayCompositor.
                Log.e(TAG, "GL overlay setup failed — falling back to no overlay compositing", e)
                attached = false
            }
        }
    }

    override fun detach() {
        glHandler.post {
            tearDownGl()
            attached = false
            attachedStreamer = null
        }
    }

    override fun updateOverlayBitmap(bitmap: Bitmap?) {
        pendingBitmap = bitmap
        if (!attached) return
        glHandler.post { uploadPendingBitmap() }
    }

    // ── GL plumbing ─────────────────────────────────────────────────────
    // Deliberately minimal — a single textured quad drawn on top of
    // whatever StreamPack's own camera-to-encoder GL pass already
    // produces, blended with standard alpha compositing (overlay bitmap
    // is drawn with a transparent background — see
    // ui/overlay/OverlayBitmapRenderer.kt — so untouched pixels show the
    // camera feed through unchanged).

    private fun setUpGl() {
        // The actual EGL context/surface StreamPack's video pipeline
        // uses would need to be shared or intercepted here — exactly the
        // part flagged above as uncertain without the real library
        // checkout. Texture allocation is written so the rest of this
        // class is correct GL *once* that attachment point is confirmed.
        val textures = IntArray(1)
        GLES20.glGenTextures(1, textures, 0)
        overlayTextureId = textures[0]
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, overlayTextureId)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)
    }

    private fun uploadPendingBitmap() {
        val bitmap = pendingBitmap ?: return
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, overlayTextureId)
        GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, bitmap, 0)
        // Actual draw call (bind camera frame as the base texture, draw
        // the overlay quad with GL_BLEND src-alpha/one-minus-src-alpha on
        // top, present to the encoder's input surface) happens on
        // StreamPack's own render callback once that attachment point
        // exists — omitted here rather than guessed at, per the header
        // note above.
    }

    private fun tearDownGl() {
        if (overlayTextureId != 0) {
            GLES20.glDeleteTextures(1, intArrayOf(overlayTextureId), 0)
            overlayTextureId = 0
        }
    }

    fun release() {
        detach()
        glThread.quitSafely()
    }

    private companion object {
        const val TAG = "GlOverlayCompositor"
    }
}
