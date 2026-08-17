# Zero-downtime deploys — what's in place, and the one thing to keep doing

## What already makes a deploy invisible to users

1. **Health check gate** — `GET /api/health` returns 200 once the process is
   up. The hosting platform (Railway, or wherever this runs) should only
   route traffic to a new instance, and only send `SIGTERM` to the old one,
   after the new one passes this check. **This is a platform setting, not
   code** — confirm it's actually configured as a rolling/blue-green deploy
   in whatever's hosting this, not a hard restart. Everything below assumes
   that's true.

2. **Graceful shutdown** (`server.js`, `gracefulShutdown()`) — on `SIGTERM`:
   - Closes every open OBS overlay SSE connection immediately
     (`alertBus.closeAllConnections()`). These never end on their own, so
     without this the instance would sit out a full forced-exit timeout on
     every deploy. Every connected overlay reconnects automatically
     (`EventSource` retries on drop) — it lands on the new instance, which
     is already up. Gap is well under a second.
   - Same treatment for the creator dashboard / fan inbox live-messaging
     SSE connections (`messageBus.closeAllConnections()`,
     `services/messageBus.js`) — identical reasoning, identical reconnect
     behavior.
   - Stops the payout-retry scheduler's timer so it can't fire mid-shutdown
     against a closing DB connection.
   - Stops accepting new HTTP connections, lets in-flight requests finish
     naturally.
   - Closes the Postgres pool cleanly.
   - Force-exits after 10s if anything's still hanging (a stuck query, a
     provider that never responds) — a safety net, not the normal path.

3. **Idempotency keys** on withdrawals and tips — if a request is genuinely
   in flight right as an instance cycles (rare, but possible in the last
   moment before shutdown), a client retry against the new instance won't
   double-charge or double-pay; the unique `idempotency_key` constraint
   makes the second attempt return the first one's result instead of
   repeating it.

4. **Stateless auth** (JWT) — no server-side session to lose when an
   instance recycles. Any instance can validate any request.

5. **Crash/restart recovery for payouts** — `reclaimStuckPayoutRetries()`
   picks up anything left mid-attempt if an instance dies harder than a
   graceful `SIGTERM` (OOM kill, force-restart). Nothing stays stuck waiting
   on a process that no longer exists.

## The one thing that needs discipline going forward: schema changes

The app's migrations are plain `.sql` files, run once, by hand
(`schema_*_migration.sql`). That's fine — but during a rolling deploy, the
OLD code and the NEW code are both running against the SAME database for
some window (seconds to a couple minutes). A migration that isn't
backward-compatible with the code that's about to be replaced will break
requests hitting the old instance in that window, even though nothing else
went wrong.

**Safe pattern — split any breaking-looking change across two deploys:**

- **Adding a column the new code needs:** add it as `NULL`-able (or with a
  default) in a migration that ships *before* or *alongside* the code that
  starts using it. Never have new code depend on a column that isn't in the
  database yet.
- **Removing a column:** ship a deploy where NO code reads/writes it
  anymore first. Only drop the column in a later migration, once you're
  certain no old instance could still be running.
- **Renaming a column:** never rename in place. Add the new column, deploy
  code that writes to both old and new, backfill, deploy code that reads
  only the new one, then drop the old column in a later migration.
- **Changing a CHECK constraint** (like `transactions_status_check` in
  `schema_payout_retry_migration.sql`): always widen first (add the new
  allowed value) in a migration that ships before any code emits that
  value. Never narrow a constraint in the same deploy where you also remove
  the last code path producing the value being removed — do the narrowing
  migration once you're sure nothing writes the old value anymore.
- **Never run a migration that locks a large table for a long time**
  (e.g. an `ALTER TABLE ... ADD COLUMN ... NOT NULL` with no default on a
  big table) during business hours — it can hold up every request touching
  that table for the duration.

Rule of thumb: **a migration and the code that requires its result should
never be the same deploy.** Ship the additive migration, confirm it's
applied, then ship the code that relies on it.

## Platform settings that make this actually true (Railway)

Everything above is what the *code* does. Whether a deploy is truly
invisible to users also depends on two settings in the Railway dashboard
that live outside this repo — worth checking now, not assuming:

1. **Healthcheck Path must be configured.** Service → Settings → Deploy →
   Healthcheck Path → set to `/api/health`. Without this set, Railway marks
   a new deployment "Active" the instant the container starts, and can
   start routing traffic to it before the app has actually finished
   booting (DB pool connected, env validated) — the opposite of what you
   want. With it set, Railway polls that path and only cuts traffic over
   once it gets a 200.

2. **SIGTERM → SIGKILL grace period must be ≥ this app's own shutdown
   timeout.** `server.js` gives itself up to 10 seconds to finish in-flight
   requests and close the DB pool cleanly before force-exiting. Railway
   has its own timer for how long it waits between sending `SIGTERM` and
   escalating to `SIGKILL` — if that's shorter than 10s, Railway kills the
   process mid-cleanup, which is exactly the abrupt-loss scenario all of
   this was built to avoid. Set Railway's grace period to at least 15s (a
   few seconds of headroom past the app's own 10s) in Service → Settings.

3. **Deployment overlap** (`RAILWAY_DEPLOYMENT_OVERLAP_SECONDS`, also in
   Settings) controls how long the old and new deployments run side by
   side before the old one gets `SIGTERM`. A few seconds of overlap here is
   what actually gives the health check time to pass and traffic time to
   shift before the old instance starts winding down — worth confirming
   it's set to a non-zero value rather than left at whatever the account
   default is.

4. **One caveat if a Railway volume is ever attached to this service:**
   Railway explicitly does not support zero-downtime deploys for services
   with a volume mounted (it refuses to run two deployments against the
   same volume at once, so there's a brief gap no matter what). This
   shouldn't apply here as long as Postgres stays a separate managed
   Railway service and the app itself is stateless — just don't add a
   volume to the app service itself.

None of these four are things I can set from here — they're dashboard
settings, not code — but they're the difference between "the code is ready
for zero-downtime" and "deploys are actually zero-downtime in production."

---

## Backups & disaster recovery

Everything above protects you from a *bad deploy*. It does nothing for a
bad migration, an accidental `DELETE`, a compromised admin token, or
Railway's Postgres volume itself failing. That's what this section covers.

### What runs, and when

Two scheduled GitHub Actions workflows, kept deliberately separate:

- **`.github/workflows/backup.yml`** — daily at 03:00 UTC. Runs
  `scripts/backup.js`: `pg_dump -Fc` against `DATABASE_URL`, gzip, upload to
  an S3-compatible bucket, then delete anything past `BACKUP_RETENTION_DAYS`
  (default 30). Pruning only happens *after* a successful upload, so a
  failed run never reduces how many restore points you have.
- **`.github/workflows/backup-verify.yml`** — weekly on Mondays at 04:00
  UTC. Runs `scripts/restoreVerify.js`: downloads the most recent backup,
  restores it into a throwaway `postgres:16` service container (destroyed
  when the job ends), and runs sanity checks (table count, presence of
  `transactions`/`creators`/`fans`/`payouts`, a non-negative row count).

They're separate workflows on separate schedules because a backup can
"succeed" — bytes land in the bucket — while still being unrestorable
(corrupt dump, a `pg_dump`/`pg_restore` version mismatch, schema drift).
The only way to actually know a backup is good is to restore it, which is
all `backup-verify.yml` does.

Both alert `SLACK_WEBHOOK_URL` on failure. A failed `backup.yml` run means
today has no new restore point; a failed `backup-verify.yml` run means
**treat every existing backup as unverified** until it's fixed — that one
is the more urgent page of the two.

### What this implies (RPO / RTO)

- **RPO (recovery point objective): ~24 hours.** Worst case, a restore
  loses up to a day of transactions, tips, and balance changes since the
  last successful nightly backup. If that's not tight enough once real
  volume is flowing, tighten `backup.yml`'s cron rather than switching
  backup strategy — Railway Postgres doesn't expose continuous WAL
  archiving for point-in-time recovery the way RDS does, so sub-daily
  `pg_dump` runs are the practical ceiling on this platform without moving
  off it.
- **RTO (recovery time objective): dominated by dump size, not tooling.**
  `pg_restore` on a `-Fc` dump this size should be minutes, not hours — but
  this hasn't been measured against a production-sized dataset yet. Worth
  timing an actual `backup-verify.yml` run once there's real data volume
  and recording the number here.

### Actually restoring in an emergency (do this, not `scripts/restoreVerify.js`)

`scripts/restoreVerify.js` refuses to run against anything that isn't
obviously a scratch database — that's intentional and it will not restore
into production. To restore for real:

1. Find the backup you want in the bucket under `BACKUP_KEY_PREFIX/` (S3
   keys are `<prefix>/<year>/<month>/<day>/bayacash-<timestamp>.dump.gz`).
2. Download and decompress it: `gunzip -k bayacash-<timestamp>.dump.gz`.
3. Restore into a **new** Railway Postgres instance — not the live one —
   with `pg_restore --clean --if-exists --no-owner --no-privileges -d
   <new-database-url> bayacash-<timestamp>.dump`.
4. Point a staging copy of the app at the new instance and sanity-check it
   before touching production `DATABASE_URL`. Only cut production traffic
   over once you've confirmed the restored data looks right.
5. If the incident involves a compromised credential (not just data loss),
   rotate `JWT_SECRET`, `ADMIN_SECRET_TOKEN`, and every provider secret in
   `.env.example` before cutting back over — a restore doesn't undo a
   leaked key.

### One-time setup this needs

- An S3-compatible bucket (AWS S3, Cloudflare R2, and Backblaze B2 all
  work — see `scripts/backup.js`'s header comment for the exact env vars).
- GitHub Actions secrets: `DATABASE_URL`, `BACKUP_S3_BUCKET`,
  `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, and optionally
  `BACKUP_S3_REGION` / `BACKUP_S3_ENDPOINT` / `BACKUP_RETENTION_DAYS`.
  `SLACK_WEBHOOK_URL` should already exist from the alerting elsewhere in
  this codebase.
- Nothing on the Railway side — both workflows connect to Postgres over
  its public connection string, same as any other external client.
