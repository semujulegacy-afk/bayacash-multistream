// scripts/subscribeDojahWebhook.js
//
// One-time (idempotent — safe to re-run) ops step: tells Dojah where to
// send eKYC widget verification results. Without this, POST /api/webhooks/
// dojah (routes/webhooks.js) sits ready but Dojah never calls it — every
// widget submission would then depend entirely on the creator-side polling
// fallback (GET /api/payouts/kyc/widget/status) instead of getting an
// immediate push notification.
//
// Docs (confirmed live against docs.dojah.io while building this):
//   https://docs.dojah.io/docs/technical-reference/subscribe-to-service
//
//   POST {{baseUrl}}/api/v1/webhook/subscribe
//   Headers: AppId, Authorization (private secret key)
//   Body:    { webhook: "<callback url>", service: "kyc_widget" }
//   Response on success: { "entity": "Webhook added successfully" }
//
// This can also be done from the Dojah dashboard (Integrations > Webhooks)
// instead of running this script — either is fine, this just makes it
// repeatable/scriptable (e.g. re-running it after rotating domains, or as
// part of a deploy checklist).
//
// Usage:
//   DOJAH_APP_ID=... DOJAH_SECRET_KEY=... DOJAH_ENV=production \
//     WEBHOOK_BASE_URL=https://api.bayacash.com \
//     node scripts/subscribeDojahWebhook.js
//
// WEBHOOK_BASE_URL should be Bayacash's own publicly reachable base URL
// (no trailing slash) — the script appends /api/webhooks/dojah itself, so
// it always points at exactly the route routes/webhooks.js actually
// registers, and can't drift out of sync with a hand-typed URL.

require('dotenv').config();

const dojah = require('../services/providers/dojah');
const axios = require('../services/httpClient');

async function main() {
  if (!dojah.isConfigured()) {
    console.error('DOJAH_APP_ID / DOJAH_SECRET_KEY are not set — nothing to subscribe with. Aborting.');
    process.exit(1);
  }

  const base = (process.env.WEBHOOK_BASE_URL || '').replace(/\/+$/, '');
  if (!base) {
    console.error('WEBHOOK_BASE_URL is not set (e.g. https://api.bayacash.com). Aborting.');
    process.exit(1);
  }
  if (!/^https:\/\//.test(base)) {
    // Dojah's signed webhook payload carries real KYC data — refuse to
    // register a plaintext http:// URL by accident.
    console.error(`WEBHOOK_BASE_URL must be https:// — got "${base}". Aborting.`);
    process.exit(1);
  }

  const webhookUrl = `${base}/api/webhooks/dojah`;
  const env = process.env.DOJAH_ENV === 'production' ? 'production' : 'sandbox';

  console.log(`Subscribing ${webhookUrl} to Dojah's "kyc_widget" webhook service (${env})...`);

  try {
    const response = await axios.post(
      `${dojah.baseUrl()}/api/v1/webhook/subscribe`,
      { webhook: webhookUrl, service: 'kyc_widget' },
      { headers: dojah.authHeaders(), timeout: 15000 }
    );
    console.log('Success:', response.data?.entity || response.data);
    console.log('\nDojah will now POST eKYC widget results to:', webhookUrl);
    console.log('Verify it landed under Dojah dashboard > Integrations > Webhooks if you want to double-check.');
  } catch (err) {
    if (err.response) {
      console.error(`Dojah rejected the subscription (HTTP ${err.response.status}):`, err.response.data);
    } else {
      console.error('Could not reach Dojah:', err.message);
    }
    process.exit(1);
  }
}

main();
