# BayaCash Mobile (Android) — Steps 3 & 4 of the Multistream Build Blueprint

Native Android app. Step 3: camera/mic capture, hardware encode,
single-destination RTMP push. Step 4 (this update): the phone now
defaults to pushing to the creator's own **BayaCash Relay** ingest URL
(Step 2) instead of one manually-typed destination, an in-app
destinations manager and multistream-subscription flow against Step 1's
CRUD/Stripe endpoints, and on-stream overlays (tip alerts, goal bar)
composited into the outgoing video via GPU.

## What's here

- `app/src/main/java/com/bayacash/mobile/data/` — login against the Step 1
  backend's JWT auth, encrypted token storage, and (Step 4)
  `RelayApi`/`RelayRepository` for destinations CRUD, the relay ingest
  URL, and the multistream subscription
- `app/src/main/java/com/bayacash/mobile/streaming/` — the capture/push
  pipeline: `StreamController` (interface), `StreamPackRtmpController`
  (StreamPack-backed implementation, now also attaches the overlay
  compositor), `StreamState`, `StreamTarget` (Step 4: `StreamTarget.relay()`
  alongside manual entry) + `StreamTargetValidator`
- `app/src/main/java/com/bayacash/mobile/overlay/` — **Step 4**: the
  on-stream overlay pipeline. `OverlayEvent`/`OverlayEventParser` (pure,
  parses the backend's existing tip/goal-progress SSE feed),
  `SseOverlayEventClient` (the real transport, hand-rolled over OkHttp —
  see DECISIONS.md for why), `OverlayEventReducer` (pure state machine —
  tip alert lifecycle, goal bar), `OverlayBitmapRenderer` (Canvas → Bitmap),
  `OverlayCompositor`/`GlOverlayCompositor` (**the highest-risk file in
  this build** — GPU compositing onto the outgoing video; read its header
  comment before trusting it)
- `app/src/main/java/com/bayacash/mobile/ui/` — Compose screens: login,
  Go Live (camera preview + relay status/manual-fallback form + Go
  Live/Stop + links out), and (Step 4) `destinations/` (add/enable/
  disable/remove relay destinations) and `subscription/` ($17/mo
  multistream plan — Stripe Checkout via a Custom Tab)
- `app/src/test/` — JVM unit tests, MockK/fakes throughout:
  `StreamTargetValidatorTest`, `GoLiveViewModelTest`, `LoginViewModelTest`,
  `AuthRepositoryTest`, and (Step 4) `RelayRepositoryTest`,
  `OverlayEventParserTest`, `OverlayEventReducerTest`,
  `DestinationsViewModelTest`, `SubscriptionViewModelTest`
- `DECISIONS.md` — minSdk choice, StreamPack isolation strategy, the
  Step 4 additions (new backend endpoint, no new SSE dependency, GPU
  compositing risk, Custom Tab checkout), and **the one thing to read
  before trusting this repo**: what could and couldn't be verified in
  the environment this was built in
- `DEVICE_TESTING.md` — the low/mid-range Android testing plan the
  blueprint calls for, not yet executed (no physical devices available
  here) — Step 4 adds GPU-compositing performance to that plan

## Before this runs anywhere

**Read `DECISIONS.md`'s last two sections first.** Short version: this
was written in a sandbox with no Android SDK/Gradle/emulator — every
file is syntactically real Kotlin targeting real, documented library
APIs, but nothing here has been through `./gradlew build`.
`StreamPackRtmpController.kt` may need a small fix once compiled against
the real StreamPack SDK. `GlOverlayCompositor.kt` is a bigger
uncertainty — it targets StreamPack's internal video pipeline, not just
its published API, and its own header comment says so explicitly.

```bash
# Once opened in Android Studio (or via CLI with the Android SDK installed):
gradle wrapper   # this repo doesn't ship gradlew/gradle-wrapper.jar — generate it once, first
./gradlew build
./gradlew testDebugUnitTest   # the tests in app/src/test/
```

To point a debug build at a local backend instead of production:

```bash
./gradlew assembleDebug -PBACKEND_BASE_URL=http://10.0.2.2:5000
```

## Backend addition that shipped alongside this

Step 1's `routes/relay.js` gained `GET /api/relay/ingest-url` — the
mobile app has no way to derive its own relay ingest key without it (the
derivation secret was relay-only before this). See that route's header
comment and this repo's `DECISIONS.md`. Its test coverage in
`tests/relayRoutes.test.js` was written but not run — no Postgres
available in this environment (see that repo's own note).

## What's deliberately NOT here (Step 5+ territory)

- iOS — nothing shared with this Kotlin/Compose codebase; Step 5 starts
  from scratch on that platform
- Desktop — Steps 6/7
- Real device performance validation of GPU compositing on low/mid-range
  hardware — `DEVICE_TESTING.md` calls for it, not executed here
- Deep-link return handling for the Stripe Checkout Custom Tab (creator
  currently returns manually) — small, isolated follow-up
