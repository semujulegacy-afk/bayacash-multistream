import CoreGraphics
import HaishinKit

/// Composites the overlay image (tip alert / goal bar, rendered by
/// `OverlayImageRenderer`) onto the outgoing video via HaishinKit's own
/// off-screen video mixer, so it lands in the actual RTMP output — not
/// just an on-device preview.
///
/// ============================================================
/// READ BEFORE TRUSTING THIS FILE
/// ============================================================
/// One genuine piece of good news over the Android build: HaishinKit
/// ships a **documented, public** API for exactly this
/// (`RTMPStream.videoMixerSettings.mode = .offscreen` +
/// `stream.screen.addChild(_:)` with an `ImageScreenObject`/
/// `TextScreenObject`) — its own README lists "Video mixing... display
/// any text or bitmap on a video during broadcasting" as a supported
/// feature, and its reference docs show the exact
/// `ImageScreenObject().cgImage = ...` pattern this file targets. That's
/// a materially different risk profile than Android's
/// `GlOverlayCompositor.kt`, which had to target StreamPack's
/// *undocumented internals* because StreamPack has no built-in overlay
/// support at all.
///
/// That said, this still wasn't compiled against a real HaishinKit
/// checkout in the environment it was written in (no Xcode/macOS
/// toolchain — see DECISIONS.md), and two specific things are worth a
/// verification pass before this ships:
///   1. Whether `ImageScreenObject.cgImage` can be reassigned on every
///      new overlay frame (tip alert appears/goal bar updates) cheaply
///      enough for real-time use, or whether the object needs to be
///      removed/re-added to `stream.screen` per update — the docs show
///      setting it once at setup, not a per-frame update loop.
///   2. Whether `stream.videoMixerSettings.mode = .offscreen` changes
///      encoder behavior/performance in a way that matters on
///      lower-end iPhones still in BayaCash's target markets — same
///      "looks fine on a flagship, drops frames on budget hardware"
///      concern `DEVICE_TESTING.md` calls out for Android.
///
/// If either assumption is wrong, this is a smaller fix than Android's
/// GL file needed (real public API to read, not internals to guess at)
/// but still not a zero-risk one — treat it as needing a real device
/// pass, not just a read-through, before it ships.
/// ============================================================
final class ScreenObjectOverlayCompositor: OverlayCompositor {

    private var attachedStream: RTMPStream?
    private var imageScreenObject: ImageScreenObject?
    private var attached = false

    func attach(to target: Any) {
        guard let stream = target as? RTMPStream else {
            #if DEBUG
            print("ScreenObjectOverlayCompositor: attach() called with a non-RTMPStream target — compositing disabled")
            #endif
            return
        }
        attachedStream = stream

        Task {
            do {
                try await setUpScreen(on: stream)
                attached = true
            } catch {
                // Never let a screen-mixer setup failure take down the
                // stream itself — the creator goes live without
                // overlays rather than not going live at all. Same
                // fallback philosophy as Android's GlOverlayCompositor.
                #if DEBUG
                print("ScreenObjectOverlayCompositor: screen setup failed — falling back to no overlay compositing: \(error)")
                #endif
                attached = false
            }
        }
    }

    func detach() {
        Task {
            if let stream = attachedStream, let overlay = imageScreenObject {
                try? await stream.screen.removeChild(overlay)
            }
            attached = false
            attachedStream = nil
            imageScreenObject = nil
        }
    }

    func updateOverlayImage(_ image: CGImage?) {
        guard attached, let overlay = imageScreenObject else { return }
        Task {
            // Untouched pixels stay transparent (see
            // OverlayImageRenderer — the render target is always
            // transparent, so setting `cgImage = nil` when there's
            // nothing to show simply removes the overlay's contribution
            // rather than needing to hide/show the ScreenObject itself.
            overlay.cgImage = image
        }
    }

    // MARK: - HaishinKit screen setup

    private func setUpScreen(on stream: RTMPStream) async throws {
        // Off-screen mixing is what actually lets a composited frame
        // (camera + overlay) reach the encoder, rather than only ever
        // showing an overlay in the on-device preview view.
        stream.videoMixerSettings.mode = .offscreen
        try await stream.screen.startRunning()

        let overlay = ImageScreenObject()
        // Full-frame overlay: OverlayImageRenderer already lays out the
        // tip alert / goal bar within a full-size transparent canvas
        // matching the capture resolution, so the ScreenObject itself
        // just needs to cover the whole frame at (0,0) rather than being
        // separately positioned per-widget the way Android's version
        // (which draws widgets directly onto one Bitmap already) does.
        overlay.horizontalAlignment = .left
        overlay.verticalAlignment = .top
        overlay.size = .init(width: Self.captureWidth, height: Self.captureHeight)

        try await stream.screen.addChild(overlay)
        imageScreenObject = overlay
    }

    // Matches the capture resolution OverlayImageRenderer targets — see
    // GoLiveViewModel's renderer construction. Kept as a constant here
    // rather than read back from the stream/device for the same
    // "not wired up yet, flagged as a follow-up" reason
    // Android's DECISIONS.md gives for its own hardcoded resolution.
    static let captureWidth = 1080
    static let captureHeight = 1920
}
