import Foundation
import Combine

/// GoLiveViewModel depends on this protocol, not on HaishinKit directly —
/// two reasons, same as Android's `StreamController.kt`:
///   1. Third-party live-streaming SDKs shift their API between major
///      versions (HaishinKit's own v2 beta line changed its
///      connect/publish surface to Swift async/await mid-series — see
///      DECISIONS.md). Isolating it behind one protocol means an SDK
///      upgrade only touches `HaishinKitRtmpController`, never the
///      ViewModel or its tests.
///   2. Testability — `GoLiveViewModelTests` uses `FakeStreamController`
///      instead of a real camera/encoder/network stack, which an XCTest
///      unit test target can't exercise anyway (no camera hardware
///      access in a plain unit-test run).
@MainActor
protocol StreamController: AnyObject {
    var statePublisher: AnyPublisher<StreamState, Never> { get }
    var state: StreamState { get }

    // Starts camera+mic preview without pushing anywhere yet — lets the
    // creator see themselves before hitting Go Live.
    func startPreview()
    func stopPreview()

    func goLive(target: StreamTarget)
    func stop()

    // Step 4-equivalent addition — hands the controller an
    // OverlayCompositor to attach to whatever internal video pipeline
    // object it streams from. Default no-op via protocol extension below
    // so callers/tests that never call this keep compiling and behaving
    // exactly as before.
    func attachOverlayCompositor(_ compositor: OverlayCompositor)

    // Releases the camera/encoder/RTMP resources entirely. Call on view
    // teardown, not just on stop() — stop() alone leaves the preview
    // running so the creator can immediately go live again.
    func release()
}

extension StreamController {
    func attachOverlayCompositor(_ compositor: OverlayCompositor) {}
}
