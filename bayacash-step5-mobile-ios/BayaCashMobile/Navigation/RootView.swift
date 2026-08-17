import SwiftUI

/// Mirrors `navigation/BayaCashNavHost.kt` — `NavigationStack` is
/// SwiftUI's direct equivalent of Compose's `NavHost`. Starts on Go Live
/// if a session already exists (mirrors the Android host reading
/// `app.authRepository.isLoggedIn()` to pick a start destination),
/// otherwise Login.
struct RootView: View {
    @EnvironmentObject private var environment: AppEnvironment
    @State private var loggedInUsername: String?
    @State private var path = NavigationPath()

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if let username = loggedInUsername {
                    GoLiveView(
                        viewModel: GoLiveViewModel(
                            streamController: HaishinKitRtmpController(),
                            relayRepository: environment.makeRelayRepository(),
                            overlayEventClient: environment.makeOverlayEventClient(),
                            // A fresh compositor per Go Live screen
                            // instance — torn down in
                            // GoLiveViewModel.onDisappear() (see that
                            // view model's `release()` call) rather than
                            // held app-wide, since it holds
                            // stream-attachment state that should only
                            // exist while this screen is actually in use.
                            overlayCompositor: ScreenObjectOverlayCompositor(),
                            username: username
                        ),
                        onManageDestinations: { path.append(Route.destinations) },
                        onManageSubscription: { path.append(Route.subscription) },
                        onLogOut: {
                            environment.authRepository.logout()
                            loggedInUsername = nil
                            path = NavigationPath()
                        }
                    )
                } else {
                    LoginView(
                        viewModel: LoginViewModel(authRepository: environment.authRepository),
                        onLoggedIn: { username in loggedInUsername = username }
                    )
                }
            }
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .destinations:
                    DestinationsView(viewModel: DestinationsViewModel(relayRepository: environment.makeRelayRepository()))
                case .subscription:
                    SubscriptionView(viewModel: SubscriptionViewModel(relayRepository: environment.makeRelayRepository()))
                }
            }
        }
        .onAppear {
            if environment.authRepository.isLoggedIn() {
                loggedInUsername = environment.authRepository.currentUsername()
            }
        }
    }
}

private enum Route: Hashable {
    case destinations
    case subscription
}
