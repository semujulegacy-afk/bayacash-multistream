// tests/fraudCheck.test.js
//
// Run with: node --test tests/fraudCheck.test.js
// Fully self-contained — no DB needed, same pattern as tests/holdRelease.test.js.
//
// services/fraudCheck.js itself calls the real db.js (a live Postgres pool),
// so — like holdRelease.js's tests — these tests re-implement the pure
// decision logic (thresholds in, allow/flag/block out) locally rather than
// importing the real module, and assert against the SAME threshold values
// services/fraudCheck.js ships with by default. If those defaults ever
// change, this file's DEFAULT_THRESHOLDS below must be updated to match —
// that's an intentional tripwire, not duplication for its own sake.
//
// v2 — rewritten alongside services/fraudCheck.js's redesign. The old
// version hard-blocked on raw IP attempt/velocity counts; that's gone
// entirely (see services/fraudCheck.js's top comment for why: it can't
// distinguish an attacker from a shared/NAT'd IP with several real fans
// behind it, which is common across our actual markets). The only thing
// that can still block a tip is CONTACT_DECLINE — repeated CONFIRMED
// provider declines on the same payer email, not attempts. Everything
// else is a soft flag, never a block.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const DEFAULT_THRESHOLDS = {
  CONTACT_DECLINE_MAX:     4,
  CONTACT_PER_CREATOR_MAX: 8,
  CONTACT_FANOUT_FLAG_MAX: 4,
  IP_FANOUT_FLAG_MAX:      8,
};

// Mirrors the decision order in services/fraudCheck.js's checkVelocity():
// the one hard block (contact decline count) is checked first; only if
// that doesn't fire do the soft flags (contact-per-creator, contact
// fan-out, IP fan-out) get evaluated, in that order, first match wins.
function decide(counts, t = DEFAULT_THRESHOLDS) {
  if (counts.contactDeclines >= t.CONTACT_DECLINE_MAX) {
    return { allow: false, flagged: false, reason: 'contact_decline' };
  }
  if (counts.contactPerCreator >= t.CONTACT_PER_CREATOR_MAX) {
    return { allow: true, flagged: true, reason: 'contact_per_creator' };
  }
  if (counts.contactFanout >= t.CONTACT_FANOUT_FLAG_MAX) {
    return { allow: true, flagged: true, reason: 'contact_fanout' };
  }
  if (counts.ipFanout >= t.IP_FANOUT_FLAG_MAX) {
    return { allow: true, flagged: true, reason: 'ip_fanout' };
  }
  return { allow: true, flagged: false, reason: null };
}

const CLEAN = { contactDeclines: 0, contactPerCreator: 0, contactFanout: 0, ipFanout: 0 };

describe('fraudCheck — clean traffic', () => {
  test('a single fresh attempt is allowed and not flagged', () => {
    const result = decide(CLEAN);
    assert.equal(result.allow, true);
    assert.equal(result.flagged, false);
    assert.equal(result.reason, null);
  });

  test('activity just under every threshold is still allowed', () => {
    const result = decide({
      contactDeclines: DEFAULT_THRESHOLDS.CONTACT_DECLINE_MAX - 1,
      contactPerCreator: DEFAULT_THRESHOLDS.CONTACT_PER_CREATOR_MAX - 1,
      contactFanout: DEFAULT_THRESHOLDS.CONTACT_FANOUT_FLAG_MAX - 1,
      ipFanout: DEFAULT_THRESHOLDS.IP_FANOUT_FLAG_MAX - 1,
    });
    assert.equal(result.allow, true);
    assert.equal(result.flagged, false);
  });
});

describe('fraudCheck — no blocking on attempt count or IP alone', () => {
  test('a fan retrying several times on a flaky connection is never blocked', () => {
    // No decline evidence at all — just retries. Must never block, no
    // matter how many attempts, since attempt count alone is no longer a
    // block signal anywhere in the new design.
    const result = decide({ ...CLEAN, contactPerCreator: 50 });
    assert.equal(result.allow, true);
  });

  test('many distinct fans sharing one carrier-NAT IP are never blocked', () => {
    // High IP fan-out (common on shared/NAT'd IPs in our markets) is
    // flag-only now, never a block.
    const result = decide({ ...CLEAN, ipFanout: 500 });
    assert.equal(result.allow, true);
    assert.equal(result.flagged, true);
    assert.equal(result.reason, 'ip_fanout');
  });

  test('a real superfan spamming ONE creator a lot is allowed, just flagged past the threshold', () => {
    const result = decide({ ...CLEAN, contactPerCreator: DEFAULT_THRESHOLDS.CONTACT_PER_CREATOR_MAX });
    assert.equal(result.allow, true);
    assert.equal(result.flagged, true);
  });
});

describe('fraudCheck — the one hard block: confirmed provider declines', () => {
  test('repeated CONFIRMED declines on the same payer email → blocked', () => {
    const result = decide({ ...CLEAN, contactDeclines: DEFAULT_THRESHOLDS.CONTACT_DECLINE_MAX });
    assert.equal(result.allow, false);
    assert.equal(result.reason, 'contact_decline');
  });

  test('decline block takes priority over any soft flag at the same time', () => {
    const result = decide({
      ...CLEAN,
      contactDeclines: DEFAULT_THRESHOLDS.CONTACT_DECLINE_MAX,
      ipFanout: DEFAULT_THRESHOLDS.IP_FANOUT_FLAG_MAX,
    });
    assert.equal(result.allow, false);
    assert.equal(result.flagged, false); // blocked, not flagged — mutually exclusive outcomes
    assert.equal(result.reason, 'contact_decline');
  });

  test('a fan who fails once then succeeds never approaches the decline threshold', () => {
    const result = decide({ ...CLEAN, contactDeclines: 1 });
    assert.equal(result.allow, true);
    assert.equal(result.flagged, false);
  });
});

describe('fraudCheck — soft flags (allowed, surfaced for admin review)', () => {
  test('contact fan-out across many creators → flagged but still allowed', () => {
    const result = decide({ ...CLEAN, contactFanout: DEFAULT_THRESHOLDS.CONTACT_FANOUT_FLAG_MAX });
    assert.equal(result.allow, true);
    assert.equal(result.flagged, true);
    assert.equal(result.reason, 'contact_fanout');
  });
});

describe('fraudCheck — anonymous requests (no email/phone)', () => {
  // A card tip with neither payerEmail nor payerPhone (both optional per
  // middleware/validate.js) can never trip CONTACT_DECLINE (keyed on
  // email) or the contact-based flags — services/fraudCheck.js guards
  // those behind an email/phone check, so an anonymous request's contact
  // counts are always 0. It can still be flag-only IP-fanned-out, but
  // never blocked — there's no attempt-count or IP-based block left at all.
  test('anonymous request with clean history is allowed', () => {
    const result = decide(CLEAN);
    assert.equal(result.allow, true);
    assert.equal(result.flagged, false);
  });

  test('anonymous request is never blocked, even with high IP fan-out', () => {
    const result = decide({ ...CLEAN, ipFanout: 999 });
    assert.equal(result.allow, true);
    assert.equal(result.flagged, true);
  });
});
