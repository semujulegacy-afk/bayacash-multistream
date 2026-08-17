# BayaCash

A creator tipping and monetization backend (Node.js/Express/PostgreSQL) supporting
multi-rail payments across global markets, with a particular focus on Africa and
Latin America. Fans tip creators as a guest — no signup required — with money
moving across six payment providers, held for chargeback protection, then
released to the creator's balance for withdrawal.

This doc is the "clone to running server" path. For deploy/rollout behavior
(zero-downtime, schema-change safety), see [`DEPLOY_SAFETY.md`](./DEPLOY_SAFETY.md).

---

## How it fits together

```
Fan (guest or logged in)
   │  tips via card / mobile money / bank / crypto
   ▼
POST /api/checkout/process-tip  ──►  services/providerRouter.js
                                       picks a rail by country/currency:
                                         Stripe       — cards, global fallback
                                         Paystack     — Nigeria, South Africa
                                         PawaPay      — mobile money, 20 African countries
                                         MercadoPago  — Brazil, Mexico, Colombia, Argentina, Chile, Peru
                                         Xendit       — Indonesia, Philippines, Malaysia, Thailand, Vietnam, Singapore
                                         NOWPayments  — crypto
                                       │
                                       ▼
                          provider webhook confirms payment
                          (routes/webhooks.js, HMAC-verified per provider)
                                       │
                                       ▼
                     transaction held 7–15 days (services/holdRelease.js)
                     then released into the creator's withdrawable balance
                                       │
                                       ▼
                          creator withdraws (routes/payouts.js)
                          — gated on KYC, OTP-confirmed destination changes,
                            retried with backoff on transient failure
```

Every step above that touches money is covered by its own hardening: split
tips for co-streaming creators, dispute clawbacks that also reverse split
siblings, reconciliation against each provider's own records, an audit log
for admin actions, and a payout retry queue with dead-letter handling after
repeated failures. If you're looking for the "why" behind any specific piece
of business logic, read the comment block above the relevant function first
— this codebase leans heavily on in-code rationale rather than a separate
design doc, and it's almost always answered right there.

---

## Quick start

**Prerequisites:** Node.js ≥18, a Postgres 16 instance (local or remote).

```bash
git clone <this repo>
cd bayacash-backend
npm install

cp .env.example .env
# Edit .env — at minimum set DATABASE_URL, JWT_SECRET, ADMIN_SECRET_TOKEN.
# Everything else in .env.example has a comment explaining what breaks
# without it and whether it's required in production specifically.

node migrate.js          # apply every tracked schema migration
npm run dev               # starts the server with --watch on :3000 (or $PORT)
```

Hit `GET /api/health` — it should report `{"success":true,"status":"ok"}` once
Postgres is reachable. That endpoint is also what a zero-downtime deploy
gates traffic cutover on (see `DEPLOY_SAFETY.md`), so it's worth confirming
locally before you ever rely on it in production.

### Running tests

```bash
npm test
```

Most of the suite (`services/db.js` stubbed via `require.cache` substitution)
needs nothing but Node. A handful of files are deliberately real,
no-mock integration tests against a live database — `tests/overlayRoutes.test.js`
is the clearest example, and its own header comment explains exactly what it
does and doesn't fake. Those need:

```bash
# a real Postgres reachable at this URL, with migrations applied:
export TEST_DATABASE_URL=postgres://bayacash_test:test_pw@localhost:5432/bayacash_test
DATABASE_URL=$TEST_DATABASE_URL node migrate.js
npm test
```

`.github/workflows/ci.yml` does exactly this automatically on every push and
PR, across Node 18/20/22, so you don't have to remember to do it by hand —
but it's worth knowing how to reproduce locally when a CI run fails.

### Useful scripts

| Command                  | What it does                                                   |
|---------------------------|------------------------------------------------------------------|
| `npm start`               | Run the server (production mode, no file watching)              |
| `npm run dev`             | Run the server with `--watch` for local development              |
| `npm test`                | Run the full test suite (`node --test tests/*.test.js`)          |
| `npm run migrate`         | Apply every not-yet-applied migration                            |
| `npm run migrate:status`  | List applied vs. pending migrations without applying anything    |

---

## Project layout

```
routes/            HTTP endpoints — one file per domain (checkout, payouts,
                    webhooks, admin, fans, subscriptions, costream, discover...)
services/          Business logic and integrations — db.js (all persistence),
                    providerRouter.js (rail selection), one file per payment
                    provider under services/providers/, plus fraud checks,
                    reconciliation, retry queues, notifications, etc.
middleware/        auth.js / fanAuth.js / adminAuth.js — three separate JWT
                    verifiers (creator / fan / admin), all sharing JWT_SECRET
                    but distinguished by a `role` claim in the token.
schema.sql +
schema_*_migration.sql
                    Every schema change, in the order migrate.js applies them
                    (see MIGRATION_ORDER in migrate.js — NOT alphabetical).
tests/              One file per feature area, run with Node's built-in
                    test runner (no Jest/Mocha).
public/             Static, no-build-step frontend: checkout.html (the tip
                    page), dashboard.html (creator dashboard), costream.html
                    (split-tip link), subscribe.html.
migrate.js          Tracked migration runner — see its own header comment
                    for the full design rationale.
DEPLOY_SAFETY.md    Zero-downtime deploy behavior and the schema-change
                    discipline needed to keep it that way.
```

## Adding a new migration

1. Create `schema_<name>_migration.sql` at the repo root. Make it idempotent
   (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, etc.) — it must
   be safe to run against both a fresh database and one that's already
   partway migrated.
2. Add the filename to the **end** of `MIGRATION_ORDER` in `migrate.js`.
   This is deliberately a manual, explicit list rather than a directory
   scan — `migrate.js` will refuse to run at all if it finds a
   `schema_*.sql` file on disk that isn't listed, rather than silently
   skipping or misordering it.
3. If the change needs to stay compatible with the previous release for the
   duration of a rolling deploy (new/dropped columns, changed constraints),
   read the "schema changes" section of `DEPLOY_SAFETY.md` first — it's a
   short read and covers the exact failure mode to avoid.
4. `node migrate.js --dry-run` to confirm what would run, then
   `node migrate.js` to apply it. CI applies every migration against a
   fresh database on every push, so a migration that doesn't run cleanly
   from scratch will fail there even if it happened to work against your
   already-migrated local database.

## Environment variables

Fully documented, with per-variable rationale, in `.env.example` — copy it to
`.env` and read the comments rather than looking them up here twice. The
short version: `DATABASE_URL`, `JWT_SECRET`, and `ADMIN_SECRET_TOKEN` are
required everywhere; the six payment-provider credential sets and
`ALLOWED_ORIGINS`/`APP_BASE_URL` are required in production only (`server.js`
fails loudly at boot if any are missing when `NODE_ENV=production`); Redis,
SendGrid, Sentry, and Slack are optional and degrade gracefully to an
in-memory/no-op fallback when unset.

## Identity verification (KYC)

Payouts are blocked until a creator's `kyc_status = 'verified'` (`kycBlockReason()`
in `routes/payouts.js`). The flow:

1. **Creator submits** — via the dashboard's "Identity verification" card, or
   directly with `POST /api/payouts/kyc/submit` (`fullName`, `idType`,
   `idNumber`, `country`, optional `idImageBase64`, optional
   `selfieImageBase64`).
2. **Automated check, when possible** (`services/providers/dojah.js`):
   - Countries with documented government-ID lookup coverage (`UG`, `KE`,
     `NG`, `ZA`, `GH`, `ZW`, `AO`) get an instant lookup by ID number —
     auto-verifies on a name match, auto-rejects on "not found"/bad format,
     otherwise left pending.
   - Everywhere else, if an ID photo was submitted, Dojah's document-analysis
     product runs an authenticity/template check instead — this never
     auto-decides (it doesn't return a name to cross-check), so it always
     leaves the submission pending with the result recorded for review.
   - **Additionally**, whenever both an ID photo *and* a selfie are
     submitted (either path above), a liveness check confirms the selfie is
     of a real, physically-present person, and a face-match check compares
     that selfie against the face on the ID photo — optionally cross-checking
     the submitted name against the document too. Same non-decisional
     posture as document analysis: it enriches what the reviewer sees, it
     never auto-verifies or auto-rejects on its own.
   - No coverage and no photos (or Dojah misconfigured/down) → falls through
     to manual review exactly as if Dojah didn't exist.
   - None of the submitted photos are ever stored — sent to Dojah, the
     extracted result is what gets persisted, the image bytes are discarded
     once each call returns.
3. **Admin review** (`admin.html` → "KYC review") — shows an "Automated
   check" column summarizing whatever Dojah found (or "No automated check"),
   plus a second badge for the liveness/face-match result when one ran, so a
   human reviewer always has that context before approving/rejecting.
   `POST /api/admin/kyc/:username/recheck-dojah` can re-run the lookup path
   if it hit a transient error; the document-analysis and liveness/face-match
   paths can't be re-run without fresh photos, since none is kept.

See `schema_kyc_migration.sql`, `schema_dojah_kyc_migration.sql`,
`schema_dojah_document_analysis_migration.sql`, and
`schema_dojah_liveness_migration.sql` for the full history of why each piece
exists. Every request/response shape in `services/providers/dojah.js` is
confirmed against Dojah's currently published API reference (cited inline
above each function) — but, per that file's own header comments, none of it
has yet been exercised against a live Dojah sandbox call from this codebase.
Do that once before flipping any of the photo-based checks on for real
creators.

Because so much of the flow above (no-coverage countries, document-analysis
and liveness/face-match results) is non-decisional by design, a real slice
of submissions always ends up sitting in manual review rather than an
admin needing to remember to check `/api/admin/kyc/pending` themselves.
`services/kycQueueMonitor.js` runs an hourly sweep and fires a Slack alert
(`SLACK_WEBHOOK_URL`, same channel as every other ops alert in
`services/notifier.js`) whenever the queue backs up — either by depth
(`KYC_QUEUE_ALERT_COUNT`, default 20 pending) or by age (the oldest pending
submission waiting past `KYC_QUEUE_ALERT_AGE_HOURS`, default 24h). Once
fired, it won't re-alert for 6 hours while the backlog persists, and the
cooldown clears the moment the queue drops back under both thresholds — so
a still-growing queue won't spam the channel, but a *new* backlog after a
quiet period pages immediately.

### eKYC widget session expiry

The hosted Dojah eKYC widget (`GET /api/payouts/kyc/widget/config` /
`GET /api/payouts/kyc/widget/status`, `schema_dojah_widget_kyc_migration.sql`)
is a separate path from the typed submission above — no per-country
coverage limit, since Dojah OCR-extracts the ID's name/DOB itself. A
session starts at `kyc_widget_status = 'Ongoing'` and normally moves on
once Dojah's signed webhook arrives (`POST /api/webhooks/dojah`) or the
creator reopens the dashboard and triggers a live re-fetch. A creator who
opens the widget and never finishes triggers neither, so nothing used to
move that session out of `'Ongoing'` — it just sat there indefinitely.

`services/widgetKycExpiryMonitor.js` runs an hourly sweep (same cadence as
the queue monitor above) for sessions stuck at `'Ongoing'` past
`WIDGET_KYC_SESSION_TIMEOUT_HOURS` (default 24h). Each one gets one last
live check with Dojah first, in case a webhook was simply missed and
there's a real decisive result waiting — only if that comes back with
nothing new does the session get marked `'Abandoned'`, reusing Dojah's own
widget-status vocabulary rather than inventing a new term. Unlike the
alert-only monitors below, this one does mutate a row, but narrowly: it
never touches `kyc_status` (what payouts actually gate on), and it never
blocks a creator from trying again — `GET /kyc/widget/config` re-issues a
fresh session at any time regardless of the old one's status.

### Payout OTP expiry sweep

Changing an already-configured payout destination goes through a 6-digit,
10-minute email OTP (`schema_payout_otp_migration.sql`,
`POST /api/payouts/configure` + `POST /api/payouts/configure/verify`). The
verify route already rejects an expired code correctly — but if a creator
requests one and never comes back to enter it, nothing used to mark that
row `consumed`; it just sat there past its `expires_at` until either a
fresh request superseded it or the creator eventually tried (and failed)
to confirm it. `services/payoutOtpExpiryMonitor.js` runs every 5 minutes
and proactively does in bulk what the verify route already does reactively
one row at a time: consumes every unconfirmed code past expiry. This is a
hygiene fix, not a security one — `POST /configure/verify` was already
correct — it just keeps `GET /api/admin/payout-otp-activity?pendingOnly=true`
honest about what's genuinely still awaiting confirmation.

## Ops alerting — queues that back up silently

Two schedulers exist purely to page ops (Slack, via `sendOpsAlert()` in
`services/notifier.js`) when something that would otherwise only surface on
an admin's next manual check is quietly getting worse. Both are detection
only — neither ever mutates a KYC status or a transaction row, they only
notify a human:

- **`services/kycQueueMonitor.js`** — the pending-KYC review queue backing
  up by depth or by age. See the "Identity verification" section above.
- **`services/withdrawalSlaMonitor.js`** — pending withdrawals approaching
  or breaching the 48h processing SLA computed in `routes/payouts.js`
  (`slaDeadline = requestedAt + 48h`), the same set
  `GET /api/admin/withdrawals/at-risk` already surfaces on demand. Alerts
  once anything enters the risk window (`WITHDRAWAL_SLA_ALERT_WITHIN_HOURS`,
  default 6h before the deadline), splitting already-breached withdrawals
  from merely-approaching ones so ops can triage by severity. Runs every 30
  minutes; re-alerts are suppressed for 2h while anything remains at risk
  (shorter than the KYC monitor's 6h, since a breached SLA is actively
  getting worse for the creator every hour it goes unresolved).
- **`services/disputeQueueMonitor.js`** — the dispute/chargeback queue,
  which carries two risks the other two monitors don't combine: backlog
  **depth** (`DISPUTE_QUEUE_ALERT_COUNT`, default 15 open disputes, alerted
  with the total `amount_at_risk`) and each dispute's own provider
  evidence-submission **deadline** (`respond_by`, where known) — missing
  that deadline is typically an automatic loss, not just a slow response,
  so it's split into already-missed vs. approaching
  (`DISPUTE_RESPOND_ALERT_WITHIN_HOURS`, default 48h) the same way the
  withdrawal monitor splits breached vs. approaching. Either condition
  alone triggers an alert; both at once are reported together. Runs
  hourly; re-alerts suppressed for 4h.
- **`services/cryptoPayoutQueueMonitor.js`** — creator crypto withdrawals
  sitting in `GET /api/admin/crypto/payouts/pending`, waiting on the 2FA
  code NOWPayments emails to the account before `POST
  /api/admin/crypto/payouts/verify` can confirm them. Same two-condition
  shape as the dispute monitor — backlog **depth**
  (`CRYPTO_PAYOUT_QUEUE_ALERT_COUNT`, default 5) and an auto-reject
  **deadline** — but a much tighter window: NOWPayments auto-rejects an
  unconfirmed payout within `CRYPTO_PAYOUT_AUTO_REJECT_MINUTES` (default
  60, since that duration isn't documented — every reference in this
  codebase says "~1 hour"), refunding the creator instead of paying them
  out. Split into approaching (`CRYPTO_PAYOUT_ALERT_WITHIN_MINUTES`,
  default 15min before the deadline) vs. already past it. Runs every 5
  minutes; re-alerts suppressed for 15 minutes — both far tighter than
  the other monitors, since the entire risk window here is only about an
  hour, not days.
- **`services/refundQueueMonitor.js`** — the pending admin-initiated
  fan-tip refund queue (`GET /api/admin/refunds`). Same depth-plus-age
  shape as the KYC monitor (`REFUND_QUEUE_ALERT_COUNT`, default 15;
  `REFUND_QUEUE_ALERT_AGE_HOURS`, default 48h) — no deadline dimension,
  since nothing external forces this one the way NOWPayments' auto-reject
  or a dispute's `respond_by` do. Worth watching anyway: Xendit and
  NOWPayments refunds never auto-complete (`services/refunds.js` throws
  deliberately for both — Invoice API limitation and blockchain
  irreversibility), so those rows only clear via manual follow-up.
  Deliberately the slowest cadence in this family — every 2 hours,
  re-alerts suppressed for 12h — since it's the lowest-urgency queue of
  the five.
- **`services/fraudSpikeMonitor.js`** — different shape from the other
  five: `fraud_tip_attempts` is an append-only log, not a queue (no row
  is ever "resolved"), so depth/age don't apply. Instead this watches the
  recent **rate** of flagged/blocked attempts
  (`db.getFraudAttemptSpikeStats()`) against a rolling window
  (`FRAUD_SPIKE_WINDOW_MINUTES`, default 15min), alerting on the
  aggregate count (`FRAUD_SPIKE_TOTAL_ALERT_COUNT`, default 25) **or** on
  any single IP/creator alone accounting for an outsized share
  (`FRAUD_SPIKE_SINGLE_ALERT_COUNT`, default 10) — a total spread evenly
  across many IPs/creators looks very different from one IP or one
  creator driving most of it, and a raw total alone would hide that
  distinction. Nothing here blocks or bans anyone;
  `services/fraudCheck.js` already does the only actual blocking
  (repeated real provider declines, same email) synchronously at request
  time — flagged attempts are always allowed through, this monitor just
  makes sure a human actually looks at what's accumulating. Fastest
  cadence in this family — every 5 minutes, re-alerts suppressed for 15
  minutes — since an active spike needs catching while it's happening.

All six follow the same shape: a fixed poll interval, a re-alert cooldown
that clears the moment the underlying thing is healthy again, and a Slack
message with enough detail (transaction/creator IDs, amounts, how far past
threshold) to act on without a separate lookup. Extending this pattern to
another admin-only queue means writing one more `check*()` function and
wiring its scheduler into `server.js` alongside the others.

## Data privacy (GDPR / equivalent regimes)

Creators and fans can export everything BayaCash holds about their account
(`GET /api/auth/me/export`, `GET /api/fans/me/export`) and request deletion
(`POST /api/auth/me/delete`, `POST /api/fans/me/delete`). Deletion anonymizes
the account rather than dropping the row — see
`schema_account_deletion_migration.sql` for why that's still a correct
reading of "erasure" given financial-record retention requirements.
