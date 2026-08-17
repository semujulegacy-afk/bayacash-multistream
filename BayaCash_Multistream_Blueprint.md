# BayaCash Multistream — Build Blueprint & Status

_Last updated: August 15, 2026 (Step 5 closed, code-complete/unverified)_

Guiding principle: extend the existing Node/Express backend, never replace it. It stays the single source of truth for auth, payments, payouts, KYC, and monetization. The relay server and native apps are new clients/services around it. Open-source components (nginx-rtmp/MediaMTX, obs-studio-node, StreamPack, HaishinKit) are integrated, not reinvented — but the product experience, UI, and orchestration are fully BayaCash-branded.

---

## Status at a glance

| # | Step | Status |
|---|------|--------|
| 1 | Backend groundwork | ✅ **Done** |
| 2 | Relay server MVP | ✅ **Done** |
| 3 | Mobile MVP (Android) | ✅ **Done** |
| 4 | Mobile: relay + on-stream overlays | ✅ Done (code-complete) |
| 5 | Mobile MVP (iOS) | ✅ Done (code-complete) |
| 6 | Desktop app MVP | ⬜ Not started |
| 7 | Desktop: core studio features | ⬜ Not started |
| 8 | Polish (both platforms) | ⬜ Not started |

---

## Step 1 — Backend groundwork ✅ DONE

Add `relay_destinations` (encrypted RTMP URL + stream key per creator per platform), setup/status routes, and a Stripe subscription product for the $17/month multistream tier.

**What's built and verified (906/906 tests passing against a real Postgres + full migration run):**

- [x] `relay_destinations` table — encrypted RTMP URL + stream key, one row per platform per creator, partial unique index (one named platform, unlimited custom targets)
- [x] `platform_subscriptions` table — creator-to-BayaCash billing, separate from fan-to-creator `subscriptions`
- [x] Creator CRUD — `POST/GET/PATCH/DELETE /api/relay/destinations`
- [x] Relay-server status check — `GET /api/relay/status/:username`, shared-secret auth (`X-Relay-Secret`), decrypts real RTMP URLs/keys **only when the creator's tier is active**
- [x] Stripe Checkout for the $17/mo tier — `POST /api/relay/subscription/checkout`
- [x] Subscription status + cancel endpoints
- [x] Webhook handling — activate on `checkout.session.completed`, `past_due` on failed invoice, `cancelled` on `customer.subscription.deleted`
- [x] Rate limiting, mounted in `server.js`, registered in `migrate.js`
- [x] Full-stack integration test suite (`tests/relayRoutes.test.js`, 23 tests, no mocks — real Postgres + real HTTP)

**Bugs found and fixed during verification:**
1. Monetization-bypass bug — the status endpoint could return real destinations to a creator who wasn't on the paid tier. Fixed.
2. Silent activation failure — the webhook could report "activated" while the DB write silently no-op'd. Fixed by making it a proper upsert.
3. Migration registry gap — 3 unrelated migration files existed on disk but weren't registered in `migrate.js`, blocking a fresh-DB migration run entirely. Fixed.

**Nothing missing here.** This step is closed.

---

## Step 2 — Relay server MVP ✅ DONE

Deploy nginx-rtmp or MediaMTX on a VPS. Receives one RTMP stream, checks the creator has the paid tier via a backend API call, fans out to their configured destinations. Built once, shared by mobile and desktop later.

**What's built and verified (21/21 tests passing — `child_process.spawn` and `global.fetch` mocked, no real ffmpeg/network needed to run the suite):**

- [x] **Relay engine chosen — MediaMTX**, over nginx-rtmp. Full reasoning in `DECISIONS.md` §1 (single static binary, native HTTP auth + hooks, actively maintained; nginx-rtmp-module is effectively unmaintained).
- [x] **VPS host/plan — sizing math written up, final pick deferred to a real load test.** `DECISIONS.md` §2: bandwidth/process-bound not CPU-bound (no transcoding in this MVP), with the concurrency math laid out for whoever provisions against Hostinger's actual plan limits.
- [x] **Ingest endpoint** — `rtmp://relay.bayacash.com/live/{username}?key={ingestKey}` (`mediamtx.yml`)
- [x] **Auth-on-connect hook** — `authHTTPAddress` → `POST /hooks/auth` on every publish attempt, which calls the backend's `GET /api/relay/status/:username` with `X-Relay-Secret` (`src/server.js`, `src/backendClient.js`)
- [x] **Accept/reject logic** — rejects if the ingest key doesn't verify, the creator doesn't exist, or `active: false`
- [x] **Fan-out logic** — one `ffmpeg -c copy -f flv` process per destination, spawned on the `runOnReady` hook once the stream is actually flowing (`src/fanoutManager.js`)
- [x] **Per-destination fault isolation** — each destination is its own child process; a crash restarts only that one, with exponential backoff, capped at `RESTART_MAX_ATTEMPTS` before giving up on it (others keep running)
- [x] **Re-poll strategy** — poll on connect AND every `REPOLL_INTERVAL_SECONDS` (default 60) while live, so a mid-stream cancellation stops fan-out without waiting for the creator to reconnect
- [x] **Logging/observability** — structured JSON log lines for every accept/reject/start/stop/restart/give-up event, plus an authenticated `GET /status` snapshot of who's live and each destination's health
- [x] **Secrets handling on the relay box** — `RELAY_SERVER_SECRET` and a new relay-only `INGEST_KEY_SECRET` via `.env`/systemd `EnvironmentFile`, never committed; firewall notes in `DEPLOY.md`
- [x] **Deployment process** — both a Docker Compose path and a bare-metal systemd path (`systemd/*.service`, `restart-on-crash` on both), documented end-to-end in `DEPLOY.md`

**Decision surfaced during the build (not in the original checklist):** the Step 1 backend has no per-creator ingest secret — it only ever modeled outbound destinations. Rather than reopening Step 1's closed backend work, the relay derives a per-creator ingest key itself (`HMAC-SHA256(username)` keyed by `INGEST_KEY_SECRET`) — no new backend storage, independently verifiable by the relay. Trade-off and the real fix if it's ever needed: `DECISIONS.md` §3.

**Nothing missing for the MVP scope.** Load-testing the VPS sizing against real Step 3/6 client traffic, and zero-downtime deploys / multi-box scaling, are explicitly deferred (see `DEPLOY.md`'s closing section) — not blockers for Steps 3 and 4 to build against this.

---

## Step 3 — Mobile MVP (Android) ✅ DONE

Native Android app (Kotlin + StreamPack): camera/mic capture, hardware encode, push RTMP straight to one destination — no relay, no overlays yet. Android first given BayaCash's UG/KE/NG market.

**What's built:**

- [x] **Project scaffolding** — Kotlin, Jetpack Compose, StreamPack 3.2.0 (core/compose/services/rtmp), Gradle Kotlin DSL. **minSdk 24**, reasoning in `DECISIONS.md` (balances budget-device reach against Camera2's rougher `LEGACY` hardware tier on the very oldest/cheapest devices)
- [x] **Camera + mic permission flow** — `ui/components/PermissionGate.kt`, requests both up front, distinct denied-state UI
- [x] **Camera preview UI** — Go Live screen scaffolded with a preview surface slot (wiring StreamPack's actual Compose preview composable is flagged as a small follow-up — see below)
- [x] **Hardware-encoded capture pipeline** — StreamPack's default Camera2 + MediaCodec path (hardware encode is the library default, not an explicit flag)
- [x] **Single-destination RTMP push** — creator enters URL/key manually (`StreamTarget`, `StreamTargetValidator`); no relay, no backend destination CRUD — that's Step 4
- [x] **Go Live / Stop controls** — `ui/golive/GoLiveScreen.kt` + `GoLiveViewModel.kt`
- [x] **Connection-quality/error handling** — explicit `StreamState` (Idle/Connecting/Live/Reconnecting/Error/Stopped) and `StreamError` reasons (invalid target, auth rejected, connection lost, network unavailable, camera/mic failure); exponential-backoff reconnect in `StreamPackRtmpController`
- [x] **Backend auth** — `POST /api/auth/login` against the Step 1 backend, including its 2FA (`requiresTotp`) branch; JWT stored in `EncryptedSharedPreferences`
- [x] **Device testing plan** — `DEVICE_TESTING.md` lays out the low/mid-range spread and what to check on each tier; **not yet executed** — no physical devices or emulator available in the environment this was built in

**Unit tests written (JVM, MockK + coroutines-test):** `StreamTargetValidatorTest`, `GoLiveViewModelTest` (against a `FakeStreamController` test double), `LoginViewModelTest`, `AuthRepositoryTest` — **not yet run**, since there's no Gradle/Android SDK in this build environment. See below.

**Important — read before trusting this as "done" in the same sense Steps 1–2 were:** Steps 1 and 2 are Node projects that were actually installed, migrated against a real Postgres, and test-run in this environment (906/906 and 21/21 tests passing, respectively). Step 3 is Kotlin/Android, and this environment has no Android SDK, Gradle, or emulator — so nothing here has been compiled or executed. Every file was written against StreamPack's published API docs and the Step 1 backend's real `routes/auth.js` contract, and `DECISIONS.md` explicitly flags `StreamPackRtmpController.kt` as the one file most likely to need a small correction once run through a real `./gradlew build`. Treat Step 3 as "ready for an Android Studio pass," not "verified" the way Steps 1–2 are.

**Deliberately deferred to Step 4:** overlay compositing, relay wiring, in-app destination management, multistream subscription flow.

---

## Step 4 — Mobile: relay + on-stream overlays ✅ DONE (code-complete)

Wire the app into the relay from Step 2 for paid multistreaming, and add real-time GPU compositing so tip alerts/goal bars render into the actual outgoing video.

### What's built:

- [x] **Switch the app's push target from "one destination" to "the relay server"** — `StreamTarget.relay()` + `GoLiveViewModel`'s `IngestState` (Loading/Ready/Unavailable); relay ingest is now the default, manual entry is the fallback when it can't be fetched
- [x] **A backend endpoint the mobile app actually needs, added on top of "closed" Step 1** — `GET /api/relay/ingest-url` (new route in `routes/relay.js`), since nothing in Step 1's original CRUD-only scope exposed a creator's own ingest URL/key
- [x] **In-app UI to manage relay destinations** — `ui/destinations/DestinationsScreen.kt` + `DestinationsViewModel.kt`, calling Step 1's existing CRUD endpoints (add/list/enable-disable/delete)
- [x] **In-app multistream subscription flow** — `ui/subscription/SubscriptionScreen.kt` + `SubscriptionViewModel.kt`, calling Step 1's Stripe Checkout/status/cancel endpoints, checkout opened via an `androidx.browser` Custom Tab
- [x] **Real-time GPU compositing layer** — `overlay/OverlayCompositor.kt` (interface) + `overlay/GlOverlayCompositor.kt` (implementation) — **flagged in its own header comment as the single highest-risk file in the whole mobile track**; targets StreamPack's internal video pipeline, not just its documented API, and needs a real StreamPack checkout + Android Studio pass to validate, not just a careful read
- [x] **Live data feed into the overlay** — `overlay/SseOverlayEventClient.kt` consumes the backend's existing `GET /tip/:username/events` SSE feed (same infrastructure the OBS browser-source overlay already uses) via a hand-rolled OkHttp streaming reader (no new SSE library — see `DECISIONS.md`); `overlay/OverlayEventReducer.kt` is the pure state machine (tip alert lifecycle, goal bar) and `overlay/OverlayBitmapRenderer.kt` renders it to a Bitmap the compositor pushes onto the encoded video
- [ ] **Performance testing** — GPU compositing while encoding and pushing is the highest-risk part of the whole mobile build; **not executed** — no physical devices available in this environment. `DEVICE_TESTING.md`'s new Step 4 section lays out what to check once real hardware is available.

**Unit tests written (JVM, MockK + coroutines-test + fakes):** `RelayRepositoryTest`, `OverlayEventParserTest`, `OverlayEventReducerTest`, `DestinationsViewModelTest`, `SubscriptionViewModelTest`, and an updated `GoLiveViewModelTest` covering the relay-first/manual-fallback ingest paths and overlay-to-compositor wiring — **not yet run**, same no-Gradle/no-Android-SDK constraint as Step 3.

**Important — same caveat as Step 3, one level deeper for one file:** everything here was written against documented APIs (StreamPack's README, the Step 1 backend's real route contracts, standard AndroidX/Retrofit/OkHttp) and unit-tested with mocks/fakes, but not compiled. `GlOverlayCompositor.kt` is a genuinely different order of risk than anything in Step 3 — it targets library internals this environment couldn't read the real source for, not a documented method surface — and its own header comment says explicitly that this may need a real rewrite, not a small tweak, once checked against the actual StreamPack version. The backend addition (`GET /api/relay/ingest-url`) also has tests that were written but **could not be run** — Postgres isn't installed in this environment and `apt-get install postgresql` failed on a mirror error; that one route should be `npm test`-verified before being trusted the way the rest of Step 1 is.

**Deliberately deferred:** deep-link return handling for the Stripe Checkout Custom Tab (creator returns manually today), StreamPack Compose preview wiring (still a placeholder box, same as Step 3), real device performance validation.

---

## Step 5 — Mobile MVP (iOS) ✅ BUILT (not compiled — see repo's DECISIONS.md)

Built from scratch on Swift + SwiftUI + HaishinKit — deliberately shares
no code with the Kotlin/Compose Android app, per this step's own scope.
Same feature set Steps 3–4 reached on Android: camera/mic capture,
hardware-encoded RTMP push defaulting to the relay ingest URL, a
destinations manager and multistream-subscription flow, and on-stream
overlay compositing. See `bayacash-step5-mobile-ios/`.

### What's there

- [x] Project scaffolding — Swift, HaishinKit dependency (SPM, pinned to
      `2.0.0-beta.7`), XcodeGen `project.yml` (no committed `.xcodeproj`
      — same reasoning as Android not committing `gradlew`)
- [x] Camera + mic capture, hardware encode (`HaishinKitRtmpController`,
      AVFoundation capture devices, VideoToolbox/AudioToolbox hardware
      encode via HaishinKit's defaults)
- [x] Single-destination RTMP push, mirrors Android Step 3
      (`StreamController`/`StreamTarget`/`StreamTargetValidator`)
- [x] Relay integration, mirrors Android Step 4 (relay-first
      `IngestState`, manual-entry fallback, destinations CRUD screen,
      subscription/Stripe Checkout screen via `SFSafariViewController`)
- [x] Overlay compositing for tip alerts/goal bar
      (`ScreenObjectOverlayCompositor`, targeting HaishinKit's
      **documented** off-screen video-mixer API — a materially lower-risk
      starting point than Android's undocumented-internals equivalent,
      though still not verified against a real build; see that file's
      header comment)
- [ ] App Store review considerations (live-streaming apps get extra
      scrutiny — content moderation, age rating) — not addressed yet,
      deliberately out of scope for this pass
- [ ] Device testing across the iOS hardware spread relevant to these
      markets — plan written (`DEVICE_TESTING.md`), not executed; no
      physical devices or Xcode available in this environment

**Important — same caveat as Steps 3–4, and it applies to this whole
repo, not one file:** no Xcode/macOS toolchain was available in the
environment this was built in, so nothing here has been compiled.
Every file targets documented APIs (HaishinKit's README/discussions,
the Step 1 backend's real route contracts, standard
SwiftUI/URLSession/Keychain/AVFoundation), and the pure-logic pieces
(validators, parsers, reducers, repositories) have real XCTest unit
tests written — also not run, same constraint. `HaishinKitRtmpController.swift`
is flagged as the file most likely to need a small correction once
built for real; `ScreenObjectOverlayCompositor.swift` carries the most
remaining uncertainty of any file in this step, though less than
Android's GL equivalent since it targets a real public API rather than
internals. See `bayacash-step5-mobile-ios/DECISIONS.md`'s closing
section for the full list.

**No backend changes were needed for this step** — unlike Step 4, which
had to add `GET /api/relay/ingest-url` on top of Step 1, this app is a
second client of infrastructure that fully existed already.

**Deliberately deferred:** the real HaishinKit camera preview layer
(still a placeholder box, same as Android's Step 3/4 pattern), deep-link
return handling for the Stripe Checkout sheet (creator returns manually
today), real device performance validation, App Store submission
considerations.

---

## Step 6 — Desktop app MVP ⬜ NOT STARTED

Electron + obs-studio-node (libobs) shell with full BayaCash-branded UI. Single scene, one browser/webcam source, Go Live button.

### What's missing (everything):

- [ ] Electron project scaffolding
- [ ] obs-studio-node (libobs) integration — this is the highest-risk technical piece of the whole desktop track; get a minimal "it captures and streams something" proof of concept working before any UI polish
- [ ] BayaCash-branded shell UI (not a Streamlabs skin — your own design system)
- [ ] Single scene support
- [ ] One webcam source + one browser source
- [ ] Go Live button — pushes to a single destination first (parity with mobile Step 3 before relay is wired in)
- [ ] Creator login / auth inside the app
- [ ] Cross-platform build pipeline (Windows + macOS, at minimum — confirm if Linux is in scope)

---

## Step 7 — Desktop: core studio features ⬜ NOT STARTED

Scene/source management, audio mixer, encoder settings, and multi-destination streaming wired into the relay server. The bulk of real desktop engineering time.

### What's missing (everything — depends on Steps 2 and 6):

- [ ] Multi-scene management (create/switch/delete scenes)
- [ ] Multi-source management per scene (webcam, browser, window capture, image, text)
- [ ] Audio mixer — per-source volume, mute, noise suppression
- [ ] Encoder settings UI — bitrate, resolution, framerate, hardware vs. software encode
- [ ] Relay integration — push to the Step 2 relay server instead of one destination
- [ ] In-app destination management (reuses Step 1 CRUD endpoints)
- [ ] In-app multistream subscription flow (reuses Step 1 Stripe endpoints)
- [ ] Scene transitions
- [ ] Hotkey support for scene switching (may overlap with Step 8's hotkey polish — decide scope split)
- [ ] Stream health/status monitoring in the UI (dropped frames, bitrate, per-destination relay status)

---

## Step 8 — Polish (both platforms) ⬜ NOT STARTED

Chroma key, filters, virtual backgrounds, hotkeys, dual-camera. Deliberately last.

### What's missing (everything — depends on the full pipeline above being solid):

- [ ] Chroma key / green screen
- [ ] Video filters (color correction, blur, etc.)
- [ ] Virtual backgrounds (non-green-screen background removal)
- [ ] Global hotkey support (desktop)
- [ ] Dual-camera support (mobile and/or desktop — confirm which platforms need this)
- [ ] Any remaining platform-specific polish identified during Steps 1–7

---

## Suggested immediate next action

**Step 3's compile/test verification** is the actual next action, before
moving further: open `bayacash-step3-mobile-android` in Android Studio,
run `./gradlew build` and `./gradlew testDebugUnitTest`, and fix
whatever StreamPack API drift `StreamPackRtmpController.kt` surfaces (see
its header comment and `DECISIONS.md`).

Once that's clean, **Step 4 (Mobile: relay + on-stream overlays)** is
the next build — it's the first step that actually exercises the Step 2
relay from a real client, and the overlay-compositing piece is flagged
in the blueprint as the highest technical risk in the whole mobile
track, so validating Step 3 first (rather than discovering a StreamPack
issue underneath a half-built overlay system) is worth the order.
