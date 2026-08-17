// tests/checkoutValidation.test.js
//
// Covers a real bug found in review: validateQuoteRequest/validateTipRequest
// (middleware/validate.js) required isValidAmount(amount) unconditionally,
// even though public/checkout.html sends ONLY { giftId } (no `amount` field
// at all) for every gift-based tip, by design — the server is supposed to
// be the only source of truth for a gift's price. This meant every single
// gift tip was rejected with 400 "Invalid tip amount" before ever reaching
// the code that resolves the real price. This file locks in the fix.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { validateQuoteRequest, validateTipRequest } = require('../middleware/validate');
const { currencyForCountry, listSupportedCountries } = require('../services/countryCurrency');

function mockReqRes(body) {
  const req = { body, params: {} };
  let statusCode = null;
  let jsonBody = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(body) { jsonBody = body; return this; },
  };
  return { req, res, getResult: () => ({ statusCode, jsonBody }) };
}

describe('validateQuoteRequest — gift tips without an amount field', () => {
  test('a gift-only body (no amount) passes validation', () => {
    const { req, res, getResult } = mockReqRes({
      username: 'creator1',
      paymentMethod: 'CARD',
      giftId: 'gift-5',
    });
    let calledNext = false;
    validateQuoteRequest(req, res, () => { calledNext = true; });
    assert.equal(calledNext, true, `expected next() to be called, got ${JSON.stringify(getResult())}`);
  });

  test('a custom-amount body (no giftId) still requires a valid amount', () => {
    const { req, res, getResult } = mockReqRes({
      username: 'creator1',
      paymentMethod: 'CARD',
    });
    let calledNext = false;
    validateQuoteRequest(req, res, () => { calledNext = true; });
    assert.equal(calledNext, false);
    assert.equal(getResult().statusCode, 400);
    assert.match(getResult().jsonBody.message, /tip amount/i);
  });

  test('a custom-amount body with a valid amount passes', () => {
    const { req, res, getResult } = mockReqRes({
      username: 'creator1',
      paymentMethod: 'CARD',
      amount: '500',
    });
    let calledNext = false;
    validateQuoteRequest(req, res, () => { calledNext = true; });
    assert.equal(calledNext, true, `expected next() to be called, got ${JSON.stringify(getResult())}`);
  });

  test('neither amount nor giftId is rejected', () => {
    const { req, res, getResult } = mockReqRes({
      username: 'creator1',
      paymentMethod: 'CARD',
      amount: '0',
    });
    let calledNext = false;
    validateQuoteRequest(req, res, () => { calledNext = true; });
    assert.equal(calledNext, false);
    assert.equal(getResult().statusCode, 400);
  });
});

describe('validateTipRequest — gift tips without an amount field', () => {
  test('a gift-only body (no amount) passes validation', () => {
    const { req, res, getResult } = mockReqRes({
      username: 'creator1',
      paymentMethod: 'CARD',
      giftId: 'gift-5',
      payerEmail: 'fan@example.com',
    });
    let calledNext = false;
    validateTipRequest(req, res, () => { calledNext = true; });
    assert.equal(calledNext, true, `expected next() to be called, got ${JSON.stringify(getResult())}`);
  });

  test('a custom-amount body (no giftId) still requires a valid amount', () => {
    const { req, res, getResult } = mockReqRes({
      username: 'creator1',
      paymentMethod: 'CARD',
    });
    let calledNext = false;
    validateTipRequest(req, res, () => { calledNext = true; });
    assert.equal(calledNext, false);
    assert.equal(getResult().statusCode, 400);
    assert.match(getResult().jsonBody.message, /tip amount/i);
  });

  test('an invalid giftId shape is still rejected', () => {
    const { req, res, getResult } = mockReqRes({
      username: 'creator1',
      paymentMethod: 'CARD',
      giftId: 'not-a-real-shape!!',
    });
    let calledNext = false;
    validateTipRequest(req, res, () => { calledNext = true; });
    assert.equal(calledNext, false);
    assert.equal(getResult().statusCode, 400);
    assert.match(getResult().jsonBody.message, /giftId/i);
  });
});

describe('countryCurrency.currencyForCountry', () => {
  test('resolves known countries', () => {
    assert.equal(currencyForCountry('GH'), 'GHS');
    assert.equal(currencyForCountry('UG'), 'UGX');
    assert.equal(currencyForCountry('NG'), 'NGN');
  });

  test('is case-insensitive', () => {
    assert.equal(currencyForCountry('gh'), 'GHS');
  });

  test('returns null for unknown/missing country — caller must fall back', () => {
    assert.equal(currencyForCountry('ZZ'), null);
    assert.equal(currencyForCountry(undefined), null);
    assert.equal(currencyForCountry(''), null);
  });

  test('listSupportedCountries returns a non-empty sorted list', () => {
    const list = listSupportedCountries();
    assert.ok(list.length > 10);
    assert.deepEqual(list, [...list].sort());
  });
});
