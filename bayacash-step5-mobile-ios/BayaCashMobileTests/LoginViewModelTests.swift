import XCTest
@testable import BayaCashMobile

final class LoginViewModelTests: XCTestCase {
    override func setUp() {
        super.setUp()
        StubURLProtocol.stubs = [:]
    }

    private func makeViewModel() -> LoginViewModel {
        let tokenStore = TokenStore()
        tokenStore.clear()
        let client = APIClient(baseURL: URL(string: "https://test.invalid")!, tokenStore: nil, session: StubURLProtocol.session())
        let repository = AuthRepository(client: client, tokenStore: tokenStore)
        return LoginViewModel(authRepository: repository)
    }

    @MainActor
    func testEmptyFieldsShowsValidationErrorWithoutCallingNetwork() {
        let viewModel = makeViewModel()
        viewModel.submit()
        XCTAssertEqual(viewModel.errorMessage, "Enter your email and password.")
        XCTAssertNil(viewModel.loggedInUsername)
    }

    @MainActor
    func testSuccessfulLoginSetsLoggedInUsername() async {
        StubURLProtocol.stubs["POST /api/auth/login"] = .init(statusCode: 200, json: """
        {"success":true,"token":"jwt_abc","creator":{"username":"maya","country":"UG","currency":"UGX","balance":"0","payoutHandle":null}}
        """)
        let viewModel = makeViewModel()
        viewModel.email = "maya@bayacash.app"
        viewModel.password = "correct-horse"
        viewModel.submit()

        // Poll briefly for the async Task to complete — xUnit has no
        // built-in "await published value" helper the way a Combine
        // expectation would give us for a plain async Task write.
        for _ in 0..<50 where viewModel.loggedInUsername == nil {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertEqual(viewModel.loggedInUsername, "maya")
        XCTAssertFalse(viewModel.isLoading)
    }

    @MainActor
    func testRequiresTotpSetsAwaitingFlagWithoutLoggingIn() async {
        StubURLProtocol.stubs["POST /api/auth/login"] = .init(statusCode: 200, json: """
        {"success":false,"requiresTotp":true}
        """)
        let viewModel = makeViewModel()
        viewModel.email = "maya@bayacash.app"
        viewModel.password = "correct-horse"
        viewModel.submit()

        for _ in 0..<50 where !viewModel.awaitingTotp {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertTrue(viewModel.awaitingTotp)
        XCTAssertNil(viewModel.loggedInUsername)
    }

    @MainActor
    func testTypingClearsPriorErrorMessage() {
        let viewModel = makeViewModel()
        viewModel.submit() // sets an error
        XCTAssertNotNil(viewModel.errorMessage)
        viewModel.email = "m"
        XCTAssertNil(viewModel.errorMessage)
    }
}
