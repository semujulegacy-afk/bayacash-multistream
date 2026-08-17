import Foundation
@testable import BayaCashMobile

/// Test double for the SSE overlay feed — lets ViewModel tests push
/// events on demand instead of connecting a real socket. Mirrors the
/// fakes in `OverlayTestDoubles.kt`.
final class FakeOverlayEventClient: OverlayEventClient {
    private var continuation: AsyncStream<OverlayEvent>.Continuation?

    func events(username: String) -> AsyncStream<OverlayEvent> {
        AsyncStream { continuation in
            self.continuation = continuation
        }
    }

    func emit(_ event: OverlayEvent) {
        continuation?.yield(event)
    }

    func finish() {
        continuation?.finish()
    }
}

/// Records every call instead of touching a real HaishinKit stream —
/// mirrors the fake `OverlayCompositor` in `OverlayTestDoubles.kt`.
final class FakeOverlayCompositor: OverlayCompositor {
    private(set) var attachedTarget: Any?
    private(set) var detachCalled = false
    private(set) var lastImage: CGImage?
    private(set) var updateCount = 0

    func attach(to target: Any) { attachedTarget = target }
    func detach() { detachCalled = true }
    func updateOverlayImage(_ image: CGImage?) {
        lastImage = image
        updateCount += 1
    }
}
