import XCTest
@testable import BayaCashMobile

final class SubscriptionViewModelTests: XCTestCase {
    override func setUp() {
        super.setUp()
        StubURLProtocol.stubs = [:]
    }

    private func makeViewModel() -> SubscriptionViewModel {
        let tokenStore = TokenStore()
        tokenStore.saveSession(token: "jwt_abc", username: "maya")
        let client = APIClient(baseURL: URL(string: "https://test.invalid")!, tokenStore: tokenStore, session: StubURLProtocol.session())
        return SubscriptionViewModel(relayRepository: RelayRepository(client: client))
    }

    @MainActor
    func testLoadsNoneStatusOnInit() async {
        StubURLProtocol.stubs["GET /api/relay/subscription"] = .init(statusCode: 200, json: """
        {"success":true,"subscribed":false,"status":"none"}
        """)
        let viewModel = makeViewModel()
        for _ in 0..<50 {
            if case .loading = viewModel.status { try? await Task.sleep(nanoseconds: 20_000_000) } else { break }
        }
        XCTAssertEqual(viewModel.status, .none)
    }

    @MainActor
    func testLoadsActiveStatusWithPeriodEnd() async {
        StubURLProtocol.stubs["GET /api/relay/subscription"] = .init(statusCode: 200, json: """
        {"success":true,"subscribed":true,"status":"active","currentPeriodEnd":"2026-09-15","cancelAtPeriodEnd":false}
        """)
        let viewModel = makeViewModel()
        for _ in 0..<50 {
            if case .loading = viewModel.status { try? await Task.sleep(nanoseconds: 20_000_000) } else { break }
        }
        XCTAssertEqual(viewModel.status, .active(currentPeriodEnd: "2026-09-15", cancelAtPeriodEnd: false))
    }

    @MainActor
    func testStartCheckoutSetsCheckoutURL() async {
        StubURLProtocol.stubs["GET /api/relay/subscription"] = .init(statusCode: 200, json: """
        {"success":true,"subscribed":false,"status":"none"}
        """)
        StubURLProtocol.stubs["POST /api/relay/subscription/checkout"] = .init(statusCode: 200, json: """
        {"success":true,"checkoutUrl":"https://checkout.stripe.com/session_abc","monthlyPrice":9.99,"currency":"USD"}
        """)
        let viewModel = makeViewModel()
        viewModel.startCheckout()

        for _ in 0..<50 where viewModel.checkoutURL == nil {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertEqual(viewModel.checkoutURL?.absoluteString, "https://checkout.stripe.com/session_abc")
    }

    @MainActor
    func testOnCheckoutLaunchedClearsURL() {
        let viewModel = makeViewModel()
        viewModel.startCheckout()
        viewModel.onCheckoutLaunched()
        XCTAssertNil(viewModel.checkoutURL)
    }

    @MainActor
    func testCancelRefreshesStatusOnSuccess() async {
        StubURLProtocol.stubs["GET /api/relay/subscription"] = .init(statusCode: 200, json: """
        {"success":true,"subscribed":true,"status":"active","currentPeriodEnd":"2026-09-15","cancelAtPeriodEnd":true}
        """)
        StubURLProtocol.stubs["POST /api/relay/subscription/cancel"] = .init(statusCode: 200, json: """
        {"success":true,"message":"Cancelled."}
        """)
        let viewModel = makeViewModel()
        for _ in 0..<50 {
            if case .loading = viewModel.status { try? await Task.sleep(nanoseconds: 20_000_000) } else { break }
        }

        viewModel.cancel()
        for _ in 0..<50 where viewModel.busy {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertEqual(viewModel.status, .active(currentPeriodEnd: "2026-09-15", cancelAtPeriodEnd: true))
    }
}
