import XCTest
@testable import BayaCashMobile

final class GoLiveViewModelTests: XCTestCase {
    override func setUp() {
        super.setUp()
        StubURLProtocol.stubs = [:]
    }

    private func makeViewModel(
        streamController: FakeStreamController = FakeStreamController(),
        overlayEventClient: FakeOverlayEventClient = FakeOverlayEventClient(),
        overlayCompositor: FakeOverlayCompositor = FakeOverlayCompositor()
    ) -> GoLiveViewModel {
        let tokenStore = TokenStore()
        tokenStore.saveSession(token: "jwt_abc", username: "maya")
        let client = APIClient(baseURL: URL(string: "https://test.invalid")!, tokenStore: tokenStore, session: StubURLProtocol.session())
        return GoLiveViewModel(
            streamController: streamController,
            relayRepository: RelayRepository(client: client),
            overlayEventClient: overlayEventClient,
            overlayCompositor: overlayCompositor,
            username: "maya"
        )
    }

    @MainActor
    func testAttachesOverlayCompositorOnInit() {
        let controller = FakeStreamController()
        let compositor = FakeOverlayCompositor()
        _ = makeViewModel(streamController: controller, overlayCompositor: compositor)
        XCTAssertTrue(controller.attachedCompositor === compositor)
    }

    @MainActor
    func testPermissionsGrantedStartsPreview() {
        let controller = FakeStreamController()
        let viewModel = makeViewModel(streamController: controller)
        viewModel.onPermissionsResult(granted: true)
        XCTAssertTrue(controller.previewStarted)
    }

    @MainActor
    func testPermissionsDeniedDoesNotStartPreview() {
        let controller = FakeStreamController()
        let viewModel = makeViewModel(streamController: controller)
        viewModel.onPermissionsResult(granted: false)
        XCTAssertFalse(controller.previewStarted)
    }

    @MainActor
    func testReadyIngestGoLiveUsesRelayTarget() async {
        StubURLProtocol.stubs["GET /api/relay/ingest-url"] = .init(statusCode: 200, json: """
        {"success":true,"server":"rtmp://relay.bayacash.app/live","streamKey":"sk_abc","ingestUrl":"rtmp://relay.bayacash.app/live?key=sk_abc"}
        """)
        let controller = FakeStreamController()
        let viewModel = makeViewModel(streamController: controller)

        for _ in 0..<50 {
            if case .ready = viewModel.ingestState { break }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }

        viewModel.goLive()
        XCTAssertEqual(controller.lastGoLiveTarget?.ingestURL(), "rtmp://relay.bayacash.app/live?key=sk_abc")
    }

    @MainActor
    func testUnavailableIngestFallsBackToManualFormValidation() async {
        StubURLProtocol.stubs["GET /api/relay/ingest-url"] = .init(statusCode: 500, json: "{}")
        let controller = FakeStreamController()
        let viewModel = makeViewModel(streamController: controller)

        for _ in 0..<50 {
            if case .unavailable = viewModel.ingestState { break }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }

        viewModel.goLive() // no manual fields filled in — should be rejected locally, never reach the controller
        XCTAssertNil(controller.lastGoLiveTarget)
        XCTAssertNotNil(viewModel.destination.validationError)
    }

    @MainActor
    func testUnavailableIngestManualEntrySucceedsAfterValidInput() async {
        StubURLProtocol.stubs["GET /api/relay/ingest-url"] = .init(statusCode: 500, json: "{}")
        let controller = FakeStreamController()
        let viewModel = makeViewModel(streamController: controller)

        for _ in 0..<50 {
            if case .unavailable = viewModel.ingestState { break }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }

        viewModel.onRtmpURLChange("rtmp://a.rtmp.youtube.com/live2")
        viewModel.onStreamKeyChange("abcd-1234")
        viewModel.goLive()

        XCTAssertEqual(controller.lastGoLiveTarget?.ingestURL(), "rtmp://a.rtmp.youtube.com/live2/abcd-1234")
    }

    @MainActor
    func testStopDelegatesToStreamController() {
        let controller = FakeStreamController()
        let viewModel = makeViewModel(streamController: controller)
        viewModel.stop()
        XCTAssertTrue(controller.stopCalled)
    }

    @MainActor
    func testReleaseDelegatesToStreamController() {
        let controller = FakeStreamController()
        let viewModel = makeViewModel(streamController: controller)
        viewModel.release()
        XCTAssertTrue(controller.releaseCalled)
    }

    @MainActor
    func testTipEventUpdatesOverlayStateAndPushesImage() async {
        let overlayEventClient = FakeOverlayEventClient()
        let compositor = FakeOverlayCompositor()
        let viewModel = makeViewModel(overlayEventClient: overlayEventClient, overlayCompositor: compositor)

        overlayEventClient.emit(.tip(amount: 5, currency: "USD", txId: nil, giftId: nil, giftName: nil))

        for _ in 0..<50 where viewModel.overlay.tipAlert == nil {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertNotNil(viewModel.overlay.tipAlert)
        XCTAssertGreaterThan(compositor.updateCount, 0)
    }

    @MainActor
    func testStreamControllerStateChangesArePublished() async {
        let controller = FakeStreamController()
        let viewModel = makeViewModel(streamController: controller)
        controller.setState(.live(startedAt: Date()))

        for _ in 0..<50 {
            if case .live = viewModel.streamState { break }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        guard case .live = viewModel.streamState else { return XCTFail("expected .live") }
    }
}
