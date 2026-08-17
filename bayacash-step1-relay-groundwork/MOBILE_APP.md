# Fan app: mobile + web

## Architecture decision

One HTML/JS/CSS codebase (`public/`) serves three things:

1. **The website** — unchanged, same-origin as today.
2. **An installable PWA** — `manifest.json` + `sw.js`, so a fan can "Add to
   Home Screen" from the mobile browser with no store review at all.
3. **Real Play Store / App Store binaries** — via [Capacitor](https://capacitorjs.com),
   which wraps `public/` in a native iOS/Android shell. Capacitor was chosen
   over React Native / Flutter because the entire frontend is already
   framework-free HTML/CSS/JS (see `discover.html`, `checkout.html`,
   `dashboard.html`) — Capacitor ships that as-is instead of requiring a
   parallel app codebase to build and keep in sync.

Every future page added to `public/` (including the 9 backend routes still
missing UI — referrals, tax docs, team members, goals, creator analytics,
etc.) automatically ships to web, PWA, and both native apps with zero extra
work, as long as it follows the same pattern used here.

## What was built this session

Fan accounts had a complete, tested API (`routes/fans.js`) with **zero UI**
wired to any of it — register, login, email verification, password reset,
profile, tip history, subscriptions, GDPR export, self-delete. That's now
covered:

- `public/fan-register.html` — register + inline 6-digit email verify step
- `public/fan-login.html` — login, redirects to `/fan-account.html`
- `public/fan-forgot-password.html` — forgot/reset password (2-step)
- `public/fan-account.html` — profile edit, tip history, subscriptions
  (with cancel), data export (downloads JSON), self-service account
  deletion (password-confirmed modal)
- `public/js/api-config.js` — shared API base resolver (see below — this
  was the one thing that would have silently broken inside the native app)
- `public/manifest.json` — PWA manifest, `start_url: /discover.html`
- `discover.html` — now links to `manifest.json`, registers the service
  worker, and shows a "My account" link
- `capacitor.config.json`, `package.json` devDependencies/scripts

## The one real gotcha: API base URL

Every existing page does `const API = window.location.origin` — correct on
the website, because the page and the API share an origin. Inside the
Capacitor native shell, the page is **not** served from your Railway
domain; it loads from `capacitor://localhost` (iOS) or `https://localhost`
(Android). `window.location.origin` there resolves to the phone, not your
backend, so every `fetch()` would silently fail.

Fixed via `public/js/api-config.js`: detects native vs. browser and sets
`window.BAYACASH_API_BASE` accordingly. The four new fan pages already use
it. **Action needed from you:** open that file and set
`PRODUCTION_API_BASE` to your real deployed origin before building the
native app — it's left blank on purpose so this doesn't get missed.

The existing pages (`login.html`, `dashboard.html`, `discover.html`,
`checkout.html`, `subscribe.html`) still use `window.location.origin`
directly. That's fine as long as they're only ever loaded on the website —
if any of them get pulled into the native app's navigation later, swap
them to `api-config.js` too.

## CORS

Added to `.env.example`: the native app's origins
(`capacitor://localhost`, `https://localhost`) need to be in
`ALLOWED_ORIGINS` in production, or every API call from inside the app
gets blocked by CORS. Web-only origins are unaffected.

## What's NOT done yet (can't be faked — needs your input)

1. **App icons.** `manifest.json` references `/icons/icon-192.png`,
   `/icons/icon-512.png`, `/icons/icon-maskable-512.png` — none of these
   files exist yet. Both stores also want their own icon sets generated
   from a single 1024×1024 source (Capacitor's `@capacitor/assets` tool
   does this once you have that source image). No placeholder was
   generated — this needs real BayaCash brand art, not a stand-in.
2. **Capacitor native projects.** `npm install` then
   `npm run cap:add:android` / `npm run cap:add:ios` generates the actual
   `android/` and `ios/` folders — these need Android Studio / Xcode
   installed locally (not available in this environment) and aren't
   committed here.
3. **Store accounts + signing.** Google Play Console ($25 one-time) and
   Apple Developer Program ($99/yr) accounts, plus code signing
   (Android keystore, iOS provisioning profile) — required before either
   store will accept a build.
4. **Push notifications in-app.** `services/pushNotifications.js` /
   `routes/push.js` already exist for Web Push; a native build typically
   wants FCM (Android) / APNs (iOS) instead via `@capacitor/push-notifications`
   — not wired here since it's a separate credential setup per platform.
5. **Native-only niceties** (splash screen, status bar color, deep links
   back into `bayacash://`) — straightforward Capacitor plugins to add
   once the icon/signing basics above are in place, deliberately left out
   of this pass to keep it to what's real and testable today.

## Local test path (no store needed)

```
npm install
# set PRODUCTION_API_BASE in public/js/api-config.js first
npm run cap:add:android   # or cap:add:ios
npm run cap:sync
npm run cap:open:android  # opens Android Studio, Run ▶ on an emulator
```
