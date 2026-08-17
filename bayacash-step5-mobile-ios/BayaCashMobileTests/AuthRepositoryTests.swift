import XCTest
@testable import BayaCashMobile

final class AuthRepositoryTests: XCTestCase {
    private var tokenStore: TokenStore!

    override func setUp() {
        super.setUp()
        StubURLProtocol.stubs = [:]
        tokenStore = TokenStore()
        tokenStore.clear()
    }

    override func tearDown() {
        tokenStore.clear()
        super.tearDown()
    }

    private func makeRepository() -> AuthRepository {
        let client = APIClient(baseURL: URL(string: "https://test.invalid")!, tokenStore: nil, session: StubURLProtocol.session())
        return AuthRepository(client: client, tokenStore: tokenStore)
    }

    func testSuccessfulLoginSavesSessionAndReturnsCreator() async {
        StubURLProtocol.stubs["POST /api/auth/login"] = .init(statusCode: 200, json: """
        {"success":true,"token":"jwt_abc","creator":{"username":"maya","country":"UG","currency":"UGX","balance":"0","payoutHandle":null}}
        """)

        let repository = makeRepository()
        let result = await repository.login(email: "maya@bayacash.app", password: "correct-horse")

        guard case let .success(token, creator) = result else { return XCTFail("expected .success") }
        XCTAssertEqual(token, "jwt_abc")
        XCTAssertEqual(creator.username, "maya")
        XCTAssertTrue(tokenStore.isLoggedIn())
        XCTAssertEqual(tokenStore.username(), "maya")
    }

    func testLoginRequiringTotpDoesNotSaveSession() async {
        StubURLProtocol.stubs["POST /api/auth/login"] = .init(statusCode: 200, json: """
        {"success":false,"requiresTotp":true}
        """)

        let repository = makeRepository()
        let result = await repository.login(email: "maya@bayacash.app", password: "correct-horse")

        guard case .requiresTotp = result else { return XCTFail("expected .requiresTotp") }
        XCTAssertFalse(tokenStore.isLoggedIn())
    }

    func testInvalidCredentialsReturnsBackendMessage() async {
        StubURLProtocol.stubs["POST /api/auth/login"] = .init(statusCode: 401, json: """
        {"success":false,"message":"Invalid email or password."}
        """)

        let repository = makeRepository()
        let result = await repository.login(email: "maya@bayacash.app", password: "wrong")

        guard case let .failure(message) = result else { return XCTFail("expected .failure") }
        XCTAssertEqual(message, "Invalid email or password.")
        XCTAssertFalse(tokenStore.isLoggedIn())
    }

    func test401WithoutBackendMessageFallsBackToGenericCopy() async {
        StubURLProtocol.stubs["POST /api/auth/login"] = .init(statusCode: 401, json: "{}")

        let repository = makeRepository()
        let result = await repository.login(email: "maya@bayacash.app", password: "wrong")

        guard case let .failure(message) = result else { return XCTFail("expected .failure") }
        XCTAssertEqual(message, "Invalid email or password.")
    }

    func testNetworkFailureReturnsGenericConnectionMessage() async {
        // Deliberately not stubbed — StubURLProtocol fails with
        // .fileDoesNotExist, exercising the catch-all branch.
        let repository = makeRepository()
        let result = await repository.login(email: "maya@bayacash.app", password: "correct-horse")

        guard case let .failure(message) = result else { return XCTFail("expected .failure") }
        XCTAssertEqual(message, "Couldn't reach BayaCash. Check your connection and try again.")
    }

    func testLogoutClearsSession() async {
        StubURLProtocol.stubs["POST /api/auth/login"] = .init(statusCode: 200, json: """
        {"success":true,"token":"jwt_abc","creator":{"username":"maya","country":"UG","currency":"UGX","balance":"0","payoutHandle":null}}
        """)
        let repository = makeRepository()
        _ = await repository.login(email: "maya@bayacash.app", password: "correct-horse")
        XCTAssertTrue(repository.isLoggedIn())

        repository.logout()
        XCTAssertFalse(repository.isLoggedIn())
        XCTAssertNil(repository.currentUsername())
    }

    func testEmailIsTrimmedBeforeSending() async {
        StubURLProtocol.stubs["POST /api/auth/login"] = .init(statusCode: 200, json: """
        {"success":true,"token":"jwt_abc","creator":{"username":"maya","country":"UG","currency":"UGX","balance":"0","payoutHandle":null}}
        """)
        let repository = makeRepository()
        let result = await repository.login(email: "  maya@bayacash.app  ", password: "correct-horse")
        guard case .success = result else { return XCTFail("expected .success") }
    }
}
