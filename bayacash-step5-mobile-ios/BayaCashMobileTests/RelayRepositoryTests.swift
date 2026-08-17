import XCTest
@testable import BayaCashMobile

final class RelayRepositoryTests: XCTestCase {
    override func setUp() {
        super.setUp()
        StubURLProtocol.stubs = [:]
    }

    private func makeRepository() -> RelayRepository {
        let tokenStore = TokenStore()
        tokenStore.saveSession(token: "jwt_abc", username: "maya")
        let client = APIClient(baseURL: URL(string: "https://test.invalid")!, tokenStore: tokenStore, session: StubURLProtocol.session())
        return RelayRepository(client: client)
    }

    func testListDestinationsReturnsParsedList() async {
        StubURLProtocol.stubs["GET /api/relay/destinations"] = .init(statusCode: 200, json: """
        {"success":true,"destinations":[{"id":"d1","platform":"youtube","label":"Main","rtmpUrl":"rtmp://a.rtmp.youtube.com/live2","streamKeyLast4":"9f2a","enabled":true,"createdAt":null,"updatedAt":null}]}
        """)
        let result = await makeRepository().listDestinations()
        guard case let .success(list) = result else { return XCTFail("expected .success") }
        XCTAssertEqual(list.count, 1)
        XCTAssertEqual(list.first?.platform, "youtube")
    }

    func testListDestinationsEmptyArrayReturnsEmptyList() async {
        StubURLProtocol.stubs["GET /api/relay/destinations"] = .init(statusCode: 200, json: """
        {"success":true,"destinations":[]}
        """)
        let result = await makeRepository().listDestinations()
        guard case let .success(list) = result else { return XCTFail("expected .success") }
        XCTAssertTrue(list.isEmpty)
    }

    func testAddDestinationSuccess() async {
        StubURLProtocol.stubs["POST /api/relay/destinations"] = .init(statusCode: 200, json: """
        {"success":true,"destination":{"id":"d2","platform":"twitch","label":null,"rtmpUrl":"rtmp://live.twitch.tv/app","streamKeyLast4":"abcd","enabled":true,"createdAt":null,"updatedAt":null}}
        """)
        let result = await makeRepository().addDestination(platform: "twitch", label: nil, rtmpUrl: "rtmp://live.twitch.tv/app", streamKey: "live_abcd")
        guard case let .success(destination) = result else { return XCTFail("expected .success") }
        XCTAssertEqual(destination.id, "d2")
    }

    func testAddDestinationConflictReturnsBackendMessage() async {
        StubURLProtocol.stubs["POST /api/relay/destinations"] = .init(statusCode: 409, json: """
        {"success":false,"message":"You already have a destination for this platform."}
        """)
        let result = await makeRepository().addDestination(platform: "twitch", label: nil, rtmpUrl: "rtmp://live.twitch.tv/app", streamKey: "live_abcd")
        guard case let .failure(message) = result else { return XCTFail("expected .failure") }
        XCTAssertEqual(message, "You already have a destination for this platform.")
    }

    func testSetEnabledReturnsUpdatedDestination() async {
        StubURLProtocol.stubs["PATCH /api/relay/destinations/d1"] = .init(statusCode: 200, json: """
        {"success":true,"destination":{"id":"d1","platform":"youtube","label":"Main","rtmpUrl":"rtmp://a.rtmp.youtube.com/live2","streamKeyLast4":"9f2a","enabled":false,"createdAt":null,"updatedAt":null}}
        """)
        let result = await makeRepository().setEnabled(id: "d1", enabled: false)
        guard case let .success(destination) = result else { return XCTFail("expected .success") }
        XCTAssertFalse(destination.enabled)
    }

    func testDeleteDestinationSuccess() async {
        StubURLProtocol.stubs["DELETE /api/relay/destinations/d1"] = .init(statusCode: 200, json: """
        {"success":true,"message":"Deleted."}
        """)
        let result = await makeRepository().deleteDestination(id: "d1")
        guard case .success = result else { return XCTFail("expected .success") }
    }

    func testGetIngestURLReturnsServerAndKey() async {
        StubURLProtocol.stubs["GET /api/relay/ingest-url"] = .init(statusCode: 200, json: """
        {"success":true,"server":"rtmp://relay.bayacash.app/live","streamKey":"sk_abc","ingestUrl":"rtmp://relay.bayacash.app/live?key=sk_abc"}
        """)
        let result = await makeRepository().getIngestURL()
        guard case let .success(body) = result else { return XCTFail("expected .success") }
        XCTAssertEqual(body.server, "rtmp://relay.bayacash.app/live")
        XCTAssertEqual(body.ingestUrl, "rtmp://relay.bayacash.app/live?key=sk_abc")
    }

    func testGetSubscriptionStatusParsesActiveStatus() async {
        StubURLProtocol.stubs["GET /api/relay/subscription"] = .init(statusCode: 200, json: """
        {"success":true,"subscribed":true,"status":"active","currentPeriodEnd":"2026-09-15","cancelAtPeriodEnd":false}
        """)
        let result = await makeRepository().getSubscriptionStatus()
        guard case let .success(body) = result else { return XCTFail("expected .success") }
        XCTAssertEqual(body.statusOrNone, "active")
        XCTAssertFalse(body.cancelAtPeriodEndFlag)
    }

    func testUnauthorizedFallsBackToGenericMessage() async {
        StubURLProtocol.stubs["GET /api/relay/destinations"] = .init(statusCode: 401, json: "{}")
        let result = await makeRepository().listDestinations()
        guard case let .failure(message) = result else { return XCTFail("expected .failure") }
        XCTAssertEqual(message, "Please log in again.")
    }
}
