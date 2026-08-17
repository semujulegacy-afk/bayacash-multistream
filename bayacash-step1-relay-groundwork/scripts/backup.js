// scripts/backup.js
//
// Nightly (or however often it's scheduled) database backup: pg_dump the
// database DATABASE_URL points at, gzip the result, upload it to an
// S3-compatible bucket, then prune backups older than BACKUP_RETENTION_DAYS.
//
// This is deliberately provider-agnostic — "S3-compatible" covers AWS S3,
// Cloudflare R2, Backblaze B2, and Railway's own object storage add-ons —
// so switching providers later is a config change (BACKUP_S3_ENDPOINT), not
// a code change.
//
// Required env vars (all fail loudly if missing — a backup job that quietly
// no-ops is worse than one that doesn't run at all):
//   DATABASE_URL              same connection string the app uses
//   BACKUP_S3_BUCKET          target bucket name
//   BACKUP_S3_ACCESS_KEY_ID
//   BACKUP_S3_SECRET_ACCESS_KEY
// Optional:
//   BACKUP_S3_REGION          default 'auto' (works for R2; set a real
//                              region for AWS S3)
//   BACKUP_S3_ENDPOINT        set for R2/B2/MinIO; omit for AWS S3
//   BACKUP_RETENTION_DAYS     default 30 — backups older than this are
//                              deleted from the bucket after a successful
//                              upload (never before, so a failed upload
//                              never leaves you with zero copies)
//   BACKUP_KEY_PREFIX         default 'bayacash' — S3 key prefix, so this
//                              bucket can be shared with other backup jobs
//
// Usage:
//   node scripts/backup.js
//
// Requires the `pg_dump` binary on PATH (same major version as the target
// Postgres, or newer — see https://www.postgresql.org/docs/current/app-pgdump.html).
// On the GitHub Actions runner this is installed via `apt-get install
// postgresql-client` in .github/workflows/backup.yml before this script runs.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
} = require('@aws-sdk/client-s3');

const REQUIRED_ENV = [
  'DATABASE_URL',
  'BACKUP_S3_BUCKET',
  'BACKUP_S3_ACCESS_KEY_ID',
  'BACKUP_S3_SECRET_ACCESS_KEY',
];

function assertEnv() {
  const missing = REQUIRED_ENV.filter(k => !process.env[k]);
  if (missing.length > 0) {
    console.error(`[backup] Missing required env var(s): ${missing.join(', ')}`);
    process.exit(1);
  }
}

// Runs `pg_dump` in the custom (-Fc) format rather than plain SQL — it's
// compressed, supports parallel restore (`pg_restore -j`), and lets us
// restore a single table without replaying the whole dump, none of which
// plain-SQL dumps give us. Piped directly to gzip on top for an extra
// layer, since -Fc's own compression is modest by default.
function runPgDump(outputPath) {
  return new Promise((resolve, reject) => {
    const dump = spawn('pg_dump', [
      process.env.DATABASE_URL,
      '-Fc',                 // custom format — compressed, restorable with pg_restore
      '--no-owner',          // don't hardcode the source DB's role names into the dump
      '--no-privileges',     // same reasoning — GRANT/REVOKE statements from the
                              // source cluster are almost never valid on a restore target
    ]);

    const gzip = zlib.createGzip({ level: 9 });
    const out = fs.createWriteStream(outputPath);

    let stderr = '';
    dump.stderr.on('data', chunk => { stderr += chunk.toString(); });

    dump.stdout.pipe(gzip).pipe(out);

    dump.on('error', err => reject(new Error(`pg_dump failed to start: ${err.message}. Is postgresql-client installed?`)));

    out.on('finish', () => {
      // pg_dump's own exit code is the real signal — a partial dump can
      // still flush bytes to disk before erroring.
      dump.on('close', code => {
        if (code === 0) resolve();
        else reject(new Error(`pg_dump exited with code ${code}: ${stderr.trim()}`));
      });
    });

    out.on('error', reject);
  });
}

function buildS3Client() {
  const config = {
    region: process.env.BACKUP_S3_REGION || 'auto',
    credentials: {
      accessKeyId: process.env.BACKUP_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.BACKUP_S3_SECRET_ACCESS_KEY,
    },
  };
  // Only set a custom endpoint for R2/B2/MinIO — leaving this unset lets
  // the SDK build the standard *.s3.amazonaws.com endpoint for real AWS S3.
  if (process.env.BACKUP_S3_ENDPOINT) {
    config.endpoint = process.env.BACKUP_S3_ENDPOINT;
  }
  return new S3Client(config);
}

function buildKey(prefix, timestamp) {
  // YYYY/MM/DD path segments so the bucket stays browsable by month/day
  // instead of one flat directory of thousands of objects after a year.
  const [datePart] = timestamp.split('T');
  const [year, month, day] = datePart.split('-');
  return `${prefix}/${year}/${month}/${day}/bayacash-${timestamp.replace(/[:.]/g, '-')}.dump.gz`;
}

async function uploadBackup(s3, localPath, key) {
  const body = fs.createReadStream(localPath);
  const stats = fs.statSync(localPath);
  await s3.send(new PutObjectCommand({
    Bucket: process.env.BACKUP_S3_BUCKET,
    Key: key,
    Body: body,
    ContentLength: stats.size,
    // Backups contain every fan/creator PII field (see services/db.js
    // exportCreatorData/exportFanData for the exact scope) — always
    // encrypt at rest. SSE-S3 works against AWS S3 and R2; drop this
    // field if your provider doesn't support the header.
    ServerSideEncryption: process.env.BACKUP_S3_SSE === 'none' ? undefined : 'AES256',
  }));
}

// Deletes objects under the given prefix older than BACKUP_RETENTION_DAYS.
// Runs AFTER a successful upload, never before — so a failed backup run
// never leaves the bucket with fewer restore points than it started with.
async function pruneOldBackups(s3, prefix) {
  const retentionDays = Number(process.env.BACKUP_RETENTION_DAYS || 30);
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

  let continuationToken;
  let deletedCount = 0;

  do {
    const list = await s3.send(new ListObjectsV2Command({
      Bucket: process.env.BACKUP_S3_BUCKET,
      Prefix: `${prefix}/`,
      ContinuationToken: continuationToken,
    }));

    const stale = (list.Contents || []).filter(obj => obj.LastModified && obj.LastModified.getTime() < cutoff);

    for (const obj of stale) {
      await s3.send(new DeleteObjectCommand({
        Bucket: process.env.BACKUP_S3_BUCKET,
        Key: obj.Key,
      }));
      deletedCount += 1;
    }

    continuationToken = list.IsTruncated ? list.NextContinuationToken : undefined;
  } while (continuationToken);

  return { retentionDays, deletedCount };
}

async function main() {
  assertEnv();

  const prefix = process.env.BACKUP_KEY_PREFIX || 'bayacash';
  const timestamp = new Date().toISOString();
  const tmpPath = path.join(os.tmpdir(), `bayacash-backup-${Date.now()}.dump.gz`);

  console.log('[backup] Starting pg_dump...');
  await runPgDump(tmpPath);

  const sizeMb = (fs.statSync(tmpPath).size / (1024 * 1024)).toFixed(2);
  console.log(`[backup] Dump complete: ${sizeMb} MB (gzip'd, custom format)`);

  const s3 = buildS3Client();
  const key = buildKey(prefix, timestamp);

  console.log(`[backup] Uploading to s3://${process.env.BACKUP_S3_BUCKET}/${key}...`);
  await uploadBackup(s3, tmpPath, key);
  console.log('[backup] Upload complete.');

  fs.unlinkSync(tmpPath);

  const { retentionDays, deletedCount } = await pruneOldBackups(s3, prefix);
  console.log(`[backup] Pruned ${deletedCount} backup(s) older than ${retentionDays} days.`);

  console.log(`[backup] Done. Latest restore point: ${key}`);
}

main().catch(err => {
  console.error('[backup] FAILED:', err.message);
  // A non-zero exit here is what should page someone — see
  // .github/workflows/backup.yml, which alerts Slack on job failure.
  process.exit(1);
});
