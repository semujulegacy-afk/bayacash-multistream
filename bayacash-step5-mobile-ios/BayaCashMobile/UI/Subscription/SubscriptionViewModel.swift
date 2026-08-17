import Foundation

enum SubscriptionStatusUI: Equatable {
    case loading
    case none
    case active(currentPeriodEnd: String?, cancelAtPeriodEnd: Bool)
    case pastDue(currentPeriodEnd: String?)
    case cancelled
}

// successUrl/cancelUrl are required by POST /api/relay/subscription/checkout
// (routes/relay.js) purely for Stripe's own redirect — this app doesn't
// deep-link handle them (no custom URL scheme registered for this MVP);
// the creator just closes the in-app browser and taps refresh, same as
// Android's Custom Tab flow without a return deep link wired up. A real
// deep link (bayacash://multistream/return) is a small, isolated
// follow-up once this gets a device pass — not blocking the flow working
// today.
private let successURL = "https://bayacash.app/multistream/checkout-complete"
private let cancelURL = "https://bayacash.app/multistream/checkout-cancelled"

@MainActor
final class SubscriptionViewModel: ObservableObject {
    @Published private(set) var status: SubscriptionStatusUI = .loading
    @Published var checkoutURL: URL? // set once, screen opens it in SFSafariViewController and clears it
    @Published private(set) var errorMessage: String?
    @Published private(set) var busy = false

    private let relayRepository: RelayRepository

    init(relayRepository: RelayRepository) {
        self.relayRepository = relayRepository
        refresh()
    }

    func refresh() {
        Task {
            status = .loading
            errorMessage = nil
            switch await relayRepository.getSubscriptionStatus() {
            case let .success(body):
                switch body.statusOrNone {
                case "active": status = .active(currentPeriodEnd: body.currentPeriodEnd, cancelAtPeriodEnd: body.cancelAtPeriodEndFlag)
                case "past_due": status = .pastDue(currentPeriodEnd: body.currentPeriodEnd)
                case "cancelled": status = .cancelled
                default: status = .none
                }
            case let .failure(message):
                status = .none
                errorMessage = message
            }
        }
    }

    func startCheckout() {
        Task {
            busy = true
            errorMessage = nil
            switch await relayRepository.startCheckout(successURL: successURL, cancelURL: cancelURL) {
            case let .success(body):
                busy = false
                if let urlString = body.checkoutUrl, let url = URL(string: urlString) {
                    checkoutURL = url
                } else {
                    errorMessage = body.message ?? "Couldn't start checkout. Please try again."
                }
            case let .failure(message):
                busy = false
                errorMessage = message
            }
        }
    }

    func onCheckoutLaunched() {
        checkoutURL = nil
    }

    func cancel(atPeriodEnd: Bool = true) {
        Task {
            busy = true
            switch await relayRepository.cancelSubscription(atPeriodEnd: atPeriodEnd) {
            case .success:
                busy = false
                refresh()
            case let .failure(message):
                busy = false
                errorMessage = message
            }
        }
    }
}
