// tests/overlayHelpers.test.js
//
// Covers the pure template/formatting helpers in routes/overlay.js:
// escapeHtml, escapeJsString, isOBS, getProviderChips, renderGoalSection,
// and renderLeaderboardSection. These are exported as extra properties on
// the router (see the comment above module.exports in routes/overlay.js),
// same convention as routes/webhooks.js's creditCreatorIfNeeded.
//
// This is the one publicly-reachable, unauthenticated page in the whole
// app (routes/overlay.js's own top-of-file comment calls this out) whose
// job is embedding creator- and fan-controlled strings into HTML and into
// a <script> block — so escapeHtml/escapeJsString correctness here is a
// stored-XSS boundary, not just cosmetics.
//
// Requiring routes/overlay.js at module load time also requires
// services/db.js, which opens a real pg Pool at import time — so
// DATABASE_URL is stubbed with a syntactically valid, never-connected-to
// value first, same reasoning as tests/kycGate.test.js and
// tests/payoutRetryQueue.test.js.

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://user:pass@localhost:5432/nonexistent_test_db';
process.env.JWT_SECRET   = process.env.JWT_SECRET   || 'test-secret';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  escapeHtml,
  escapeJsString,
  isOBS,
  getProviderChips,
  renderGoalSection,
  renderLeaderboardSection,
} = require('../routes/overlay');

describe('escapeHtml()', () => {
  test('escapes all five HTML-significant characters', () => {
    assert.equal(escapeHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
  });

  test('leaves ordinary text untouched', () => {
    assert.equal(escapeHtml('alice_the_streamer'), 'alice_the_streamer');
  });

  test('a <script> injection attempt is neutralized', () => {
    const out = escapeHtml('<script>alert(1)</script>');
    assert.ok(!out.includes('<script>'));
    assert.match(out, /&lt;script&gt;/);
  });

  test('coerces non-string input (defense-in-depth for numbers/goal amounts)', () => {
    assert.equal(escapeHtml(42), '42');
  });
});

describe('escapeJsString()', () => {
  test('escapes backslashes, both quote styles, angle brackets, and newlines', () => {
    const input = `back\\slash 'single' "double" <tag> line1\nline2\rline3`;
    const out = escapeJsString(input);
    assert.equal(
      out,
      `back\\\\slash \\'single\\' \\"double\\" \\u003Ctag\\u003E line1\\nline2\\rline3`
    );
  });

  test('a string breaking out of a single-quoted literal cannot close it early', () => {
    const out = escapeJsString(`'; alert(document.cookie); //`);
    // Every single quote in the output must be preceded by a backslash —
    // i.e. there must be no *unescaped* quote left that could close the
    // literal early.
    assert.doesNotMatch(out, /(?<!\\)'/, 'an unescaped single quote survived escaping');
    assert.match(out, /^\\'/, 'the leading quote should be escaped as \\\'');
  });

  test('a </script> breakout attempt is neutralized via angle-bracket escaping', () => {
    const out = escapeJsString(`</script><script>alert(1)</script>`);
    assert.ok(!out.includes('<') && !out.includes('>'));
  });
});

describe('isOBS()', () => {
  function reqWith(ua, query = {}) {
    return { headers: { 'user-agent': ua }, query };
  }

  test('?source=obs is treated as OBS regardless of user-agent', () => {
    assert.equal(isOBS(reqWith('Mozilla/5.0 Chrome/120', { source: 'obs' })), true);
  });

  test('detects the OBS browser source user-agent', () => {
    assert.equal(isOBS(reqWith('Mozilla/5.0 (Windows) OBS/29.0')), true);
  });

  test('detects Streamlabs, StreamElements, QtWebEngine, and bare CEF/ user-agents', () => {
    assert.equal(isOBS(reqWith('Streamlabs OBS/1.0')), true);
    assert.equal(isOBS(reqWith('StreamElements Overlay')), true);
    assert.equal(isOBS(reqWith('Mozilla/5.0 QtWebEngine/5.15')), true);
    assert.equal(isOBS(reqWith('Mozilla/5.0 CEF/91.0')), true);
  });

  test('detection is case-insensitive', () => {
    assert.equal(isOBS(reqWith('Mozilla OBS/29.0'.toUpperCase())), true);
  });

  test('an ordinary mobile browser is not treated as OBS', () => {
    assert.equal(isOBS(reqWith('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1')), false);
  });

  test('a missing user-agent header does not throw and is not OBS', () => {
    assert.equal(isOBS({ headers: {}, query: {} }), false);
  });
});

describe('getProviderChips()', () => {
  function chipKeys(creator) {
    return getProviderChips(creator).map(p => p.key);
  }

  test('defaults to CARD → Stripe only when supportedMethods is missing', () => {
    assert.deepEqual(chipKeys({}), ['stripe']);
  });

  test('MOBILE_MONEY maps to pawapay and paystack', () => {
    const keys = chipKeys({ supportedMethods: ['MOBILE_MONEY'] });
    assert.ok(keys.includes('pawapay'));
    assert.ok(keys.includes('paystack'));
  });

  test('PIX maps to mercadopago', () => {
    assert.deepEqual(chipKeys({ supportedMethods: ['PIX'] }), ['mercadopago']);
  });

  test('LOCAL_TRANSFER maps to paystack', () => {
    assert.deepEqual(chipKeys({ supportedMethods: ['LOCAL_TRANSFER'] }), ['paystack']);
  });

  test('both LOCAL_WALLET and XENDIT map to xendit (Southeast Asia naming quirk)', () => {
    assert.deepEqual(chipKeys({ supportedMethods: ['LOCAL_WALLET'] }), ['xendit']);
    assert.deepEqual(chipKeys({ supportedMethods: ['XENDIT'] }), ['xendit']);
  });

  test('an unrecognized method falls back to stripe rather than showing nothing', () => {
    assert.deepEqual(chipKeys({ supportedMethods: ['SOMETHING_NEW'] }), ['stripe']);
  });

  test('duplicate provider keys across multiple methods are de-duplicated', () => {
    const keys = chipKeys({ supportedMethods: ['MOBILE_MONEY', 'LOCAL_TRANSFER'] });
    // paystack is reachable via both MOBILE_MONEY and LOCAL_TRANSFER — must
    // still appear exactly once.
    assert.equal(keys.filter(k => k === 'paystack').length, 1);
  });

  test('every returned chip carries a label and colors for rendering', () => {
    const chips = getProviderChips({ supportedMethods: ['CARD'] });
    assert.equal(chips.length, 1);
    assert.equal(chips[0].label, 'Card');
    assert.ok(chips[0].color && chips[0].text);
  });
});

describe('renderGoalSection()', () => {
  test('returns empty string when there is no active goal', () => {
    assert.equal(renderGoalSection(null), '');
    assert.equal(renderGoalSection(undefined), '');
  });

  test('renders label, currency, and computed percentage', () => {
    const html = renderGoalSection({
      goalId: 'g1', label: 'New Mic Fund', currency: 'USD',
      targetAmount: '100.00', currentAmount: '25.00', status: 'active',
    });
    assert.match(html, /New Mic Fund/);
    assert.match(html, /width:25\.0%/);
    assert.match(html, /USD 25\.00/);
    assert.match(html, /USD 100\.00/);
  });

  test('clamps an over-funded goal\'s bar at 100%, not over', () => {
    const html = renderGoalSection({
      goalId: 'g1', label: 'Goal', currency: 'USD',
      targetAmount: '100.00', currentAmount: '150.00', status: 'active',
    });
    assert.match(html, /width:100\.0%/);
  });

  test('a completed goal gets the completed class and a celebration emoji', () => {
    const html = renderGoalSection({
      goalId: 'g1', label: 'Goal', currency: 'USD',
      targetAmount: '100.00', currentAmount: '100.00', status: 'completed',
    });
    assert.match(html, /goal-section completed/);
    assert.match(html, /🎉/);
  });

  test('a zero-target goal does not divide by zero', () => {
    const html = renderGoalSection({
      goalId: 'g1', label: 'Goal', currency: 'USD',
      targetAmount: '0', currentAmount: '0', status: 'active',
    });
    assert.doesNotMatch(html, /NaN/);
    assert.match(html, /width:0%/);
  });

  test('creator-controlled label/currency are HTML-escaped', () => {
    const html = renderGoalSection({
      goalId: 'g1', label: '<img src=x onerror=alert(1)>', currency: 'USD',
      targetAmount: '10', currentAmount: '1', status: 'active',
    });
    assert.ok(!html.includes('<img src=x onerror'));
  });
});

describe('renderLeaderboardSection()', () => {
  test('returns empty string when there are no entries yet', () => {
    assert.equal(renderLeaderboardSection(null), '');
    assert.equal(renderLeaderboardSection({ entries: [] }), '');
  });

  test('renders a row per entry with rank, name, and amount', () => {
    const html = renderLeaderboardSection({
      currency: 'USD',
      entries: [
        { rank: 1, name: 'Alice', total: '50.00' },
        { rank: 2, name: 'Bob', total: '10.00' },
      ],
    });
    assert.match(html, /#1/);
    assert.match(html, /Alice/);
    assert.match(html, /USD 50\.00/);
    assert.match(html, /#2/);
    assert.match(html, /Bob/);
  });

  test('a fan-supplied display name is HTML-escaped', () => {
    const html = renderLeaderboardSection({
      currency: 'USD',
      entries: [{ rank: 1, name: '<b>hacker</b>', total: '1.00' }],
    });
    assert.ok(!html.includes('<b>hacker</b>'));
    assert.match(html, /&lt;b&gt;hacker&lt;\/b&gt;/);
  });
});
