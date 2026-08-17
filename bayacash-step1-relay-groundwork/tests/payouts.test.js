// tests/payouts.test.js
//
// Covers services/payouts.js — disburseFunds() and the five provider-
// specific payout functions it dispatches to (PawaPay, Paystack,
// MercadoPago, Xendit, Stripe). This is the function that actually sends
// real money to a creator; before this file it was only exercised
// indirectly, through tests/payoutRetryQueue.test.js (3 PermanentPayoutError
// cases) and whatever route tests happen to hit it.
//
// This project has no DB-mocking harness and no real provider credentials
// in CI, so services/httpClient.js (shared axios instance),
// services/providers/xendit.js, services/providers/pawapay.js, and the raw
// 'stripe' npm package are substituted via require.cache before
// services/payouts.js is loaded fresh — same convention as
// tests/subscriptions.test.js for the 'stripe' package specifically, and
// tests/disputeQueueMonitor.test.js for the general require.cache pattern.
// No real network call is ever made.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const httpClientPath = require.resolve('../services/httpClient');
const xenditProviderPath = require.resolve('../services/providers/xendit');
const pawapayProviderPath = require.resolve('../services/providers/pawapay');
const stripePkgPath = require.resolve('stripe');
const payoutsPath = require.resolve('../services/payouts');

const ENV_KEYS = ['PAYSTACK_SECRET_KEY', 'MERCADOPAGO_ACCESS_TOKEN', 'STRIPE_SECRET_KEY'];

/**
 * Loads services/payouts.js fresh with its dependencies replaced by fakes,
 * and the three provider env vars set to whatever `env` specifies
 * (anything not listed is deleted, so tests default to "not configured"
 * unless they opt in). Mirrors the require.cache convention used
 * throughout this test suite.
 */
function withStubbedPayouts({ httpClient, xendit, pawapay, stripePkg, env = {} }, fn) {
  const savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

  const overrides = {};
  if (httpClient) overrides[httpClientPath] = httpClient;
  if (xendit) overrides[xenditProviderPath] = xendit;
  if (pawapay) overrides[pawapayProviderPath] = pawapay;
  if (stripePkg) overrides[stripePkgPath] = stripePkg;

  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  const savedPayouts = require.cache[payoutsPath];
  delete require.cache[payoutsPath];

  for (const key of ENV_KEYS) {
    if (key in env) process.env[key] = env[key];
    else delete process.env[key];
  }

  return Promise.resolve()
    .then(() => fn(require(payoutsPath)))
    .finally(() => {
      for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      delete require.cache[payoutsPath];
      if (savedPayouts) require.cache[payoutsPath] = savedPayouts;
    });
}

function fakeAxios(handler) {
  return { post: handler };
}

function fakeStripePackage(fakeInstance) {
  // 'stripe' is required as `require('stripe')(secretKey)` — a
  // constructor function, not a class needing `new`.
  return function StripeConstructor() { return fakeInstance; };
}

// ── disburseFunds() — country/region dispatch ───────────────────────────────

describe('disburseFunds() — dispatch routing', () => {
  test('a PawaPay country routes to pawapay.disburse() with the right args, and passes its result through', async () => {
    const calls = [];
    await withStubbedPayouts(
      {
        pawapay: {
          disburse: async (...args) => { calls.push(args); return { status: 'pending', reference: 'pw_ref_1' }; },
        },
      },
      async (payouts) => {
        const result = await payouts.disburseFunds({
          payoutId: 'wd_1', country: 'UG', currency: 'UGX', amount: '5000', payoutHandle: '256771234567',
        });
        assert.equal(result.status, 'pending');
        assert.equal(result.reference, 'pw_ref_1');
      }
    );

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ['wd_1', '5000', 'UGX', '256771234567', 'UG']);
  });

  test('a Paystack-only country (NG) routes to paystackPayout, not pawapay', async () => {
    const postCalls = [];
    await withStubbedPayouts(
      {
        httpClient: fakeAxios(async (url, payload) => {
          postCalls.push(url);
          if (url.includes('transferrecipient')) return { data: { data: { recipient_code: 'RCP_1' } } };
          return { data: { data: { status: 'success', transfer_code: 'TRF_1' } } };
        }),
        env: { PAYSTACK_SECRET_KEY: 'sk_test_123' },
      },
      async (payouts) => {
        const result = await payouts.disburseFunds({
          payoutId: 'wd_2', country: 'NG', currency: 'NGN', amount: '1000', payoutHandle: '+2348012345678',
        });
        assert.equal(result.status, 'success');
      }
    );

    assert.ok(postCalls.some(u => u.includes('transferrecipient')));
    assert.ok(postCalls.some(u => u.includes('transfer')));
  });

  test('a LATAM country (BR) routes to mercadopagoPayout', async () => {
    await withStubbedPayouts(
      {
        httpClient: fakeAxios(async () => ({ data: { status: 'approved', id: 'mp_1' } })),
        env: { MERCADOPAGO_ACCESS_TOKEN: 'tok_123' },
      },
      async (payouts) => {
        const result = await payouts.disburseFunds({
          payoutId: 'wd_3', country: 'BR', currency: 'BRL', amount: '100', payoutHandle: 'creator@example.com',
        });
        assert.equal(result.status, 'success');
        assert.equal(result.reference, 'mp_1');
      }
    );
  });

  test('a Southeast Asia country (ID) routes to xenditPayout', async () => {
    const calls = [];
    await withStubbedPayouts(
      {
        xendit: {
          disburse: async (args) => { calls.push(args); return { status: 'pending', reference: 'xnd_1' }; },
        },
      },
      async (payouts) => {
        const result = await payouts.disburseFunds({
          payoutId: 'wd_4', country: 'ID', currency: 'IDR', amount: '50000',
          payoutHandle: '{"bankCode":"BCA","accountNumber":"1234567890","accountName":"Jane Doe"}',
        });
        assert.equal(result.reference, 'xnd_1');
      }
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].bankCode, 'BCA');
    assert.equal(calls[0].accountNumber, '1234567890');
  });

  test('a country outside every regional set falls back to Stripe', async () => {
    const created = [];
    await withStubbedPayouts(
      {
        stripePkg: fakeStripePackage({
          transfers: { create: async (params, opts) => { created.push({ params, opts }); return { id: 'tr_1' }; } },
        }),
        env: { STRIPE_SECRET_KEY: 'sk_live_123' },
      },
      async (payouts) => {
        const result = await payouts.disburseFunds({
          payoutId: 'wd_5', country: 'FR', currency: 'EUR', amount: '25.00', payoutHandle: 'acct_1ABC2DEF',
        });
        assert.equal(result.status, 'pending');
        assert.equal(result.reference, 'tr_1');
      }
    );

    assert.equal(created.length, 1);
    assert.equal(created[0].opts.idempotencyKey, 'wd_5');
  });
});

// ── Paystack ─────────────────────────────────────────────────────────────────

describe('disburseFunds() — Paystack (NG/ZA)', () => {
  test('missing PAYSTACK_SECRET_KEY throws PermanentPayoutError, never attempts a network call', async () => {
    let attempted = false;
    await withStubbedPayouts(
      { httpClient: fakeAxios(async () => { attempted = true; return {}; }) },
      async (payouts) => {
        await assert.rejects(
          () => payouts.disburseFunds({ payoutId: 'wd_1', country: 'NG', currency: 'NGN', amount: '100', payoutHandle: '+234800000000' }),
          payouts.PermanentPayoutError
        );
      }
    );
    assert.equal(attempted, false);
  });

  test('a phone-string handle builds a mobile_money recipient with + stripped and currency-mapped bank_code', async () => {
    let recipientPayload = null;
    await withStubbedPayouts(
      {
        httpClient: fakeAxios(async (url, payload) => {
          if (url.includes('transferrecipient')) { recipientPayload = payload; return { data: { data: { recipient_code: 'RCP_1' } } }; }
          return { data: { data: { status: 'success', transfer_code: 'TRF_1' } } };
        }),
        env: { PAYSTACK_SECRET_KEY: 'sk_test' },
      },
      async (payouts) => {
        await payouts.disburseFunds({ payoutId: 'wd_1', country: 'NG', currency: 'NGN', amount: '100', payoutHandle: '+2348012345678' });
      }
    );

    assert.equal(recipientPayload.type, 'mobile_money');
    assert.equal(recipientPayload.account_number, '2348012345678');
    assert.equal(recipientPayload.bank_code, 'MTN'); // NGN -> MTN
  });

  test('ZAR maps to bank_code FNB, an unmapped currency defaults to MTN', async () => {
    async function bankCodeFor(currency) {
      let payload = null;
      await withStubbedPayouts(
        {
          httpClient: fakeAxios(async (url, p) => {
            if (url.includes('transferrecipient')) { payload = p; return { data: { data: { recipient_code: 'RCP' } } }; }
            return { data: { data: { status: 'success', transfer_code: 'T' } } };
          }),
          env: { PAYSTACK_SECRET_KEY: 'sk_test' },
        },
        async (payouts) => {
          await payouts.disburseFunds({ payoutId: 'wd_x', country: 'ZA', currency, amount: '10', payoutHandle: '+27800000000' });
        }
      );
      return payload.bank_code;
    }

    assert.equal(await bankCodeFor('ZAR'), 'FNB');
    assert.equal(await bankCodeFor('XOF'), 'MTN'); // unmapped currency -> default
  });

  test('a JSON bank-transfer handle builds a nuban recipient, defaulting type to nuban when omitted', async () => {
    let recipientPayload = null;
    await withStubbedPayouts(
      {
        httpClient: fakeAxios(async (url, payload) => {
          if (url.includes('transferrecipient')) { recipientPayload = payload; return { data: { data: { recipient_code: 'RCP_1' } } }; }
          return { data: { data: { status: 'success', transfer_code: 'TRF_1' } } };
        }),
        env: { PAYSTACK_SECRET_KEY: 'sk_test' },
      },
      async (payouts) => {
        await payouts.disburseFunds({
          payoutId: 'wd_1', country: 'NG', currency: 'NGN', amount: '100',
          payoutHandle: '{"name":"Jane","account_number":"0123456789","bank_code":"058"}',
        });
      }
    );

    assert.equal(recipientPayload.type, 'nuban');
    assert.equal(recipientPayload.name, 'Jane');
    assert.equal(recipientPayload.account_number, '0123456789');
    assert.equal(recipientPayload.bank_code, '058');
  });

  test('a malformed JSON handle (starts with "{" but invalid) throws PermanentPayoutError', async () => {
    await withStubbedPayouts(
      { httpClient: fakeAxios(async () => ({})), env: { PAYSTACK_SECRET_KEY: 'sk_test' } },
      async (payouts) => {
        await assert.rejects(
          () => payouts.disburseFunds({ payoutId: 'wd_1', country: 'NG', currency: 'NGN', amount: '100', payoutHandle: '{not valid json' }),
          payouts.PermanentPayoutError
        );
      }
    );
  });

  test('a response with no recipient_code throws a plain (retryable) Error, not PermanentPayoutError', async () => {
    await withStubbedPayouts(
      {
        httpClient: fakeAxios(async () => ({ data: { data: {} } })), // no recipient_code
        env: { PAYSTACK_SECRET_KEY: 'sk_test' },
      },
      async (payouts) => {
        await assert.rejects(
          () => payouts.disburseFunds({ payoutId: 'wd_1', country: 'NG', currency: 'NGN', amount: '100', payoutHandle: '+234800000000' }),
          (err) => {
            assert.ok(!(err instanceof payouts.PermanentPayoutError), 'should NOT be PermanentPayoutError — a transient API hiccup is retryable');
            assert.match(err.message, /failed to create transfer recipient/i);
            return true;
          }
        );
      }
    );
  });

  test('transfer amount is sent in subunits (currency minor units), rounded to the nearest whole unit', async () => {
    let transferPayload = null;
    await withStubbedPayouts(
      {
        httpClient: fakeAxios(async (url, payload) => {
          if (url.includes('transferrecipient')) return { data: { data: { recipient_code: 'RCP_1' } } };
          transferPayload = payload;
          return { data: { data: { status: 'success', transfer_code: 'TRF_1' } } };
        }),
        env: { PAYSTACK_SECRET_KEY: 'sk_test' },
      },
      async (payouts) => {
        await payouts.disburseFunds({ payoutId: 'wd_amt', country: 'NG', currency: 'NGN', amount: '10.567', payoutHandle: '+234800000000' });
      }
    );

    assert.equal(transferPayload.amount, 1057); // 10.567 * 100, rounded
    assert.equal(transferPayload.reference, 'wd_amt');
  });

  test('transfer status "success" maps to status "success"; anything else maps to "pending"', async () => {
    async function statusFor(paystackStatus) {
      let result;
      await withStubbedPayouts(
        {
          httpClient: fakeAxios(async (url) => {
            if (url.includes('transferrecipient')) return { data: { data: { recipient_code: 'RCP_1' } } };
            return { data: { data: { status: paystackStatus, transfer_code: 'TRF_1' } } };
          }),
          env: { PAYSTACK_SECRET_KEY: 'sk_test' },
        },
        async (payouts) => {
          result = await payouts.disburseFunds({ payoutId: 'wd_1', country: 'NG', currency: 'NGN', amount: '10', payoutHandle: '+234800000000' });
        }
      );
      return result.status;
    }

    assert.equal(await statusFor('success'), 'success');
    assert.equal(await statusFor('otp'), 'pending');
    assert.equal(await statusFor('pending'), 'pending');
  });

  test('a missing transfer_code falls back to using payoutId as the reference', async () => {
    let result;
    await withStubbedPayouts(
      {
        httpClient: fakeAxios(async (url) => {
          if (url.includes('transferrecipient')) return { data: { data: { recipient_code: 'RCP_1' } } };
          return { data: { data: { status: 'success' } } }; // no transfer_code
        }),
        env: { PAYSTACK_SECRET_KEY: 'sk_test' },
      },
      async (payouts) => {
        result = await payouts.disburseFunds({ payoutId: 'wd_fallback', country: 'NG', currency: 'NGN', amount: '10', payoutHandle: '+234800000000' });
      }
    );
    assert.equal(result.reference, 'wd_fallback');
  });
});

// ── MercadoPago ──────────────────────────────────────────────────────────────

describe('disburseFunds() — MercadoPago (LATAM / Pix)', () => {
  test('missing MERCADOPAGO_ACCESS_TOKEN throws PermanentPayoutError, never attempts a network call', async () => {
    let attempted = false;
    await withStubbedPayouts(
      { httpClient: fakeAxios(async () => { attempted = true; return {}; }) },
      async (payouts) => {
        await assert.rejects(
          () => payouts.disburseFunds({ payoutId: 'wd_1', country: 'BR', currency: 'BRL', amount: '100', payoutHandle: 'creator@example.com' }),
          payouts.PermanentPayoutError
        );
      }
    );
    assert.equal(attempted, false);
  });

  test('detects the Pix key type from the handle shape: email, phone, and falls back to evp', async () => {
    async function pixKeyTypeFor(handle) {
      let payload = null;
      await withStubbedPayouts(
        {
          httpClient: fakeAxios(async (url, p) => { payload = p; return { data: { status: 'approved', id: 'mp_1' } }; }),
          env: { MERCADOPAGO_ACCESS_TOKEN: 'tok' },
        },
        async (payouts) => {
          await payouts.disburseFunds({ payoutId: 'wd_1', country: 'BR', currency: 'BRL', amount: '10', payoutHandle: handle });
        }
      );
      return payload.receiver.pix_key_type;
    }

    assert.equal(await pixKeyTypeFor('creator@example.com'), 'email');
    assert.equal(await pixKeyTypeFor('+5511987654321'), 'phone');
    assert.equal(await pixKeyTypeFor('a1b2c3d4-e5f6-7890-abcd-ef1234567890'), 'evp'); // random EVP key
  });

  test('an 11-digit CPF is misdetected as "phone", never reaching the "cpf" branch', async () => {
    // detectPixKeyType() checks the phone regex (/^\+?[0-9]{10,15}$/) before
    // the CPF regex (/^[0-9]{11}$/) — but every valid 11-digit CPF also
    // matches the 10-15-digit phone pattern, so the phone check always wins
    // and the CPF branch can never actually be reached. Documenting the
    // real behavior rather than the behavior the code's structure implies;
    // worth a source fix (check CPF's exact 11-digit pattern first) if a
    // Brazilian creator's CPF-based Pix key is meant to route correctly.
    let payload = null;
    await withStubbedPayouts(
      {
        httpClient: fakeAxios(async (url, p) => { payload = p; return { data: { status: 'approved', id: 'mp_1' } }; }),
        env: { MERCADOPAGO_ACCESS_TOKEN: 'tok' },
      },
      async (payouts) => {
        await payouts.disburseFunds({ payoutId: 'wd_1', country: 'BR', currency: 'BRL', amount: '10', payoutHandle: '12345678901' });
      }
    );
    assert.equal(payload.receiver.pix_key_type, 'phone');
  });

  test('sends the payoutId as the X-Idempotency-Key header', async () => {
    let headers = null;
    await withStubbedPayouts(
      {
        httpClient: fakeAxios(async (url, payload, config) => { headers = config.headers; return { data: { status: 'approved', id: 'mp_1' } }; }),
        env: { MERCADOPAGO_ACCESS_TOKEN: 'tok' },
      },
      async (payouts) => {
        await payouts.disburseFunds({ payoutId: 'wd_idem_1', country: 'BR', currency: 'BRL', amount: '10', payoutHandle: 'creator@example.com' });
      }
    );
    assert.equal(headers['X-Idempotency-Key'], 'wd_idem_1');
  });

  test('status approved/settled/processed maps to success; anything else maps to pending', async () => {
    async function statusFor(mpStatus) {
      let result;
      await withStubbedPayouts(
        {
          httpClient: fakeAxios(async () => ({ data: { status: mpStatus, id: 'mp_1' } })),
          env: { MERCADOPAGO_ACCESS_TOKEN: 'tok' },
        },
        async (payouts) => {
          result = await payouts.disburseFunds({ payoutId: 'wd_1', country: 'BR', currency: 'BRL', amount: '10', payoutHandle: 'creator@example.com' });
        }
      );
      return result.status;
    }

    assert.equal(await statusFor('approved'), 'success');
    assert.equal(await statusFor('settled'), 'success');
    assert.equal(await statusFor('processed'), 'success');
    assert.equal(await statusFor('in_process'), 'pending');
    assert.equal(await statusFor('rejected'), 'pending');
  });

  test('a missing response id falls back to payoutId as the reference, otherwise stringifies the real id', async () => {
    let result;
    await withStubbedPayouts(
      {
        httpClient: fakeAxios(async () => ({ data: { status: 'approved' } })), // no id
        env: { MERCADOPAGO_ACCESS_TOKEN: 'tok' },
      },
      async (payouts) => {
        result = await payouts.disburseFunds({ payoutId: 'wd_fallback', country: 'BR', currency: 'BRL', amount: '10', payoutHandle: 'creator@example.com' });
      }
    );
    assert.equal(result.reference, 'wd_fallback');
  });
});

// ── Xendit ───────────────────────────────────────────────────────────────────

describe('disburseFunds() — Xendit (Southeast Asia)', () => {
  test('a valid JSON handle passes bankCode/accountNumber/accountName through to xenditDisburse', async () => {
    const calls = [];
    await withStubbedPayouts(
      { xendit: { disburse: async (args) => { calls.push(args); return { status: 'pending', reference: 'xnd_1' }; } } },
      async (payouts) => {
        await payouts.disburseFunds({
          payoutId: 'wd_1', country: 'ID', currency: 'IDR', amount: '50000',
          payoutHandle: '{"bankCode":"GCASH","accountNumber":"09171234567","accountName":"Jane Doe"}',
        });
      }
    );
    assert.equal(calls[0].bankCode, 'GCASH');
    assert.equal(calls[0].accountNumber, '09171234567');
    assert.equal(calls[0].accountName, 'Jane Doe');
    assert.equal(calls[0].disbursementId, 'wd_1');
  });

  test('a missing accountName in valid JSON defaults to "Creator"', async () => {
    const calls = [];
    await withStubbedPayouts(
      { xendit: { disburse: async (args) => { calls.push(args); return { status: 'pending', reference: 'xnd_1' }; } } },
      async (payouts) => {
        await payouts.disburseFunds({
          payoutId: 'wd_1', country: 'ID', currency: 'IDR', amount: '50000',
          payoutHandle: '{"bankCode":"BCA","accountNumber":"1234567890"}',
        });
      }
    );
    assert.equal(calls[0].accountName, 'Creator');
  });

  test('a malformed handle with no bankCode fallback throws PermanentPayoutError', async () => {
    await withStubbedPayouts({}, async (payouts) => {
      await assert.rejects(
        () => payouts.disburseFunds({ payoutId: 'wd_1', country: 'ID', currency: 'IDR', amount: '50000', payoutHandle: 'not json' }),
        payouts.PermanentPayoutError
      );
    });
  });

  test('a malformed handle WITH a bankCode fallback builds a synthetic recipient from the raw phone string', async () => {
    const calls = [];
    await withStubbedPayouts(
      { xendit: { disburse: async (args) => { calls.push(args); return { status: 'pending', reference: 'xnd_1' }; } } },
      async (payouts) => {
        await payouts.disburseFunds({
          payoutId: 'wd_1', country: 'ID', currency: 'IDR', amount: '50000',
          payoutHandle: '+09171234567', bankCode: 'GCASH',
        });
      }
    );
    assert.equal(calls[0].bankCode, 'GCASH');
    assert.equal(calls[0].accountNumber, '09171234567'); // leading + stripped
    assert.equal(calls[0].accountName, 'Creator');
  });

  test('valid JSON missing bankCode or accountNumber still throws PermanentPayoutError', async () => {
    await withStubbedPayouts({}, async (payouts) => {
      await assert.rejects(
        () => payouts.disburseFunds({ payoutId: 'wd_1', country: 'PH', currency: 'PHP', amount: '1000', payoutHandle: '{"accountName":"Jane"}' }),
        payouts.PermanentPayoutError
      );
    });
  });
});

// ── Stripe (global fallback) ──────────────────────────────────────────────────

describe('disburseFunds() — Stripe (global fallback)', () => {
  test('missing STRIPE_SECRET_KEY throws PermanentPayoutError before touching the stripe package', async () => {
    let constructed = false;
    await withStubbedPayouts(
      { stripePkg: (function () { constructed = true; return {}; }) },
      async (payouts) => {
        await assert.rejects(
          () => payouts.disburseFunds({ payoutId: 'wd_1', country: 'FR', currency: 'EUR', amount: '10', payoutHandle: 'acct_123' }),
          payouts.PermanentPayoutError
        );
      }
    );
    assert.equal(constructed, false);
  });

  test('a handle not starting with "acct_" throws PermanentPayoutError, naming the bad handle', async () => {
    await withStubbedPayouts(
      { env: { STRIPE_SECRET_KEY: 'sk_live_123' } },
      async (payouts) => {
        await assert.rejects(
          () => payouts.disburseFunds({ payoutId: 'wd_1', country: 'FR', currency: 'EUR', amount: '10', payoutHandle: 'not-a-stripe-account' }),
          (err) => {
            assert.ok(err instanceof payouts.PermanentPayoutError);
            assert.match(err.message, /not-a-stripe-account/);
            return true;
          }
        );
      }
    );
  });

  test('a missing/empty handle throws PermanentPayoutError rather than crashing on .startsWith', async () => {
    await withStubbedPayouts(
      { env: { STRIPE_SECRET_KEY: 'sk_live_123' } },
      async (payouts) => {
        await assert.rejects(
          () => payouts.disburseFunds({ payoutId: 'wd_1', country: 'FR', currency: 'EUR', amount: '10', payoutHandle: '' }),
          payouts.PermanentPayoutError
        );
      }
    );
  });

  test('a successful transfer sends the idempotency key, transfer_group, and metadata all set to payoutId', async () => {
    let created = null;
    await withStubbedPayouts(
      {
        stripePkg: fakeStripePackage({
          transfers: { create: async (params, opts) => { created = { params, opts }; return { id: 'tr_success_1' }; } },
        }),
        env: { STRIPE_SECRET_KEY: 'sk_live_123' },
      },
      async (payouts) => {
        const result = await payouts.disburseFunds({
          payoutId: 'wd_stripe_1', country: 'FR', currency: 'EUR', amount: '25.00', payoutHandle: 'acct_1ABC2DEF',
        });
        assert.equal(result.status, 'pending'); // Stripe payouts always resolve as pending, never immediate success
        assert.equal(result.reference, 'tr_success_1');
      }
    );

    assert.equal(created.opts.idempotencyKey, 'wd_stripe_1');
    assert.equal(created.params.transfer_group, 'wd_stripe_1');
    assert.equal(created.params.metadata.payoutId, 'wd_stripe_1');
    assert.equal(created.params.destination, 'acct_1ABC2DEF');
    assert.equal(created.params.currency, 'eur'); // lowercased for Stripe
  });

  test('a transfer response with no id maps to status "failed"', async () => {
    let result;
    await withStubbedPayouts(
      {
        stripePkg: fakeStripePackage({ transfers: { create: async () => ({}) } }), // no id
        env: { STRIPE_SECRET_KEY: 'sk_live_123' },
      },
      async (payouts) => {
        result = await payouts.disburseFunds({ payoutId: 'wd_1', country: 'FR', currency: 'EUR', amount: '10', payoutHandle: 'acct_1ABC' });
      }
    );
    assert.equal(result.status, 'failed');
  });

  test('a zero-decimal currency amount is NOT multiplied by 100 (delegates to toStripeAmount)', async () => {
    let created = null;
    await withStubbedPayouts(
      {
        stripePkg: fakeStripePackage({
          transfers: { create: async (params) => { created = params; return { id: 'tr_1' }; } },
        }),
        env: { STRIPE_SECRET_KEY: 'sk_live_123' },
      },
      async (payouts) => {
        // UGX is zero-decimal — 5000 UGX should stay 5000, not become 500000.
        // Country picked outside every regional set so it falls through to
        // Stripe regardless of what currency the amount is denominated in.
        await payouts.disburseFunds({ payoutId: 'wd_1', country: 'FR', currency: 'UGX', amount: '5000', payoutHandle: 'acct_1ABC' });
      }
    );
    assert.equal(created.amount, 5000);
  });
});
