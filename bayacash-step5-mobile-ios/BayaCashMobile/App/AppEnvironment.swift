import Foundation

/// Mirrors `BayaCashApp.kt` on Android (the `Application` subclass): one
/// place holding the app's shared singletons, handed to view models via
/// constructor injection rather than a DI framework.
///
/// No DI framework here either, same call Android's DECISIONS.md makes
/// and for the same reason — a handful of screens, two shared
/// singletons (`TokenStore`, `AuthRepository`), a couple of
/// per-screen-lifetime objects (`RelayRepository`, `StreamController`,
/// overlay pieces) constructed where they're used. Revisit if the
/// dependency graph grows enough that this file's hand-wiring becomes
/// its own source of bugs.
@MainActor
final class AppEnvironment: ObservableObject {
    let tokenStore: TokenStore
    let authRepository: AuthRepository

    init() {
        let tokenStore = TokenStore()
        self.tokenStore = tokenStore
        self.authRepository = AuthRepository(
            client: APIClient(tokenStore: nil), // login needs no token, mirrors createAuthApi()
            tokenStore: tokenStore
        )
    }

    // Constructed fresh per screen that needs it — mirrors Android's
    // `NetworkModule.createRelayApi(tokenStore)` being called at the
    // point of use rather than held as another app-wide singleton, since
    // every consumer already needs `RelayRepository`, never the raw
    // `APIClient` underneath it.
    func makeRelayRepository() -> RelayRepository {
        RelayRepository(client: APIClient(tokenStore: tokenStore))
    }

    func makeOverlayEventClient() -> OverlayEventClient {
        SSEOverlayEventClient()
    }
}
