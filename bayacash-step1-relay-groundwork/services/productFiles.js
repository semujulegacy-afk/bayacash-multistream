// services/productFiles.js
//
// Storage layer for digital products (music/beats + digital merch) — see
// schema_digital_products_migration.sql. Follows the same "S3-compatible,
// provider-agnostic" approach as scripts/backup.js (works against AWS S3,
// Cloudflare R2, Backblaze B2, etc. via PRODUCT_S3_ENDPOINT).
//
// SECURITY MODEL: the bucket is private. The full product file is NEVER
// public — a fan only ever gets a short-lived presigned GET URL, and only
// after routes/webhooks.js confirms their purchase was actually paid for
// (see services/digitalProducts.js issueDownloadUrl()). The one exception
// is the preview clip (MUSIC's 15-20s audio sample, VIDEO's short teaser
// clip), which is deliberately public — it's the free sample fans use to
// decide whether to buy — and lives at a separate, non-guessable key from
// the full file.
//
// Required env vars:
//   PRODUCT_S3_BUCKET
//   PRODUCT_S3_ACCESS_KEY_ID
//   PRODUCT_S3_SECRET_ACCESS_KEY
// Optional:
//   PRODUCT_S3_REGION     default 'auto' (R2-friendly; set a real AWS
//                          region for AWS S3)
//   PRODUCT_S3_ENDPOINT    set for R2/B2/MinIO; omit for AWS S3
//   PRODUCT_S3_PUBLIC_BASE_URL  base URL previews are served from when the
//                          bucket/CDN is public-read for the preview
//                          prefix (e.g. a CloudFront/R2 public domain).
//                          Falls back to a presigned GET (7-day expiry)
//                          when unset, so this works out of the box even
//                          without a CDN in front of the bucket.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const BUCKET = process.env.PRODUCT_S3_BUCKET;

// Max sizes — generous enough for a full lossless track, a merch zip, or a
// full-length video, small enough that a single upload can't quietly
// exhaust disk/bandwidth. Enforced in routes/products.js before this
// module is even called.
const MAX_MUSIC_BYTES = 200 * 1024 * 1024;   // 200MB
const MAX_MERCH_BYTES = 500 * 1024 * 1024;   // 500MB
const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;  // 1GB
const MAX_COVER_BYTES = 8 * 1024 * 1024;    // 8MB — cover art, not the product file itself
const COVER_CONTENT_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function s3Client() {
  if (!BUCKET || !process.env.PRODUCT_S3_ACCESS_KEY_ID || !process.env.PRODUCT_S3_SECRET_ACCESS_KEY) {
    const err = new Error('Digital product storage is not configured (missing PRODUCT_S3_* env vars).');
    err.isStorageNotConfigured = true;
    throw err;
  }
  return new S3Client({
    region: process.env.PRODUCT_S3_REGION || 'auto',
    endpoint: process.env.PRODUCT_S3_ENDPOINT || undefined,
    credentials: {
      accessKeyId: process.env.PRODUCT_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.PRODUCT_S3_SECRET_ACCESS_KEY,
    },
  });
}

function keyFor(creatorUsername, productId, kind, ext) {
  // kind is 'full', 'preview', or 'cover'. Preview/cover keys live under a
  // distinct prefix so a bucket policy / CDN rule can make just that
  // prefix public-read without exposing full files (see
  // PRODUCT_S3_PUBLIC_BASE_URL above) — a bulk "make /previews and /covers
  // public" rule can never accidentally cover /files.
  const prefix = kind === 'preview' ? 'previews' : kind === 'cover' ? 'covers' : 'files';
  const rand = crypto.randomBytes(8).toString('hex');
  return `${prefix}/${creatorUsername}/${productId}/${rand}${ext}`;
}

/**
 * Uploads a full product file (buffer already validated for size/type by
 * the route handler) to S3. Returns the storage key — callers persist this
 * on the digital_products row (services/db.js attachDigitalProductFile),
 * never the raw bytes.
 */
async function uploadFile({ creatorUsername, productId, buffer, fileName, contentType }) {
  const client = s3Client();
  const ext = path.extname(fileName || '') || '';
  const key = keyFor(creatorUsername, productId, 'full', ext);

  await client.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    Body: buffer,
    ContentType: contentType || 'application/octet-stream',
    // Private by default — never ACL: 'public-read'. Full files are only
    // ever reachable via a presigned URL issued post-purchase.
  }));

  return { key, sizeBytes: buffer.length };
}

/**
 * Uploads the creator-supplied cover image for a product — the actual
 * artwork/photo that shows on the storefront, checkout, and both
 * overlays (live widget and the ?download=png twin). This is the fix for
 * "products must not show as generic symbols": every product created
 * through the dashboard now carries a real uploaded image here, so the
 * ♪ / 🛍️ glyph in the overlay renderers only ever fires as a last-resort
 * fallback (a since-deleted or unreachable image), never as the default.
 * Deliberately public (ACL public-read where the bucket/CDN supports it,
 * same PRODUCT_S3_PUBLIC_BASE_URL convention as the MUSIC preview clip)
 * since cover art is meant to be visible everywhere without auth.
 */
async function uploadCoverImage({ creatorUsername, productId, buffer, fileName, contentType }) {
  if (!COVER_CONTENT_TYPES.has(contentType)) {
    const err = new Error('Cover image must be a JPEG, PNG, or WebP file.');
    err.isInvalidCoverType = true;
    throw err;
  }

  const client = s3Client();
  const ext = path.extname(fileName || '') || '.jpg';
  const key = keyFor(creatorUsername, productId, 'cover', ext);

  await client.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    Body: buffer,
    ContentType: contentType,
    ACL: process.env.PRODUCT_S3_PUBLIC_BASE_URL ? 'public-read' : undefined,
  }));

  const url = process.env.PRODUCT_S3_PUBLIC_BASE_URL
    ? `${process.env.PRODUCT_S3_PUBLIC_BASE_URL.replace(/\/$/, '')}/${key}`
    : await getSignedUrl(client, new GetObjectCommand({ Bucket: BUCKET, Key: key }), { expiresIn: 7 * 24 * 3600 });

  return { key, url };
}

/**
 * Writes a Buffer to a scratch temp file, runs ffmpeg to cut a 15-20s clip
 * starting a few seconds in (skips dead air/silence at the very start of a
 * lot of beats), re-encodes to a small constant-bitrate MP3 so the preview
 * is cheap to stream and can't be trivially re-assembled into the full
 * track, then uploads that clip publicly (or presigned, see
 * PRODUCT_S3_PUBLIC_BASE_URL) as the product's preview.
 *
 * @param {number} durationSeconds  15-20, validated by the caller
 * @returns {Promise<{ key: string, durationSeconds: number }>}
 */
async function generateAndUploadPreview({ creatorUsername, productId, buffer, fileName, durationSeconds = 18 }) {
  const clamped = Math.max(15, Math.min(20, durationSeconds));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bayacash-preview-'));
  const srcPath = path.join(tmpDir, `src${path.extname(fileName || '') || '.audio'}`);
  const outPath = path.join(tmpDir, 'preview.mp3');

  try {
    fs.writeFileSync(srcPath, buffer);

    // Start 5s in when the track is long enough to afford it (most beats
    // open with a tag drop or a beat-in — the good part usually starts a
    // few seconds later), fall back to the very start for short files.
    const probeSeconds = await ffprobeDuration(srcPath).catch(() => null);
    const startAt = probeSeconds && probeSeconds > clamped + 8 ? 5 : 0;

    await runFfmpeg([
      '-y', '-ss', String(startAt), '-i', srcPath,
      '-t', String(clamped),
      '-vn', '-acodec', 'libmp3lame', '-b:a', '128k', '-ar', '44100',
      outPath,
    ]);

    const previewBuffer = fs.readFileSync(outPath);
    const client = s3Client();
    const key = keyFor(creatorUsername, productId, 'preview', '.mp3');

    await client.send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: previewBuffer,
      ContentType: 'audio/mpeg',
      // Preview is the ONE intentionally public artifact — this is the
      // free sample, not the product itself. If the bucket/CDN in front
      // isn't configured for public-read on the previews/ prefix, callers
      // fall back to a long-lived presigned URL (getPreviewUrl below), so
      // this still works without extra infra setup.
      ACL: process.env.PRODUCT_S3_PUBLIC_BASE_URL ? 'public-read' : undefined,
    }));

    return { key, durationSeconds: clamped };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Same idea as generateAndUploadPreview above, but for VIDEO products: cuts
 * a short public teaser clip instead of shipping the full video for free.
 * Re-encoded at a small size (downscaled + heavily compressed) so the clip
 * is cheap to stream and isn't a usable substitute for the purchased file
 * — just enough for a fan to see what they'd be buying.
 *
 * @param {number} durationSeconds  5-20, validated by the caller
 * @returns {Promise<{ key: string, durationSeconds: number }>}
 */
async function generateAndUploadVideoPreview({ creatorUsername, productId, buffer, fileName, durationSeconds = 15 }) {
  const clamped = Math.max(5, Math.min(20, durationSeconds));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bayacash-video-preview-'));
  const srcPath = path.join(tmpDir, `src${path.extname(fileName || '') || '.video'}`);
  const outPath = path.join(tmpDir, 'preview.mp4');

  try {
    fs.writeFileSync(srcPath, buffer);

    // Start a couple seconds in when the video is long enough to afford it
    // (skips a black frame / intro card a lot of clips open on), fall back
    // to the very start for short files.
    const probeSeconds = await ffprobeDuration(srcPath).catch(() => null);
    const startAt = probeSeconds && probeSeconds > clamped + 5 ? 2 : 0;

    await runFfmpeg([
      '-y', '-ss', String(startAt), '-i', srcPath,
      '-t', String(clamped),
      '-vf', 'scale=480:-2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30',
      '-c:a', 'aac', '-b:a', '96k',
      '-movflags', '+faststart',
      outPath,
    ]);

    const previewBuffer = fs.readFileSync(outPath);
    const client = s3Client();
    const key = keyFor(creatorUsername, productId, 'preview', '.mp4');

    await client.send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: previewBuffer,
      ContentType: 'video/mp4',
      // Preview is the ONE intentionally public artifact — this is the
      // free sample, not the product itself. Same public/presigned
      // fallback as the MUSIC preview (see getPreviewUrl below).
      ACL: process.env.PRODUCT_S3_PUBLIC_BASE_URL ? 'public-read' : undefined,
    }));

    return { key, durationSeconds: clamped };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-500)}`));
    });
  });
}

function ffprobeDuration(filePath) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', filePath,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    proc.stdout.on('data', d => { out += d.toString(); });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code === 0) resolve(parseFloat(out.trim()));
      else reject(new Error('ffprobe failed'));
    });
  });
}

/** Public (or long-lived presigned) URL for a preview clip — safe to embed on store.html / the overlay without auth. */
async function getPreviewUrl(previewKey) {
  if (!previewKey) return null;
  if (process.env.PRODUCT_S3_PUBLIC_BASE_URL) {
    return `${process.env.PRODUCT_S3_PUBLIC_BASE_URL.replace(/\/$/, '')}/${previewKey}`;
  }
  const client = s3Client();
  return getSignedUrl(client, new GetObjectCommand({ Bucket: BUCKET, Key: previewKey }), { expiresIn: 7 * 24 * 3600 });
}

/**
 * Short-lived presigned download URL for the FULL file — only ever called
 * by services/digitalProducts.js after a purchase is verified credited.
 * 1-hour expiry: long enough for a fan to click a download link from an
 * email/notification, short enough that a leaked link goes stale fast.
 */
async function getDownloadUrl(fileKey) {
  const client = s3Client();
  return getSignedUrl(client, new GetObjectCommand({ Bucket: BUCKET, Key: fileKey }), { expiresIn: 3600 });
}

async function deleteFile(key) {
  if (!key) return;
  const client = s3Client();
  await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key })).catch(err => {
    console.error(`[productFiles] Failed to delete ${key}:`, err.message);
  });
}

module.exports = {
  MAX_MUSIC_BYTES,
  MAX_MERCH_BYTES,
  MAX_VIDEO_BYTES,
  MAX_COVER_BYTES,
  uploadFile,
  uploadCoverImage,
  generateAndUploadPreview,
  generateAndUploadVideoPreview,
  getPreviewUrl,
  getDownloadUrl,
  deleteFile,
};
