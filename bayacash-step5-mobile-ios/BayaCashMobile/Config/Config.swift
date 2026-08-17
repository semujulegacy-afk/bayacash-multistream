import Foundation

/// Mirrors Android's `BuildConfig.BACKEND_BASE_URL` (Step 3's
/// `NetworkModule.kt`). Xcode has no first-class equivalent of a Gradle
/// `-P` build property read straight into source, so this reads an
/// `Info.plist` key (`BACKEND_BASE_URL`, injected from `project.yml`'s
/// per-target `BACKEND_BASE_URL` build setting via `$(BACKEND_BASE_URL)`
/// string substitution — standard Xcode `Info.plist` variable expansion)
/// with a hardcoded production fallback so a misconfigured build can
/// never silently point at nothing.
enum Config {
    static var backendBaseURL: URL {
        if let raw = Bundle.main.object(forInfoDictionaryKey: "BACKEND_BASE_URL") as? String,
           let url = URL(string: raw), !raw.isEmpty {
            return url
        }
        // Same fallback value as project.yml's release BACKEND_BASE_URL —
        // duplicated deliberately so a build that somehow lost the
        // Info.plist entry still points at production, not nothing.
        return URL(string: "https://api.bayacash.app")!
    }
}
