import XCTest
@testable import BayaCashMobile

final class DestinationsViewModelTests: XCTestCase {
    override func setUp() {
        super.setUp()
        StubURLProtocol.stubs = [:]
    }

    private func makeViewModel() -> DestinationsViewModel {
        let tokenStore = TokenStore()
        tokenStore.saveSession(token: "jwt_abc", username: "maya")
        let client = APIClient(baseURL: URL(string: "https://test.invalid")!, tokenStore: tokenStore, session: StubURLProtocol.session())
        return DestinationsViewModel(relayRepository: RelayRepository(client: client))
    }

    @MainActor
    func testLoadsDestinationsOnInit() async {
        StubURLProtocol.stubs["GET /api/relay/destinations"] = .init(statusCode: 200, json: """
        {"success":true,"destinations":[{"id":"d1","platform":"youtube","label":"Main","rtmpUrl":"rtmp://a.rtmp.youtube.com/live2","streamKeyLast4":"9f2a","enabled":true,"createdAt":null,"updatedAt":null}]}
        """)
        let viewModel = makeViewModel()

        for _ in 0..<50 where viewModel.loading {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertEqual(viewModel.destinations.count, 1)
        XCTAssertFalse(viewModel.loading)
    }

    @MainActor
    func testAddDestinationValidationRejectsEmptyPlatform() {
        let viewModel = makeViewModel()
        viewModel.onRtmpURLChange("rtmp://a.rtmp.youtube.com/live2")
        viewModel.onStreamKeyChange("abcd")
        viewModel.addDestination()
        XCTAssertEqual(viewModel.form.validationError, "Choose a platform (e.g. youtube, twitch, custom).")
    }

    @MainActor
    func testAddDestinationValidationRejectsBadURL() {
        let viewModel = makeViewModel()
        viewModel.onPlatformChange("youtube")
        viewModel.onRtmpURLChange("not-a-url")
        viewModel.onStreamKeyChange("abcd")
        viewModel.addDestination()
        XCTAssertNotNil(viewModel.form.validationError)
    }

    @MainActor
    func testSuccessfulAddClearsFormAndAppendsDestination() async {
        StubURLProtocol.stubs["GET /api/relay/destinations"] = .init(statusCode: 200, json: """
        {"success":true,"destinations":[]}
        """)
        StubURLProtocol.stubs["POST /api/relay/destinations"] = .init(statusCode: 200, json: """
        {"success":true,"destination":{"id":"d2","platform":"twitch","label":null,"rtmpUrl":"rtmp://live.twitch.tv/app","streamKeyLast4":"abcd","enabled":true,"createdAt":null,"updatedAt":null}}
        """)
        let viewModel = makeViewModel()
        viewModel.onPlatformChange("twitch")
        viewModel.onRtmpURLChange("rtmp://live.twitch.tv/app")
        viewModel.onStreamKeyChange("live_abcd")
        viewModel.addDestination()

        for _ in 0..<50 where viewModel.destinations.isEmpty {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertEqual(viewModel.destinations.count, 1)
        XCTAssertEqual(viewModel.form.platform, "") // form reset
    }

    @MainActor
    func testDeleteRemovesDestinationFromList() async {
        StubURLProtocol.stubs["GET /api/relay/destinations"] = .init(statusCode: 200, json: """
        {"success":true,"destinations":[{"id":"d1","platform":"youtube","label":"Main","rtmpUrl":"rtmp://a.rtmp.youtube.com/live2","streamKeyLast4":"9f2a","enabled":true,"createdAt":null,"updatedAt":null}]}
        """)
        StubURLProtocol.stubs["DELETE /api/relay/destinations/d1"] = .init(statusCode: 200, json: """
        {"success":true,"message":"Deleted."}
        """)
        let viewModel = makeViewModel()
        for _ in 0..<50 where viewModel.loading {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        guard let destination = viewModel.destinations.first else { return XCTFail("expected a destination") }

        viewModel.delete(destination)
        for _ in 0..<50 where !viewModel.destinations.isEmpty {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertTrue(viewModel.destinations.isEmpty)
    }
}
