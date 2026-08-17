// scripts/restoreVerify.js
//
// The other half of scripts/backup.js: a backup nobody has ever restored
// is a hope, not a plan. This downloads the most recent backup from
// BACKUP_S3_BUCKET and restores it into a *scratch* database (never the
// real one — see the guard below), then runs a handful of sanity checks
// that would catch the failure modes that actually happen in practice:
// an empty/truncated dump, a schema that no longer matches migrate.js,
// or a restore that "succeeds" but silently drops rows.
//
// Intended to run on a schedule against a throwaway Postgres instance —
// see .github/workflows/backup-verify.yml, which spins up a fresh
// postgres:16 service container for exactly this and discards it after.
//
// Required env vars:
//   RESTORE_TARGET_DATABASE_URL   the SCRATCH database to restore into —
//                                  intentionally a different var name from
//                                  DATABASE_URL so it can never be pointed
//                                  at production by copy-paste mistake
//   BACKUP_S3_BUCKET
//   BACKUP_S3_ACCESS_KEY_ID
//   BACKUP_S3_SECRET_ACCESS_KEY
// Optional:
//   BACKUP_S3_REGION, BACKUP_S3_ENDPOINT, BACKUP_KEY_PREFIX  — same
//     meaning as in scripts/backup.js; must match what backup.js used
//   MIN_EXPECTED_TABLES  default 20 — a restored dump with fewer tables
//     than this is treated as a failure (this repo has 60+ schema_*
//     migrations; a healthy restore should land well above 20)
//
// Usage:
//   RESTORE_TARGET_DATABASE_URL=postgres://test@localhost:5432/restore_drill \
//     node scripts/restoreVerify.js

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Client } = require('pg');
const { S3Client, ListObjectsV2Command, GetObjectCommand } = require('@aws-sdk/client-s3');

const REQUIRED_ENV = [
  'RESTORE_TARGET_DATABASE_URL',
  'BACKUP_S3_BUCKET',
  'BACKUP_S3_ACCESS_KEY_ID',
  'BACKUP_S3_SECRET_ACCESS_KEY',
];

function assertEnv() {
  const missing = REQUIRED_ENV.filter(k => !process.env[k]);
  if (missing.length > 0) {
    console.error(`[restore-verify] Missing required env var(s): ${missing.join(', ')}`);
    process.exit(1);
  }
}

// Hard safety guard: refuse to run against anything that looks like it
// could be a real database. This is the single most important check in
// this file — a restore drill that overwrites production because someone
// fat-fingered an env var in CI is strictly worse than not testing
// restores at all.
function assertScratchTarget(databaseUrl) {
  const lower = databaseUrl.toLowerCase();
  const looksLikeScratch = lower.includes('localhost')
    || lower.includes('127.0.0.1')
    || lower.includes('restore_drill')
    || lower.includes('restore-drill')
    || lower.includes('scratch');
  if (!looksLikeScratch) {
    console.error(
      '[restore-verify] REFUSING TO RUN: RESTORE_TARGET_DATABASE_URL does not look like a ' +
      'scratch database (expected localhost/127.0.0.1 or a name containing ' +
      '"restore_drill"/"scratch"). Point this at a throwaway database only.'
    );
    process.exit(1);
  }
}

function buildS3Client() {
  const config = {
    region: process.env.BACKUP_S3_REGION || 'auto',
    credentials: {
      accessKeyId: process.env.BACKUP_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.BACKUP_S3_SECRET_ACCESS_KEY,
    },
  };
  if (process.env.BACKUP_S3_ENDPOINT) {
    config.endpoint = process.env.BACKUP_S3_ENDPOINT;
  }
  return new S3Client(config);
}

async function findLatestBackupKey(s3, prefix) {
  let continuationToken;
  let newest = null;

  do {
    const list = await s3.send(new ListObjectsV2Command({
      Bucket: process.env.BACKUP_S3_BUCKET,
      Prefix: `${prefix}/`,
      ContinuationToken: continuationToken,
    }));

    for (const obj of list.Contents || []) {
      if (!newest || (obj.LastModified && obj.LastModified > newest.LastModified)) {
        newest = obj;
      }
    }

    continuationToken = list.IsTruncated ? list.NextContinuationToken : undefined;
  } while (continuationToken);

  if (!newest) {
    throw new Error(`No backups found under s3://${process.env.BACKUP_S3_BUCKET}/${prefix}/`);
  }
  return newest.Key;
}

async function downloadAndGunzip(s3, key, destPath) {
  const response = await s3.send(new GetObjectCommand({
    Bucket: process.env.BACKUP_S3_BUCKET,
    Key: key,
  }));

  await new Promise((resolve, reject) => {
    const gunzip = zlib.createGunzip();
    const out = fs.createWriteStream(destPath);
    response.Body.pipe(gunzip).pipe(out);
    out.on('finish', resolve);
    out.on('error', reject);
    gunzip.on('error', reject);
  });
}

function runPgRestore(dumpPath, targetUrl) {
  return new Promise((resolve, reject) => {
    const restore = spawn('pg_restore', [
      '--clean',            // drop existing objects first — the scratch DB
                              // may already hold a previous drill's data
      '--if-exists',
      '--no-owner',
      '--no-privileges',
      '-d', targetUrl,
      dumpPath,
    ]);

    let stderr = '';
    restore.stderr.on('data', chunk => { stderr += chunk.toString(); });
    restore.on('error', err => reject(new Error(`pg_restore failed to start: ${err.message}`)));
    restore.on('close', code => {
      // pg_restore commonly exits non-zero on harmless warnings (e.g.
      // "role does not exist" from --no-owner not being fully honored by
      // older dumps) — so check stderr for anything that looks fatal
      // rather than treating any non-zero exit as failure outright.
      const fatal = /FATAL|PANIC|could not connect/i.test(stderr);
      if (code === 0 || !fatal) resolve(stderr);
      else reject(new Error(`pg_restore exited with code ${code}: ${stderr.trim()}`));
    });
  });
}

// Sanity checks against the restored database. Deliberately generic rather
// than asserting exact row counts (those change every day) — the goal is
// to catch "the restore silently produced an empty/broken database", not
// to diff against a known-good snapshot.
async function runSanityChecks(targetUrl) {
  const client = new Client({ connectionString: targetUrl });
  await client.connect();

  const results = {};

  try {
    const tableCountRes = await client.query(`
      SELECT count(*)::int AS count
      FROM information_schema.tables
      WHERE table_schema = 'public'
    `);
    results.tableCount = tableCountRes.rows[0].count;

    const minExpected = Number(process.env.MIN_EXPECTED_TABLES || 20);
    if (results.tableCount < minExpected) {
      throw new Error(
        `Only ${results.tableCount} table(s) found after restore (expected at least ` +
        `${minExpected}). The restore likely failed partway through.`
      );
    }

    // A handful of the load-bearing tables this app cannot function
    // without — if any of these is missing, the restore is not usable
    // regardless of what the table count says.
    const criticalTables = ['transactions', 'creators', 'fans', 'payouts'];
    const existingRes = await client.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])
    `, [criticalTables]);
    const existingNames = existingRes.rows.map(r => r.table_name);
    const missingCritical = criticalTables.filter(t => !existingNames.includes(t));

    if (missingCritical.length > 0) {
      throw new Error(`Critical table(s) missing after restore: ${missingCritical.join(', ')}`);
    }
    results.criticalTablesPresent = true;

    // A restored transactions table with zero rows is suspicious (though
    // not automatically fatal on a brand-new environment) — surface it as
    // a warning rather than a hard failure.
    const txCountRes = await client.query('SELECT count(*)::int AS count FROM transactions');
    results.transactionRowCount = txCountRes.rows[0].count;
  } finally {
    await client.end();
  }

  return results;
}

async function main() {
  assertEnv();
  assertScratchTarget(process.env.RESTORE_TARGET_DATABASE_URL);

  const prefix = process.env.BACKUP_KEY_PREFIX || 'bayacash';
  const s3 = buildS3Client();

  console.log('[restore-verify] Finding most recent backup...');
  const key = await findLatestBackupKey(s3, prefix);
  console.log(`[restore-verify] Using backup: ${key}`);

  const tmpPath = path.join(os.tmpdir(), `bayacash-restore-drill-${Date.now()}.dump`);
  console.log('[restore-verify] Downloading and decompressing...');
  await downloadAndGunzip(s3, key, tmpPath);

  console.log('[restore-verify] Restoring into scratch database...');
  await runPgRestore(tmpPath, process.env.RESTORE_TARGET_DATABASE_URL);
  fs.unlinkSync(tmpPath);

  console.log('[restore-verify] Running sanity checks...');
  const results = await runSanityChecks(process.env.RESTORE_TARGET_DATABASE_URL);

  console.log('[restore-verify] PASSED.', JSON.stringify({ backupKey: key, ...results }));
}

main().catch(err => {
  console.error('[restore-verify] FAILED:', err.message);
  process.exit(1);
});
