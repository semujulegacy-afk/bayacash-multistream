# Step 5 decisions

Same starting constraint as Steps 3/4's own DECISIONS.md: no Xcode/macOS
toolchain is available in the environment this was built in (a plain
Linux sandbox — see `bayacash-step2-relay-server`, which is a Node
service and could be `npm test`-verified directly). Every file here was
written to match documented API surfaces read via web search at the time
of writing, and against the Step 1 backend's actual `routes/auth.js` /
`routes/relay.js` / `routes/overlay.js` contracts (read directly from
those repos — that part is verified, not guessed). None of it has been
compiled. Where a specific file carries extra risk, its own header
comment says so explicitly — same discipline `StreamPackRtmpController.kt`
and `GlOverlayCompositor.kt` follow on Android.

## Minimum iOS version — 16.0

Mirrors the reasoning behind Android's minSdk 24 choice: BayaCash's
target markets (UG/KE/NG, LatAm, SEA) skew toward older/budget hardware,
but this app's core feature is real-time camera capture + hardware
encode + RTMP push — not a domain where "support the oldest possible
OS" is free. iOS 16 (released Sept 2022) is the version this app's two
concurrency-heavy dependencies lean on cleanly: HaishinKit's 2.0 line
targets Swift's structured concurrency (`async`/`await`, `AsyncStream`)
throughout, and this app's own SSE client and overlay event pipeline use
the same. Going lower (iOS 15) would mean either dropping back to
HaishinKit's older completion-handler API or writing a compatibility
shim for `AsyncStream` — not worth it for a platform where, unlike
Android's fragmented budget-device landscape, an old *iPhone* still
receives current-iOS updates for many years (an iPhone SE 2020 already
supports iOS 17+). Revisit only with real crash/install data suggesting
this cuts off a meaningful slice of the market — not decided from data
here, flagged as an assumption, same as Android's own callout.

## HaishinKit over other iOS RTMP libraries

The blueprint's Step 5 line item is "from scratch, shares nothing with
the Kotlin/Compose code" — so this isn't a port, it's a fresh choice.
HaishinKit is the closest iOS equivalent to what StreamPack is on
Android: an actively maintained, MIT-licensed RTMP/SRT streaming library
with hardware-encoded capture (VideoToolbox/AudioToolbox) and — the
deciding factor over alternatives — a **documented, first-class overlay
API** (`RTMPStream.videoMixerSettings.mode = .offscreen` +
`ImageScreenObject`/`TextScreenObject` attached to `stream.screen`).
StreamPack has no equivalent built-in on Android, which is why
`GlOverlayCompositor.kt` had to target undocumented internals — the iOS
build gets to target a real public API for the same feature instead. See
`ScreenObjectOverlayCompositor.swift`'s header comment for the specific
risk that remains even with a documented API to read.

Pinned to `2.0.0-beta.7` (via Swift Package Manager, declared in
`project.yml`) rather than a floating version, for the same
reproducible-builds reason Android pins StreamPack to `3.2.0` — and
HaishinKit's 2.0 beta line has already changed its own connect/publish
surface once mid-series (synchronous closures in 1.x → `async`/`await`
in 2.0), so a floating dependency here would be actively dangerous, not
just imprecise.

## StreamController / OverlayCompositor isolation — same reasoning as Android, ported directly

`Streaming/StreamController.swift` and `Overlay/OverlayCompositor.swift`
are plain Swift protocols; `HaishinKitRtmpController.swift` and
`ScreenObjectOverlayCompositor.swift` are the only files that import
`HaishinKit` directly. An SDK upgrade — or swapping HaishinKit for a
different library entirely — should only ever touch those two files.
This is a direct port of Android's `StreamController.kt` /
`OverlayCompositor.kt` isolation boundary, not a new decision, but it's
worth restating here because it's *why* the risk this build carries is
contained to two specific files rather than smeared across the app.

## No XcodeGen-generated `.xcodeproj` committed

Same call Android's DECISIONS.md makes about not committing
`gradlew`/`gradle-wrapper.jar`: a `.pbxproj` is an auto-generated,
merge-conflict-prone file, and hand-writing one without Xcode available
to validate it against would be actively worse than not having it —
Xcode project files have enough undocumented internal structure that a
hand-authored one is a likely source of "won't open in Xcode" bugs this
environment has no way to catch. `project.yml` (an XcodeGen spec) plays
the role Android's `build.gradle.kts` plays: a plain-text, diffable,
human-readable source of truth that generates the real project file on
a machine that actually has Xcode. See `project.yml`'s header comment
for the exact `xcodegen generate` command.

## No Combine-based dependency injection framework

Same reasoning as Android's "no Hilt" call: one root view, five screens
(login, go-live, destinations, subscription — plus the login/go-live
split at the root), two shared singletons (`TokenStore`,
`AuthRepository`) held by `AppEnvironment` (an `ObservableObject`, the
direct equivalent of Android's `BayaCashApp` `Application` subclass) and
handed to view models via plain constructor injection. Revisit only if
the dependency graph grows enough that this file's hand-wiring becomes
its own source of bugs — not the case yet at this app's current size.

## SwiftUI over UIKit

No legacy UIKit code to carry forward for a green-field app, and SwiftUI
is the direct conceptual match for Compose (which the Android app
already uses) — declarative, state-driven, `@Published`/`@StateObject`
mapping cleanly onto `StateFlow`/`ViewModel`. The one deliberate UIKit
escape hatch is `SFSafariViewController` for the subscription checkout
flow (see below) and the eventual HaishinKit preview layer, both wrapped
via `UIViewControllerRepresentable` rather than reached for anywhere
else.

## Multistream subscription checkout uses SFSafariViewController, not the Stripe SDK

Direct port of Android's Custom Tab decision for the same reason:
Step 1's backend already generates a Stripe-hosted Checkout URL
(`POST /api/relay/subscription/checkout`), so there's no need for
Stripe's native iOS SDK or an embedded WebView.
`SFSafariViewController` is iOS's Custom-Tab equivalent — same
trade-off Android accepted applies here too: no deep-link return
handling is wired up yet (`successUrl`/`cancelUrl` point at plain HTTPS
URLs, not a registered custom URL scheme), so a creator returns from
Checkout by dismissing the sheet and pulling to refresh. A real
`bayacash://` deep link is a small, isolated follow-up, not blocking the
flow working today — see `SubscriptionViewModel.swift`'s comment on
`successURL`/`cancelURL`.

## Keychain over UserDefaults for the JWT

Direct equivalent of Android's `EncryptedSharedPreferences` choice for
`TokenStore.kt` — the iOS Keychain (`kSecClassGenericPassword` items
with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) is the platform
API built for exactly this: OS-encrypted-at-rest, this-device-only,
never synced to iCloud Keychain. `UserDefaults` (even wrapped) doesn't
give equivalent guarantees and was never seriously considered for a
credential store.

## What still needs a real device pass before this ships

Same spirit as Android's own closing section, specific to this build:

1. **`HaishinKitRtmpController.swift`** — targets HaishinKit 2.0's
   documented async connect/publish surface, confirmed via the
   project's own README/discussions rather than a real checkout. Most
   likely single point of needed correction, per its own header note.
2. **`ScreenObjectOverlayCompositor.swift`** — targets a real, documented
   HaishinKit feature (unlike Android's undocumented-internals
   equivalent) but the specific per-frame-update pattern
   (`ImageScreenObject.cgImage = ...` reassigned repeatedly) wasn't
   verified against a real build. Lower risk than Android's GL file, not
   zero risk.
3. **Camera preview surface** — both `GoLiveView.swift` and Android's
   `GoLiveScreen.kt` currently render a placeholder box where the real
   camera preview layer goes. Wiring HaishinKit's actual preview view
   (`MTHKView`/`HKView`, per its Quick Start) is a small, isolated
   follow-up once this is open in Xcode against the real library — the
   rest of the screen's layout and state wiring is complete and
   reviewable independent of that one substitution.
4. **`OverlayImageRenderer`'s capture resolution** — hardcoded to
   1080×1920 (`GoLiveViewModel`'s default `OverlayImageRenderer` init
   and `ScreenObjectOverlayCompositor.captureWidth/captureHeight`)
   rather than read back from the actual capture session format. Same
   open item Android's `DECISIONS.md` flags for its own hardcoded
   resolution.
