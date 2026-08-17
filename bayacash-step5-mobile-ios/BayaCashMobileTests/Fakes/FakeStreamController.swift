import Foundation
import Combine
@testable import BayaCashMobile

/// Test double — lets ViewModel tests drive state transitions without a
/// real camera/RTMP stack. Mirrors `FakeStreamController.kt`.
@MainActor
final class FakeStreamController: StreamController {
    private let stateSubject = CurrentValueSubject<StreamState, Never>(.idle)
    var statePublisher: AnyPublisher<StreamState, Never> { stateSubject.eraseToAnyPublisher() }
    var state: StreamState { stateSubject.value }

    private(set) var previewStarted = false
    private(set) var lastGoLiveTarget: StreamTarget?
    private(set) var stopCalled = false
    private(set) var releaseCalled = false
    private(set) var attachedCompositor: OverlayCompositor?

    func setState(_ newState: StreamState) {
        stateSubject.send(newState)
    }

    func startPreview() {
        previewStarted = true
        stateSubject.send(.previewReady)
    }

    func stopPreview() {
        stateSubject.send(.idle)
    }

    func goLive(target: StreamTarget) {
        lastGoLiveTarget = target
        stateSubject.send(.connecting)
    }

    func stop() {
        stopCalled = true
        stateSubject.send(.stopped)
    }

    func release() {
        releaseCalled = true
    }

    func attachOverlayCompositor(_ compositor: OverlayCompositor) {
        attachedCompositor = compositor
    }
}
