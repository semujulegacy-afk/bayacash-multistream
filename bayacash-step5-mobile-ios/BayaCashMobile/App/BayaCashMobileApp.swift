import SwiftUI

/// Entry point, plays the combined role of Android's `MainActivity.kt`
/// (hosts the nav host) + `BayaCashApp.kt` (owns shared singletons).
@main
struct BayaCashMobileApp: App {
    @StateObject private var environment = AppEnvironment()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(environment)
                .preferredColorScheme(.dark) // BayaCash's palette (Theme/BayaCashTheme.swift) is dark-first, same as the Android app's Compose theme
        }
    }
}
