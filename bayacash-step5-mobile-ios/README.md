# BayaCash Mobile (iOS) — Step 5 of the Multistream Build Blueprint

Native iOS app, built from scratch — shares nothing with the
Kotlin/Compose Android codebase (Steps 3–4), per the blueprint's own
scope for this step. Same feature set as the Android app at the point
this was written: camera/mic capture, hardware-encoded RTMP push
defaulting to the creator's own BayaCash Relay ingest URL (Step 2), an
in-app destinations manager and multistream-subscription flow against
Step 1's CRUD/Stripe endpoints, and on-stream overlays (tip alerts, goal
bar) composited into the outgoing video.

## What's here

- `BayaCashMobile/Data/` — login against the Step 1 backend's JWT auth,
  Keychain-backed token storage, and `RelayRepository`/`APIClient` for
  destinations CRUD, the relay ingest URL, and the multistream
  subscription
- `BayaCashMobile/Streaming/` — the capture/push pipeline:
  `StreamController` (protocol), `HaishinKitRtmpController`
  (HaishinKit-backed implementation, also attaches the overlay
  compositor), `StreamState`, `StreamTarget` (`.relay()` alongside
  manual entry) + `StreamTargetValidator`
- `BayaCashMobile/Overlay/` — the on-stream overlay pipeline:
  `OverlayEvent`/`OverlayEventParser` (pure, parses the backend's
  existing tip/goal-progress SSE feed), `SSEOverlayEventClient` (the
  real transport, hand-rolled over `URLSession.bytes(for:)` — see
  `DECISIONS.md` for why), `OverlayEventReducer` (pure state machine —
  tip alert lifecycle, goal bar), `OverlayImageRenderer` (Core Graphics
  → `CGImage`), `OverlayCompositor`/`ScreenObjectOverlayCompositor`
  (**the file to read before trusting this build** — GPU compositing
  onto the outgoing video via HaishinKit's screen mixer; lower risk than
  Android's equivalent since it targets a documented API, but still not
  verified against a real build — its header comment explains exactly
  what's uncertain)
- `BayaCashMobile/UI/` — SwiftUI screens: login, Go Live (camera preview
  placeholder + relay status/manual-fallback form + Go Live/Stop + links
  out), `destinations/` (add/enable/disable/remove relay destinations),
  and `subscription/` (multistream plan — Stripe Checkout via
  `SFSafariViewController`)
- `BayaCashMobileTests/` — XCTest unit tests, fakes throughout:
  `StreamTargetValidatorTests`, `StreamTargetTests`,
  `GoLiveViewModelTests`, `LoginViewModelTests`, `AuthRepositoryTests`,
  `RelayRepositoryTests`, `OverlayEventParserTests`,
  `OverlayEventReducerTests`, `DestinationsViewModelTests`,
  `SubscriptionViewModelTests`
- `project.yml` — XcodeGen spec (this repo doesn't commit a
  `.xcodeproj` — see `DECISIONS.md`)
- `DECISIONS.md` — min iOS version, HaishinKit choice + isolation
  strategy, and **the one thing to read before trusting this repo**:
  what could and couldn't be verified in the environment this was built
  in
- `DEVICE_TESTING.md` — the iOS device testing plan (older-still-supported
  through current-generation hardware), not yet executed — no physical
  devices or Xcode available here

## Before this runs anywhere

**Read `DECISIONS.md`'s last section first.** Short version: this was
written in a sandbox with no Xcode/macOS toolchain — every file is
syntactically real Swift targeting real, documented library APIs, but
nothing here has been through an actual build.
`HaishinKitRtmpController.swift` may need a small fix once compiled
against the real HaishinKit package. `ScreenObjectOverlayCompositor.swift`
carries the most remaining uncertainty of any single file, though less
than Android's GL equivalent — its own header comment says exactly what
to verify first.

```bash
# On a Mac with Xcode installed:
brew install xcodegen
xcodegen generate
open BayaCashMobile.xcodeproj
# Then Cmd+U to run BayaCashMobileTests, or Cmd+R to run the app.
```

To point a debug build at a local backend instead of production:

```bash
xcodebuild -scheme BayaCashMobile BACKEND_BASE_URL='http://localhost:5000'
```

(or edit the `BACKEND_BASE_URL` build setting for the `Debug`
configuration directly in Xcode after `xcodegen generate`.)

## No backend changes needed for this step

Unlike Step 4 (which needed a new `GET /api/relay/ingest-url` route on
top of Step 1), this app is a second client of infrastructure that
already fully existed after Steps 1–4: the same JWT auth, relay CRUD,
ingest-url, subscription, and SSE overlay endpoints the Android app
already uses. Nothing in `bayacash-step1-relay-groundwork` or
`bayacash-step2-relay-server` needed to change.

## What's deliberately NOT here (Step 6+ territory)

- Desktop (macOS/Windows/Linux) — Steps 6/7
- Real device performance validation on physical iPhones —
  `DEVICE_TESTING.md` calls for it, not executed here
- The real HaishinKit camera preview layer (`MTHKView`/`HKView`) — the
  Go Live screen currently shows a placeholder box in its place; small,
  isolated follow-up once opened in Xcode
- Deep-link return handling for the Stripe Checkout Safari sheet
  (creator currently returns manually) — small, isolated follow-up, same
  open item Android carries
- Cross-platform polish/parity pass between this app and the Android app
  — Step 8
