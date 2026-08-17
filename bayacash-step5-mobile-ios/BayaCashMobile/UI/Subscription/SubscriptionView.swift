import SwiftUI
import SafariServices

// Talks to POST/GET /api/relay/subscription/checkout + /subscription +
// /subscription/cancel (routes/relay.js) — the multistream plan paywall
// gating the relay/destinations features above it, same contract
// Android's Step 4 SubscriptionScreen targets.
struct SubscriptionView: View {
    @StateObject var viewModel: SubscriptionViewModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("Multistream plan")
                    .font(.title2).bold()
                    .foregroundColor(.bayaTextPrimary)

                if let error = viewModel.errorMessage {
                    Text(error).font(.caption).foregroundColor(.bayaError)
                }

                statusContent
            }
            .padding(16)
        }
        .background(Color.bayaBackground.ignoresSafeArea())
        .sheet(isPresented: Binding(
            get: { viewModel.checkoutURL != nil },
            set: { if !$0 { viewModel.onCheckoutLaunched() } }
        )) {
            if let url = viewModel.checkoutURL {
                SafariView(url: url)
            }
        }
    }

    @ViewBuilder
    private var statusContent: some View {
        switch viewModel.status {
        case .loading:
            ProgressView().tint(.white)

        case .none:
            Text("Subscribe to stream to more than one platform at a time. The relay takes a single feed from your phone and fans it out to every destination you add.")
                .font(.body)
                .foregroundColor(.bayaTextSecondary)
            Button(viewModel.busy ? "Starting checkout…" : "Subscribe") { viewModel.startCheckout() }
                .buttonStyle(BayaCashButtonStyle())
                .disabled(viewModel.busy)

        case let .active(periodEnd, cancelAtPeriodEnd):
            Text("Active").font(.headline).foregroundColor(.bayaAccent)
            if let periodEnd {
                Text(cancelAtPeriodEnd
                     ? "Cancels at the end of the current period (\(periodEnd))."
                     : "Renews \(periodEnd).")
                    .font(.caption)
                    .foregroundColor(.bayaTextSecondary)
            }
            if !cancelAtPeriodEnd {
                Button(viewModel.busy ? "Cancelling…" : "Cancel at period end") { viewModel.cancel() }
                    .buttonStyle(BayaCashOutlinedButtonStyle())
                    .disabled(viewModel.busy)
            }

        case let .pastDue(periodEnd):
            Text("Payment past due").font(.headline).foregroundColor(.orange)
            Text("Your last payment didn't go through\(periodEnd.map { " (period ended \($0))" } ?? ""). Update your payment method to keep multistreaming.")
                .font(.caption)
                .foregroundColor(.bayaTextSecondary)
            Button(viewModel.busy ? "Starting checkout…" : "Update payment method") { viewModel.startCheckout() }
                .buttonStyle(BayaCashButtonStyle())
                .disabled(viewModel.busy)

        case .cancelled:
            Text("Cancelled").font(.headline).foregroundColor(.bayaTextSecondary)
            Button(viewModel.busy ? "Starting checkout…" : "Resubscribe") { viewModel.startCheckout() }
                .buttonStyle(BayaCashButtonStyle())
                .disabled(viewModel.busy)
        }
    }
}

/// Thin `UIViewControllerRepresentable` wrapper — `SFSafariViewController`
/// is this app's Custom-Tab equivalent for the Stripe-hosted checkout
/// page, same "don't build a WebView-based checkout ourselves" call
/// Android's Step 4 makes with Custom Tabs.
private struct SafariView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        SFSafariViewController(url: url)
    }

    func updateUIViewController(_ uiViewController: SFSafariViewController, context: Context) {}
}
