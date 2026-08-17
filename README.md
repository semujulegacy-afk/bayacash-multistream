# BayaCash Multistream — Full Build Bundle (Steps 1–4)

Everything built so far, per `BayaCash_Multistream_Blueprint.md` (the
status doc — check it first, it's the source of truth on what's done and
what's next).

## What's in this zip

| Folder | Step | What it is |
|---|---|---|
| `bayacash-step1-relay-groundwork/` | 1 — Backend groundwork | The existing Node/Express backend, extended with `relay_destinations`, `platform_subscriptions`, the relay status/CRUD routes, Stripe Checkout for the $17/mo tier, and (Step 4 addition) `GET /api/relay/ingest-url` for the mobile app's own relay ingest key. **Verified**: 906/906 original tests passing against a real Postgres. The Step 4 addition's own new tests were written but **not run** in this pass — see below. |
| `bayacash-step2-relay-server/` | 2 — Relay server MVP | Standalone MediaMTX + Node "auth-bridge" that ingests one RTMP stream per creator, checks their tier against Step 1's backend, and fans out to their configured destinations. **Verified**: 21/21 tests passing (ffmpeg/network mocked). Untouched by Step 4. |
| `bayacash-step3-mobile-android/` | 3 & 4 — Mobile MVP + relay/overlays (Android) | Kotlin + Compose + StreamPack app. Step 3: camera/mic capture, hardware encode, single-destination RTMP push, backend login. Step 4 (this update): defaults to pushing to the creator's own relay ingest URL, in-app destination management + $17/mo subscription flow, and GPU-composited on-stream overlays (tip alerts, goal bar) fed by the backend's existing SSE feed. **Not yet compiled** — no Android SDK/Gradle available in the build environment; see that folder's `DECISIONS.md` for exactly what was and wasn't verified, and which file (`GlOverlayCompositor.kt`) is the highest remaining risk. |
| `BayaCash_Multistream_Blueprint.md` | — | The running status doc across all 8 steps. |

## How the pieces fit together now

```
┌─────────────────────────┐  JWT   ┌──────────────────────────┐
│  Android app              │◀──────▶│  Step 1 backend            │
│  (Steps 3 & 4)             │ login  │  (existing Node/Express)    │
│                            │        │  auth, payments, KYC,       │
│  · relay ingest URL  ─────┼───────▶│  relay_destinations,        │
│    (GET /api/relay/        │        │  platform_subscriptions,    │
│     ingest-url)            │        │  GET /api/relay/ingest-url  │
│  · destinations CRUD ─────┼───────▶│  (Step 4 addition)          │
│  · $17/mo subscription ───┼───────▶│                              │
│  · tip/goal overlay feed  │◀───────┤  GET /tip/:user/events (SSE)│
└──────────┬─────────────────┘        └───────────┬──────────────────┘
           │ RTMP (now: the relay,                 │ GET /api/relay/status/:username
           │  ingest-url-derived)                  │ (X-Relay-Secret)
           ▼                                        ▼
   ┌──────────────────────────┐
   │  Step 2 relay server       │
   │  MediaMTX + auth-bridge     │
   │  fans out to N              │
   │  destinations via ffmpeg    │
   └──────────┬───────────────────┘
              ▼
   destination platforms (YouTube/Twitch/etc.,
   configured via the app's Destinations screen)
```

Step 4 is what actually wires the Android app into Step 2 — Step 3 left
that connection unbuilt on purpose. The relay itself (Step 2) and the
backend's core auth/CRUD (Step 1) needed only one small addition
(`GET /api/relay/ingest-url`) rather than any real rework.

## Verification status, honestly

- **Step 1**: real Postgres, real migrations, real HTTP integration
  tests. The original 906 tests remain closed and verified. The Step 4
  addition to this repo (`GET /api/relay/ingest-url` + its new tests)
  was written the same way but **could not be run** in this pass — no
  Postgres in this environment, and `apt-get install postgresql` failed
  on a mirror error rather than succeeding. Run `npm test` for real
  before trusting that one route.
- **Step 2**: real `node --test` run in this environment, unchanged by
  Step 4. Closed for MVP scope; load-testing the VPS sizing against real
  traffic is still explicitly deferred (see its `DEPLOY.md`).
- **Step 3 & 4 (Android)**: written against StreamPack's real published
  API, the Step 1 backend's real route contracts, and standard
  AndroidX/Compose/Retrofit/OkHttp APIs — but **not compiled or run**,
  same constraint as Step 3 alone. Unit tests for every pure-Kotlin piece
  (validators, the overlay event parser/reducer, repositories via mocked
  APIs, ViewModels via fakes) were written and are logically complete,
  but none have executed against a real JVM/Gradle toolchain either.
  `GlOverlayCompositor.kt` — the GPU overlay compositing layer — is
  flagged in its own header comment as the single highest-risk file in
  the whole bundle: it targets StreamPack's internal video pipeline, not
  just its documented API surface, and needs real Android Studio +
  device time to validate, not just a careful read.

## Suggested next actions, per the blueprint

1. Get a real Postgres running and `npm test` the Step 1 addition
   (`GET /api/relay/ingest-url` and its new test block in
   `tests/relayRoutes.test.js`) before trusting it.
2. Open `bayacash-step3-mobile-android` in Android Studio, run
   `./gradlew build` + `./gradlew testDebugUnitTest`. Expect
   `StreamPackRtmpController.kt` to need small fixes and
   `GlOverlayCompositor.kt` to need a real rewrite against whatever
   StreamPack's actual video-pipeline extension points turn out to be.
3. Device-test GPU compositing performance on the low/mid-range Android
   tier `DEVICE_TESTING.md` calls out — this is the step's actual
   highest-risk validation, not a compile error.
4. Then: Step 5 (Mobile MVP — iOS), starting from scratch on a platform
   that shares nothing with this Kotlin/Compose codebase.
