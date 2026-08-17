// services/notifier.js
//
// BayaCash Notification & Receipt Dispatcher.
//
// Email (fan receipts + creator alerts) — via SendGrid.
// Internal alerts — via Slack webhook.
//
// ENV VARS:
//   SENDGRID_API_KEY   — enables email; if absent, logs to console only (dev)
//   SENDGRID_FROM      — verified sender address (e.g. receipts@bayacash.app)
//                        required when SENDGRID_API_KEY is set
//   SLACK_WEBHOOK_URL  — optional; fires for every creator credit regardless
//                        of whether email is configured

// Shared axios instance with a 15s timeout, same as every payment provider
// module — a hung Slack webhook call must never block a tip-credit or
// payout-failure notification indefinitely (see services/httpClient.js).
const axios = require('./httpClient');

// Lazy-load @sendgrid/mail only when actually needed — avoids a hard startup
// crash if the package isn't installed in a dev environment where email isn't
// configured. In production, SENDGRID_API_KEY must be set AND the package
// must be installed (`npm install @sendgrid/mail`).
let _sgMail = null;
function getSgMail() {
  if (_sgMail) return _sgMail;
  try {
    _sgMail = require('@sendgrid/mail');
    _sgMail.setApiKey(process.env.SENDGRID_API_KEY);
    return _sgMail;
  } catch (err) {
    throw new Error(
      '[notifier] @sendgrid/mail is not installed. ' +
      'Run: npm install @sendgrid/mail\n' + err.message
    );
  }
}

const FROM_EMAIL = () => process.env.SENDGRID_FROM || 'receipts@bayacash.app';

// ── Fan receipt ───────────────────────────────────────────────────────────────

/**
 * Sends a payment receipt to the fan after their tip is confirmed.
 * Silently skips if payerEmail is not provided (it's optional at checkout).
 *
 * @param {object} params
 * @param {string} [params.payerEmail]
 * @param {string} params.totalCharged   — what the fan actually paid (tip + fee)
 * @param {string} params.tipAmount      — the tip itself
 * @param {string} params.networkFee     — provider fee the fan covered
 * @param {string} params.currency
 * @param {string} params.creatorUsername
 * @param {string} params.txId
 */
async function sendFanReceipt({ payerEmail, totalCharged, tipAmount, networkFee, currency, creatorUsername, txId, productName, downloadUrl, shippingAddress, deliveryPin }) {
  if (!payerEmail) return;

  const cur  = (currency || '').toUpperCase();
  // shippingAddress is only ever set for a PHYSICAL product purchase (see
  // routes/webhooks.js creditCreatorIfNeeded) — downloadUrl is always null
  // in that case, so these two branches are mutually exclusive.
  const shippingLines = shippingAddress ? [
    '',
    `Shipping to    : ${shippingAddress.fullName}`,
    `                 ${shippingAddress.line1}${shippingAddress.line2 ? `, ${shippingAddress.line2}` : ''}`,
    `                 ${shippingAddress.city}${shippingAddress.state ? `, ${shippingAddress.state}` : ''} ${shippingAddress.postalCode}, ${shippingAddress.country}`,
    // Contactless proof-of-delivery PIN (Jumia-style) — see
    // schema_delivery_pin_migration.sql. This email is the fan's PRIMARY
    // way of learning it; give this out ONLY once the package is
    // physically in hand, never before, or it can't prove anything.
    ...(deliveryPin ? ['', `Delivery PIN   : ${deliveryPin}`, `Keep this private — only give it to the creator or rider once your package is actually in your hands. That's what marks this order "delivered".`] : []),
    '',
    `@${creatorUsername} ships this themselves — you'll get another email with tracking info once it's on its way.`,
  ] : [];

  const text = [
    '==================================================',
    'BAYACASH SECURE PAYMENT RECEIPT',
    '==================================================',
    `Transaction ID : ${txId}`,
    `Status         : Confirmed`,
    '',
    productName
      ? `You purchased "${productName}" from @${creatorUsername}!`
      : `You supported @${creatorUsername} with a tip!`,
    '',
    `Tip amount     : ${tipAmount} ${cur}`,
    `Processing fee : ${networkFee} ${cur}`,
    `Total charged  : ${totalCharged} ${cur}`,
    ...(downloadUrl ? ['', `Download link  : ${downloadUrl}`, '(also available anytime under "My purchases")'] : []),
    ...shippingLines,
    '',
    'Thank you for empowering independent global creators.',
    '==================================================',
  ].join('\n');

  if (process.env.SENDGRID_API_KEY) {
    try {
      await getSgMail().send({
        to:      payerEmail,
        from:    FROM_EMAIL(),
        subject: productName
          ? `Your BayaCash purchase from @${creatorUsername} — confirmed`
          : `Your BayaCash tip to @${creatorUsername} — confirmed`,
        text,
      });
      console.log(`[notifier] Fan receipt sent via SendGrid to: ${payerEmail} (tx: ${txId})`);
    } catch (err) {
      // Email failure never blocks the tip credit — log and move on
      console.error(`[notifier] SendGrid fan receipt failed for ${txId}:`, err.response?.body || err.message);
    }
  } else {
    console.log(`[notifier/dev] Fan receipt (no SendGrid key):\n${text}`);
  }
}

// ── Creator alert ─────────────────────────────────────────────────────────────

/**
 * Notifies a creator when a tip settles into their balance.
 * Also fires a Slack alert if SLACK_WEBHOOK_URL is set.
 *
 * @param {object} params
 * @param {string} params.creatorUsername
 * @param {string} [params.creatorEmail]
 * @param {string} params.creatorReceives — net amount credited (fiat or crypto)
 * @param {string} params.currency        — ISO currency or coin slug
 * @param {string} params.txId
 * @param {string} params.newBalance      — fiat balance after credit (unchanged for crypto)
 * @param {boolean} params.held           — true = card rail, funds held
 * @param {string|null} params.holdReleaseAt
 */
async function sendCreatorAlert({ creatorUsername, creatorEmail, creatorReceives, currency, txId, newBalance, held, holdReleaseAt }) {
  const cur = (currency || '').toUpperCase();

  const holdNote = held && holdReleaseAt
    ? `\nThis tip was paid by card, so it's held for 15 days (releases ${new Date(holdReleaseAt).toLocaleDateString()}) ` +
      `before it's withdrawable — standard chargeback protection. ` +
      `Mobile money, Pix, and e-wallet tips settle instantly.`
    : '';

  const text = [
    '==================================================',
    'BAYACASH: YOU RECEIVED A TIP!',
    '==================================================',
    `Transaction : ${txId}`,
    '',
    'A fan just supported you!',
    `${held ? 'Held pending release' : 'Added to your balance'} : +${creatorReceives} ${cur}`,
    `${held ? 'Held balance' : 'New balance'}               : ${newBalance} ${cur}${holdNote}`,
    '',
    'Log in to your BayaCash dashboard to withdraw.',
    '==================================================',
  ].join('\n');

  // ── Slack alert — fires regardless of creator email ──────────────────────
  if (process.env.SLACK_WEBHOOK_URL) {
    try {
      await axios.post(process.env.SLACK_WEBHOOK_URL, {
        text: `🎉 @${creatorUsername} received +${creatorReceives} ${cur} (tx: ${txId})`,
      });
    } catch (err) {
      console.error('[notifier] Slack alert failed:', err.message);
    }
  }

  // ── Email alert — only if creator has an email on file ───────────────────
  if (!creatorEmail) {
    console.log(`[notifier] @${creatorUsername} has no email — skipping email alert (tx: ${txId})`);
    return;
  }

  if (process.env.SENDGRID_API_KEY) {
    try {
      await getSgMail().send({
        to:      creatorEmail,
        from:    FROM_EMAIL(),
        subject: `You received a tip of ${creatorReceives} ${cur}!`,
        text,
      });
      console.log(`[notifier] Creator alert sent via SendGrid to: ${creatorEmail} (tx: ${txId})`);
    } catch (err) {
      console.error(`[notifier] SendGrid creator alert failed for ${txId}:`, err.response?.body || err.message);
    }
  } else {
    console.log(`[notifier/dev] Creator alert (no SendGrid key):\n${text}`);
  }
}

// ── Payout failure alert — creator is told when their withdrawal fails ────────

/**
 * Notifies a creator that their payout/withdrawal failed and their balance
 * has been restored. Called from routes/webhooks.js PawaPay payout handler
 * and from routes/payouts.js crypto-withdraw error path.
 *
 * @param {object} params
 * @param {string} params.creatorUsername
 * @param {string} [params.creatorEmail]
 * @param {string} params.amount       — the withdrawal amount that failed
 * @param {string} params.currency     — ISO currency or coin slug
 * @param {string} params.txId         — withdrawal transaction ID
 * @param {string} params.reason       — failure reason from provider (may be generic)
 */
async function sendPayoutFailureAlert({ creatorUsername, creatorEmail, amount, currency, txId, reason }) {
  const cur = (currency || '').toUpperCase();

  const text = [
    '==================================================',
    'BAYACASH: PAYOUT FAILED — ACTION REQUIRED',
    '==================================================',
    `Transaction : ${txId}`,
    '',
    `Your withdrawal of ${amount} ${cur} could not be completed.`,
    `Reason      : ${reason || 'Provider error — please contact support.'}`,
    '',
    'Your balance has been restored. Please log in to your dashboard,',
    'check your payout details are correct, and try again.',
    '',
    'If the problem persists, contact BayaCash support with your',
    `transaction ID: ${txId}`,
    '==================================================',
  ].join('\n');

  if (process.env.SLACK_WEBHOOK_URL) {
    try {
      await axios.post(process.env.SLACK_WEBHOOK_URL, {
        text: `⚠️ Payout FAILED for @${creatorUsername} — ${amount} ${cur} (tx: ${txId}) — ${reason || 'unknown reason'}`,
      });
    } catch (err) {
      console.error('[notifier] Slack payout failure alert failed:', err.message);
    }
  }

  if (!creatorEmail) {
    console.warn(`[notifier] @${creatorUsername} payout failed (tx: ${txId}) — no email on file to notify them`);
    return;
  }

  if (process.env.SENDGRID_API_KEY) {
    try {
      await getSgMail().send({
        to:      creatorEmail,
        from:    FROM_EMAIL(),
        subject: `Action required: your BayaCash withdrawal of ${amount} ${cur} failed`,
        text,
      });
      console.log(`[notifier] Payout failure alert sent to: ${creatorEmail} (tx: ${txId})`);
    } catch (err) {
      console.error(`[notifier] SendGrid payout failure alert failed for ${txId}:`, err.response?.body || err.message);
    }
  } else {
    console.log(`[notifier/dev] Payout failure alert (no SendGrid key):\n${text}`);
  }
}

// ── Subscription payment failed — fan is told their card/renewal failed ───────

/**
 * Notifies a fan that their recurring tip subscription's renewal payment
 * failed. Called from routes/webhooks.js on Stripe's invoice.payment_failed —
 * previously this event only fired an internal sendOpsAlert, leaving the fan
 * with no idea anything was wrong until Stripe's Smart Retries exhausted and
 * the subscription silently cancelled out from under them.
 *
 * @param {object} params
 * @param {string} params.fanEmail
 * @param {string} params.creatorUsername
 * @param {string} params.amount        — the charge amount that failed
 * @param {string} params.currency      — ISO currency
 * @param {number|null} params.nextRetryAt — Stripe's next Smart Retry attempt (unix seconds), or null if this was the final attempt
 */
async function sendSubscriptionPaymentFailedEmail({ fanEmail, creatorUsername, amount, currency, nextRetryAt }) {
  if (!fanEmail) return;

  const cur = (currency || '').toUpperCase();
  const retryNote = nextRetryAt
    ? `We'll automatically try again on ${new Date(nextRetryAt * 1000).toLocaleDateString()}.`
    : `We won't retry automatically — please update your card to keep your subscription active.`;

  const text = [
    '==================================================',
    'BAYACASH: YOUR SUBSCRIPTION PAYMENT FAILED',
    '==================================================',
    `Your recurring tip of ${amount} ${cur} to @${creatorUsername} could not be charged.`,
    '',
    retryNote,
    '',
    'To avoid losing your subscription, please check that your card is',
    'valid and has sufficient funds, or update your payment method.',
    '==================================================',
  ].join('\n');

  if (process.env.SENDGRID_API_KEY) {
    try {
      await getSgMail().send({
        to:      fanEmail,
        from:    FROM_EMAIL(),
        subject: `Action required: your subscription payment to @${creatorUsername} failed`,
        text,
      });
      console.log(`[notifier] Subscription payment-failed email sent to: ${fanEmail} (@${creatorUsername})`);
    } catch (err) {
      console.error(`[notifier] SendGrid subscription-failed email failed for ${fanEmail}:`, err.response?.body || err.message);
    }
  } else {
    console.log(`[notifier/dev] Subscription payment-failed email (no SendGrid key):\n${text}`);
  }
}

// ── Physical product shipping update ────────────────────────────────────────

/**
 * Sent when a creator marks a PHYSICAL order 'shipped' or 'delivered' via
 * PATCH /api/products/manage/orders/:purchaseId (routes/products.js). This
 * is the only tracking info a fan ever gets — BayaCash has no carrier
 * integration, so whatever the creator typed in by hand is what goes out
 * verbatim.
 *
 * @param {object} params
 * @param {string} params.payerEmail
 * @param {string} params.productTitle
 * @param {string} params.creatorUsername
 * @param {'shipped'|'delivered'} params.status
 * @param {string} [params.trackingCarrier]
 * @param {string} [params.trackingNumber]
 */
async function sendShippingUpdateEmail({ payerEmail, productTitle, creatorUsername, status, trackingCarrier, trackingNumber, customBody }) {
  if (!payerEmail) return;

  const headline = status === 'delivered'
    ? `Your order from @${creatorUsername} was marked delivered`
    : status === 'cancelled'
      ? `Your order from @${creatorUsername} was cancelled`
      : `Your order from @${creatorUsername} has shipped`;

  const trackingLines = trackingNumber ? [
    '',
    `Carrier        : ${trackingCarrier || 'Not specified'}`,
    `Tracking #     : ${trackingNumber}`,
  ] : [];

  const text = [
    '==================================================',
    'BAYACASH: SHIPPING UPDATE',
    '==================================================',
    headline,
    '',
    `Item           : ${productTitle}`,
    ...trackingLines,
    '',
    customBody || (status === 'delivered'
      ? 'If this item has not actually arrived, reach out to the creator directly.'
      : 'You can check on this order anytime under "My purchases".'),
    '==================================================',
  ].join('\n');

  if (process.env.SENDGRID_API_KEY) {
    try {
      await getSgMail().send({
        to:      payerEmail,
        from:    FROM_EMAIL(),
        subject: headline,
        text,
      });
      console.log(`[notifier] Shipping update (${status}) email sent to: ${payerEmail} (@${creatorUsername})`);
    } catch (err) {
      console.error(`[notifier] SendGrid shipping-update email failed for ${payerEmail}:`, err.response?.body || err.message);
    }
  } else {
    console.log(`[notifier/dev] Shipping update email (no SendGrid key):\n${text}`);
  }
}

// ── Weekly earnings digest ──────────────────────────────────────────────────

/**
 * Best-effort, non-critical — a scheduled summary, not a transactional
 * alert. Failing to send never blocks/retries; services/earningsDigest.js
 * just tries again next week's sweep. Silently no-ops (like every other
 * email in this file) if SENDGRID_API_KEY isn't set, just logging instead.
 */
async function sendWeeklyDigestEmail({ creatorEmail, creatorUsername, totalEarnings, tipCount, currency }) {
  const cur = (currency || '').toUpperCase();

  const text = [
    '==================================================',
    'BAYACASH: YOUR WEEK IN REVIEW',
    '==================================================',
    `Hi @${creatorUsername},`,
    '',
    `This past week you earned ${totalEarnings} ${cur} from ${tipCount} tip${tipCount === 1 ? '' : 's'}.`,
    '',
    'Log in to your dashboard to see the full breakdown, manage your',
    'payout schedule, or update your payout method.',
    '==================================================',
  ].join('\n');

  if (!creatorEmail) return;

  if (process.env.SENDGRID_API_KEY) {
    try {
      await getSgMail().send({
        to:      creatorEmail,
        from:    FROM_EMAIL(),
        subject: `Your BayaCash week in review: ${totalEarnings} ${cur} earned`,
        text,
      });
      console.log(`[notifier] Weekly digest sent to: ${creatorEmail}`);
    } catch (err) {
      console.error(`[notifier] SendGrid weekly digest failed for @${creatorUsername}:`, err.response?.body || err.message);
    }
  } else {
    console.log(`[notifier/dev] Weekly digest (no SendGrid key):\n${text}`);
  }
}

// ── Payout destination change OTP ─────────────────────────────────────────────

/**
 * Sends a one-time code to a creator who is CHANGING an already-configured
 * payout destination (see schema_payout_otp_migration.sql). Unlike the other
 * notifier functions, this one is on the critical path — if it throws, the
 * caller should treat the OTP request as failed, since a code the creator
 * never receives is a dead end, not a "best effort" notification like a
 * receipt or a balance alert.
 *
 * @param {string} creatorEmail
 * @param {string} creatorUsername
 * @param {string} code — plaintext 6-digit code, never persisted anywhere
 * @param {number} expiresInMinutes
 */
async function sendPayoutOtpEmail(creatorEmail, creatorUsername, code, expiresInMinutes) {
  const text = [
    '==================================================',
    'BAYACASH PAYOUT DESTINATION CHANGE',
    '==================================================',
    `Hi @${creatorUsername},`,
    '',
    `Someone requested to change where your BayaCash earnings get paid out.`,
    `Enter this code to confirm the change:`,
    '',
    `    ${code}`,
    '',
    `This code expires in ${expiresInMinutes} minutes.`,
    '',
    `If you didn't request this, ignore this email — your payout destination`,
    `will not change unless this code is entered.`,
    '==================================================',
  ].join('\n');

  if (process.env.SENDGRID_API_KEY) {
    await getSgMail().send({
      to:      creatorEmail,
      from:    FROM_EMAIL(),
      subject: 'Your BayaCash payout destination change code',
      text,
    });
    console.log(`[notifier] Payout OTP sent to: ${creatorEmail}`);
  } else {
    console.log(`[notifier/dev] Payout OTP (no SendGrid key):\n${text}`);
  }
}

// ── Admin password reset code ───────────────────────────────────────────────

/**
 * Sends a self-serve password-reset code to an admin (see
 * schema_admin_role_and_reset_migration.sql, POST /api/admin/auth/forgot-password).
 * Same shape as sendPayoutOtpEmail — a 6-digit code, single active code,
 * capped lifetime — just addressed to an admin instead of a creator.
 */
async function sendAdminPasswordResetEmail(adminEmail, adminUsername, code, expiresInMinutes) {
  const text = [
    '==================================================',
    'BAYACASH ADMIN PASSWORD RESET',
    '==================================================',
    `Hi @${adminUsername},`,
    '',
    `Someone requested a password reset for this admin account.`,
    `Enter this code to set a new password:`,
    '',
    `    ${code}`,
    '',
    `This code expires in ${expiresInMinutes} minutes.`,
    '',
    `If you didn't request this, ignore this email — your password will`,
    `not change unless this code is entered.`,
    '==================================================',
  ].join('\n');

  if (process.env.SENDGRID_API_KEY) {
    await getSgMail().send({
      to:      adminEmail,
      from:    FROM_EMAIL(),
      subject: 'Your BayaCash admin password reset code',
      text,
    });
    console.log(`[notifier] Admin password reset code sent to: ${adminEmail}`);
  } else {
    console.log(`[notifier/dev] Admin password reset code (no SendGrid key):\n${text}`);
  }
}

// ── Fan email verification code ─────────────────────────────────────────────

/**
 * Sends a fan the one-time code needed to verify the email they registered
 * with (see schema_fan_email_verification_migration.sql, POST
 * /api/fans/register and POST /api/fans/verify-email). Same shape as
 * sendPayoutOtpEmail/sendAdminPasswordResetEmail — a 6-digit code, single
 * active code, capped lifetime — just addressed to a fan at signup time.
 */
async function sendFanEmailVerificationEmail(fanEmail, code, expiresInMinutes) {
  const text = [
    '==================================================',
    'BAYACASH — VERIFY YOUR EMAIL',
    '==================================================',
    `Someone used this email address to create a BayaCash fan account.`,
    `Enter this code to verify it and finish signing up:`,
    '',
    `    ${code}`,
    '',
    `This code expires in ${expiresInMinutes} minutes.`,
    '',
    `If you didn't create this account, you can ignore this email — it`,
    `will not be able to view any tip or subscription history without`,
    `this code.`,
    '==================================================',
  ].join('\n');

  if (process.env.SENDGRID_API_KEY) {
    await getSgMail().send({
      to:      fanEmail,
      from:    FROM_EMAIL(),
      subject: 'Verify your BayaCash account',
      text,
    });
    console.log(`[notifier] Fan email verification code sent to: ${fanEmail}`);
  } else {
    console.log(`[notifier/dev] Fan email verification code (no SendGrid key):\n${text}`);
  }
}

// ── Creator email verification code ─────────────────────────────────────────

/**
 * Sends a creator the one-time code needed to verify the email they
 * registered with (see schema_creator_email_verification_migration.sql,
 * POST /api/auth/register and POST /api/auth/verify-email). Same shape as
 * sendFanEmailVerificationEmail — a 6-digit code, single active code,
 * capped lifetime — just addressed to a creator at signup time.
 */
async function sendCreatorEmailVerificationEmail(creatorEmail, creatorUsername, code, expiresInMinutes) {
  const text = [
    '==================================================',
    'BAYACASH — VERIFY YOUR EMAIL',
    '==================================================',
    `Hi @${creatorUsername},`,
    '',
    `Someone used this email address to create a BayaCash creator account.`,
    `Enter this code to verify it and finish signing up:`,
    '',
    `    ${code}`,
    '',
    `This code expires in ${expiresInMinutes} minutes.`,
    '',
    `If you didn't create this account, you can ignore this email — it`,
    `will not be able to log in without this code.`,
    '==================================================',
  ].join('\n');

  if (process.env.SENDGRID_API_KEY) {
    await getSgMail().send({
      to:      creatorEmail,
      from:    FROM_EMAIL(),
      subject: 'Verify your BayaCash account',
      text,
    });
    console.log(`[notifier] Creator email verification code sent to: ${creatorEmail}`);
  } else {
    console.log(`[notifier/dev] Creator email verification code (no SendGrid key):\n${text}`);
  }
}

// ── Creator password reset code ─────────────────────────────────────────────

/**
 * Sends a self-serve password-reset code to a creator (see
 * schema_creator_fan_password_reset_migration.sql, POST
 * /api/auth/forgot-password). Same shape as sendAdminPasswordResetEmail —
 * a 6-digit code, single active code, capped lifetime.
 */
async function sendCreatorPasswordResetEmail(creatorEmail, creatorUsername, code, expiresInMinutes) {
  const text = [
    '==================================================',
    'BAYACASH PASSWORD RESET',
    '==================================================',
    `Hi @${creatorUsername},`,
    '',
    `Someone requested a password reset for this account.`,
    `Enter this code to set a new password:`,
    '',
    `    ${code}`,
    '',
    `This code expires in ${expiresInMinutes} minutes.`,
    '',
    `If you didn't request this, ignore this email — your password will`,
    `not change unless this code is entered.`,
    '==================================================',
  ].join('\n');

  if (process.env.SENDGRID_API_KEY) {
    await getSgMail().send({
      to:      creatorEmail,
      from:    FROM_EMAIL(),
      subject: 'Your BayaCash password reset code',
      text,
    });
    console.log(`[notifier] Creator password reset code sent to: ${creatorEmail}`);
  } else {
    console.log(`[notifier/dev] Creator password reset code (no SendGrid key):\n${text}`);
  }
}

// ── Fan password reset code ─────────────────────────────────────────────────

/**
 * Sends a self-serve password-reset code to a fan (see
 * schema_creator_fan_password_reset_migration.sql, POST
 * /api/fans/forgot-password). Same shape as sendCreatorPasswordResetEmail.
 */
async function sendFanPasswordResetEmail(fanEmail, code, expiresInMinutes) {
  const text = [
    '==================================================',
    'BAYACASH PASSWORD RESET',
    '==================================================',
    `Someone requested a password reset for this BayaCash fan account.`,
    `Enter this code to set a new password:`,
    '',
    `    ${code}`,
    '',
    `This code expires in ${expiresInMinutes} minutes.`,
    '',
    `If you didn't request this, ignore this email — your password will`,
    `not change unless this code is entered.`,
    '==================================================',
  ].join('\n');

  if (process.env.SENDGRID_API_KEY) {
    await getSgMail().send({
      to:      fanEmail,
      from:    FROM_EMAIL(),
      subject: 'Your BayaCash password reset code',
      text,
    });
    console.log(`[notifier] Fan password reset code sent to: ${fanEmail}`);
  } else {
    console.log(`[notifier/dev] Fan password reset code (no SendGrid key):\n${text}`);
  }
}

// ── KYC decision email ───────────────────────────────────────────────────────

/**
 * Tells a creator their identity verification was approved or rejected (see
 * schema_kyc_migration.sql, POST /api/admin/kyc/:username/review). Approval
 * unlocks their first payout; rejection includes the admin's note so they
 * know what to fix before resubmitting via POST /api/payouts/kyc/submit.
 *
 * Silently skips if creatorEmail is not on file — same convention as
 * sendFanReceipt for a missing optional address — since a missing email
 * shouldn't make the admin review action itself fail.
 *
 * @param {object} params
 * @param {string} [params.creatorEmail]
 * @param {string} params.creatorUsername
 * @param {boolean} params.approved
 * @param {string} [params.reviewerNote]
 */
async function sendKycDecisionEmail({ creatorEmail, creatorUsername, approved, reviewerNote }) {
  if (!creatorEmail) {
    console.log(`[notifier] No email on file for @${creatorUsername} — skipping KYC decision email.`);
    return;
  }

  const text = approved
    ? [
        '==================================================',
        'BAYACASH IDENTITY VERIFICATION — APPROVED',
        '==================================================',
        `Hi @${creatorUsername},`,
        '',
        `Your identity verification has been approved. Payouts are now unlocked —`,
        `you can withdraw from your BayaCash dashboard whenever you're ready.`,
        '==================================================',
      ].join('\n')
    : [
        '==================================================',
        'BAYACASH IDENTITY VERIFICATION — NOT APPROVED',
        '==================================================',
        `Hi @${creatorUsername},`,
        '',
        `We weren't able to approve your identity verification submission.`,
        reviewerNote ? `Reason: ${reviewerNote}` : '',
        '',
        `You can correct this and resubmit anytime from your BayaCash dashboard.`,
        `Payouts stay locked until a resubmission is approved.`,
        '==================================================',
      ].filter(Boolean).join('\n');

  if (process.env.SENDGRID_API_KEY) {
    await getSgMail().send({
      to:      creatorEmail,
      from:    FROM_EMAIL(),
      subject: approved
        ? 'Your BayaCash identity verification was approved'
        : 'Your BayaCash identity verification needs another look',
      text,
    });
    console.log(`[notifier] KYC decision (${approved ? 'approved' : 'rejected'}) email sent to: ${creatorEmail}`);
  } else {
    console.log(`[notifier/dev] KYC decision email (no SendGrid key):\n${text}`);
  }
}

// ── Creator/fan messaging ────────────────────────────────────────────────────

/**
 * "You have a new message" alert — sent to whichever party DIDN'T send the
 * message. Deliberately never includes the message body: unlike a tip
 * receipt or a KYC decision, a DM's content is something only the two
 * participants should see, and email is a channel outside BayaCash's own
 * access controls (forwarded threads, shared inboxes, provider-side
 * retention). The recipient reads the actual text in-app.
 *
 * @param {string} recipientEmail
 * @param {object} params
 * @param {'creator'|'fan'} params.recipientRole - who's receiving this alert
 * @param {string} params.otherPartyLabel - how to refer to the sender (a
 *   creator's @username, or a fan's display name/"a supporter")
 */
async function sendNewMessageAlertEmail(recipientEmail, { recipientRole, otherPartyLabel }) {
  if (!recipientEmail) return;

  const text = [
    '==================================================',
    'BAYACASH — NEW MESSAGE',
    '==================================================',
    `${otherPartyLabel} sent you a new message on BayaCash.`,
    '',
    recipientRole === 'creator'
      ? 'Log in to your dashboard to read and reply.'
      : 'Log in to your BayaCash account to read and reply.',
    '==================================================',
  ].join('\n');

  if (process.env.SENDGRID_API_KEY) {
    await getSgMail().send({
      to:      recipientEmail,
      from:    FROM_EMAIL(),
      subject: `New message from ${otherPartyLabel} on BayaCash`,
      text,
    });
    console.log(`[notifier] New-message alert email sent to: ${recipientEmail}`);
  } else {
    console.log(`[notifier/dev] New-message alert email (no SendGrid key):\n${text}`);
  }
}

// ── Generic internal ops alert ─────────────────────────────────────────────

/**
 * Fires a Slack-only alert for internal failures that need human
 * reconciliation but aren't a "your withdrawal failed" moment for the
 * creator (e.g. a dispute clawback that couldn't be applied). Unlike
 * sendPayoutFailureAlert, this never emails the creator — it's purely for
 * whoever's on call to go fix the ledger by hand.
 *
 * Best-effort like every other alert here: never throws, so a dead Slack
 * webhook can't mask or interrupt whatever already happened (e.g. a status
 * already being correctly marked 'disputed').
 *
 * @param {string} title - short summary line, e.g. "Dispute clawback failed"
 * @param {string} detail - one or two lines of context (tx id, creator, reason)
 */
async function sendOpsAlert(title, detail) {
  console.error(`[ops-alert] ${title}: ${detail}`);

  if (!process.env.SLACK_WEBHOOK_URL) return;

  try {
    await axios.post(process.env.SLACK_WEBHOOK_URL, {
      text: `🚨 BayaCash ops alert — ${title}\n${detail}`,
    });
  } catch (err) {
    console.error('[notifier] Slack ops alert failed:', err.message);
  }
}

module.exports = { sendFanReceipt, sendCreatorAlert, sendPayoutFailureAlert, sendPayoutOtpEmail, sendAdminPasswordResetEmail, sendFanEmailVerificationEmail, sendCreatorEmailVerificationEmail, sendCreatorPasswordResetEmail, sendFanPasswordResetEmail, sendKycDecisionEmail, sendOpsAlert, sendWeeklyDigestEmail, sendNewMessageAlertEmail, sendSubscriptionPaymentFailedEmail, sendShippingUpdateEmail };
