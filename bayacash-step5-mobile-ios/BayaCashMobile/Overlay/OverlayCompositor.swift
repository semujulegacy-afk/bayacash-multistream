import CoreGraphics

/// Isolation boundary for the highest-risk piece of this build (see the
/// blueprint's own callout for Android's equivalent Step 4 work — the
/// same is true here). The rest of the app — `GoLiveViewModel` — depends
/// only on this protocol, never on `MetalOverlayCompositor`'s
/// HaishinKit-internals-dependent implementation directly, for the same
/// reason `StreamController` isolates HaishinKit's RTMP API: whatever
/// turns out to be wrong here once this is actually run against a real
/// HaishinKit build should be a one-file fix.
protocol OverlayCompositor: AnyObject {
    // Attaches to whatever the active StreamController is currently
    // streaming from (an `RTMPStream`, typed as `Any` here the same way
    // Android's version takes `Any` rather than importing StreamPack
    // types into this protocol). No-op if compositing isn't supported
    // for the current controller (see `NoOpOverlayCompositor`) — the app
    // must never crash or block Go Live just because compositing isn't
    // wired up on a given device/build.
    func attach(to target: Any)
    func detach()

    // Pushes a freshly-rendered overlay frame (tip alert popup / goal
    // bar, rendered off the main actor — see `OverlayImageRenderer`) to
    // be composited onto the next encoded video frame. `nil` clears the
    // overlay (nothing to show right now) without tearing down the
    // compositor itself.
    func updateOverlayImage(_ image: CGImage?)
}

/// Default no-op — used whenever compositing hasn't attached
/// successfully (e.g. `MetalOverlayCompositor`'s setup failed, or
/// performance testing on a given device profile disables it per
/// `DEVICE_TESTING.md`). Streaming itself must keep working with no
/// overlay baked in rather than fail outright.
final class NoOpOverlayCompositor: OverlayCompositor {
    func attach(to target: Any) {}
    func detach() {}
    func updateOverlayImage(_ image: CGImage?) {}
}
