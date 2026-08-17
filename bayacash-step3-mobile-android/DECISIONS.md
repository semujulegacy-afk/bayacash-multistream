# Step 3 decisions

## Minimum SDK — 24 (Android 7.0)

The blueprint calls out that BayaCash's market (UG/KE/NG) skews toward
budget devices. Two things pull in opposite directions:

- Lower minSdk = more devices reachable. Android 5/6 devices are still in
  circulation in these markets.
- StreamPack's capture pipeline is Camera2 + MediaCodec-based. Camera2 on
  API 21–23 devices is frequently `LEGACY` hardware level on budget
  hardware — meaning worse feature support (manual controls, multi-stream
  capture) and a higher chance of device-specific bugs, exactly where this
  app can least afford instability (a creator's live broadcast, not a
  photo gallery app).

minSdk 24 (Android 7.0, released 2016) is the compromise: still reaches
nearly all real-world budget devices from the last several years, while
staying clear of the roughest early-Camera2 territory. Revisit downward
only if DEVICE_TESTING.md turns up install-base data suggesting a
meaningful chunk of the target market is genuinely below API 24 — not
decided from data here, flagged as an assumption.

## StreamPack version — 3.2.0, and the isolation decision that follows from it

Pinned to a specific version rather than `+`/latest, for the obvious
reason (reproducible builds) — but StreamPack in particular has a history
of package-level renames between majors (the 3.0.0-RC release moved and
split packages; see the project's migration guide). That's exactly the
kind of third-party API drift that should never leak into ViewModel code
or tests. `streaming/StreamController.kt` is a plain interface the rest
of the app depends on; `streaming/StreamPackRtmpController.kt` is the
only file that imports anything from `io.github.thibaultbee.streampack.*`
directly. An SDK upgrade — or swapping StreamPack for a different library
entirely — should only ever touch that one file.

## No Hilt / dependency-injection framework

One Activity, three screens (login, go-live, and — implicitly —
whichever the nav graph starts on). `BayaCashApp` (the `Application`
subclass) holds the two shared singletons (`TokenStore`,
`AuthRepository`) and hands them to ViewModels via
`viewModel { ... }` factory lambdas. Revisit once Step 4 adds a real
dependency graph (relay destination sync repository, overlay data feed,
subscription state) — at that point Hilt's boilerplate reduction starts
paying for itself; right now it'd just be ceremony.

## Compose over XML views

StreamPack ships both a `streampack-ui` (XML `PreviewView`) module and a
`streampack-compose` module. Compose was picked for consistency with the
rest of the app (login form, navigation) — no reason to mix view systems
for a green-field app with no legacy XML to carry forward.

## What this repo could NOT be verified against

There's no Android SDK / Gradle toolchain available in the environment
this was built in — only a plain Node/Linux sandbox (see the other
BayaCash repos in this build, which are Node services and could be
`npm test`-verified directly). Every file here was written to match:

- StreamPack's published README/Quick-Start API surface (confirmed via
  the project's own docs at the time of writing)
- The Step 1 backend's actual `routes/auth.js` contract (read directly
  from that repo — this part is verified, not guessed)
- Standard AndroidX/Compose/Retrofit APIs, which are stable enough
  across recent versions to be low-risk

but **has not been compiled**. Before this ships: open in Android
Studio, run `./gradlew build` and `./gradlew testDebugUnitTest`, and
treat `StreamPackRtmpController.kt` as the file most likely to need a
small adjustment against whatever StreamPack version actually resolves —
its class-level comment flags this explicitly.

---

# Step 4 — mobile: relay + on-stream overlays

Everything below was added on top of Step 3's app, in the same
environment with the same constraint (no Android SDK/Gradle toolchain
available — see above). The same caveat applies to all of it: written
against documented APIs, unit-tested with mocks/fakes where the target
was a pure Kotlin class or a well-defined interface, **not compiled**.

## The app's default push target changes from "manual entry" to "the relay"

Step 3 shipped single-destination streaming: the creator typed one
platform's RTMP URL + stream key by hand every session. Step 4's whole
point is multistreaming, so the phone's default target becomes the
creator's own BayaCash Relay ingest URL — the relay (Step 2) is what
fans a single incoming stream out to every destination configured under
the new Destinations screen. Manual entry didn't go away; it's now the
`IngestState.Unavailable` fallback path (relay ingest URL fetch failed —
no network, backend down, etc.) rather than the only path. See
`GoLiveViewModel.kt`'s `IngestState` sealed class and `StreamTarget.relay()`.

## A new backend endpoint had to be added on top of "closed" Step 1

The mobile app needs its own relay ingest URL to stream to, but nothing
in Step 1's original scope exposed one — CRUD only covered *other*
platforms' destinations, plus a server-to-server status check. The
ingest key itself is `HMAC-SHA256(username)` keyed by a secret
(`INGEST_KEY_SECRET`) that was relay-only when Steps 1/2 were built.

Rather than have the relay server (which never authenticates a
creator's JWT — it only ever talks to other services) grow a
creator-facing endpoint of its own, `INGEST_KEY_SECRET` is now also read
by the backend, which computes the identical derivation behind a new
authenticated `GET /api/relay/ingest-url` route. Two processes
computing the same HMAC independently, no new shared state beyond the
one secret value both already need to agree on. See `routes/relay.js`'s
header comment on that route and `.env.example`'s note on the shared
secret.

This route's tests were written in the same style as the rest of
`tests/relayRoutes.test.js` (real assertions, no mocked DB) but — unlike
Steps 1/2's "906/906 tests passing against a real Postgres" and "21/21
tests passing" claims — **could not actually be run** in this pass:
Postgres isn't installed in this environment, and `apt-get install
postgresql` failed on a mirror 404 rather than succeeding. Run
`npm test` for real before trusting this specific addition; everything
else in that file was already verified in Step 1's own build and this
change doesn't touch it.

## No new SSE client dependency

`SseOverlayEventClient` parses the backend's existing tip/goal-progress
feed (`GET /tip/:username/events`, unchanged from Step 1 — this app is
just a second consumer of infrastructure the OBS browser-source overlay
already uses) with a hand-rolled line reader over OkHttp's streaming
response body, not a real SSE client library. The protocol this feed
actually uses is narrow enough that a library buys nothing: no `id:`
fields, no `retry:`, no multi-line `data:`, no Last-Event-ID resumption
on the backend side — just `data: <json>\n\n` and `: ping\n\n`
heartbeats every 20s. If the backend feed grows any of that later,
revisit this decision rather than growing the hand-rolled parser to
match it.

## GPU compositing is the file most likely to need a real rewrite, not a tweak

`StreamPackRtmpController.kt` (Step 3) targets StreamPack's documented,
stable streaming API — its own risk note calls out "one method name"
as the plausible failure mode. `GlOverlayCompositor.kt` is a different
order of uncertainty: it targets StreamPack's *internal* video pipeline
(how to inject a second GL layer between camera capture and encode),
which isn't something this environment could read the actual library
source for. The file is written against the standard pattern most
Android camera-effects libraries use when they don't ship built-in
overlay support (an `IVideoSource`-style Surface a second EGL context
draws into) — but if StreamPack 3.2.0 doesn't expose that hook the way
this assumes, this needs a real rewrite, not a small fix. Its own header
comment says so explicitly and treats this as the single highest-risk
file in the whole Step 4 addition, matching the blueprint's own callout
for this milestone.

Overlay pixel rendering itself (`OverlayBitmapRenderer.kt`) was
deliberately kept on plain `android.graphics.Canvas` drawing rather than
capturing the on-screen Compose overlay via `PixelCopy` or
`GraphicsLayer.toImageBitmap()` — one less uncertain API surface stacked
on top of the compositing attachment point that's already this build's
biggest open question, and the on-stream and on-screen overlays don't
need to be pixel-identical anyway.

## Multistream subscription checkout uses a Custom Tab, not the Stripe SDK

`SubscriptionScreen.kt` opens `checkoutUrl` (from
`POST /api/relay/subscription/checkout`) in an `androidx.browser`
Custom Tab rather than embedding a WebView or pulling in Stripe's native
Android SDK. This is the standard approach for apps that already have a
Stripe-hosted Checkout page working (Step 1's backend generates one) and
don't need Stripe Elements embedded in-app. The trade-off: no deep-link
return handling is wired up yet (`successUrl`/`cancelUrl` point at plain
HTTPS URLs, not a registered `bayacash://` scheme), so a creator returns
from Checkout by closing the tab and pulling to refresh rather than
being bounced straight back into the app. A real deep link is a small,
isolated follow-up, not blocking the flow working today.

## CI-verified fix: Kotlin version bump (2.0.21, was 1.9.24)

The first real GitHub Actions run of `.github/workflows/android.yml`
caught a genuine bug, not a CI artifact: `build.gradle.kts` pinned
`org.jetbrains.kotlin.plugin.compose` — the K2 Compose-compiler Gradle
plugin — against Kotlin `1.9.24`. That plugin ID doesn't exist before
Kotlin 2.0.0 (Compose's compiler was bundled differently, via
`composeOptions.kotlinCompilerExtensionVersion`, on 1.9.x), so plugin
resolution failed outright before a single line of Kotlin ever compiled.

Fixed by bumping both `org.jetbrains.kotlin.android` and
`org.jetbrains.kotlin.plugin.compose` to `2.0.21` — the last 2.0.x patch
release, chosen over jumping straight to the newest Kotlin available to
minimize the blast radius of this one fix. Confirmed compatible with the
rest of this file's existing pins: AGP `8.5.2`, `compileSdk 34`, and
`androidx.compose:compose-bom:2024.06.00` in `app/build.gradle.kts` —
none of those needed to move. No other file referenced the old Kotlin
version.

This is exactly the class of bug the CI workflow exists to catch — see
this repo's own README for the "written but not compiled" caveat that
applied until this run.

