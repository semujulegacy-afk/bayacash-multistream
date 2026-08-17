// services/providers/dojah.js
//
// Dojah — automated identity verification for the creator KYC flow
// (schema_kyc_migration.sql / routes/payouts.js kyc/submit). Replaces the
// former Smile ID integration (services/providers/smileid.js, now removed —
// see schema_dojah_kyc_migration.sql for the column rename).
//
// PRODUCT USED (primary path): Dojah's per-country "Government Data Lookup"
// endpoints — a synchronous REST GET that looks up a government-issued ID
// number and returns the record on file. Like the old Smile ID integration,
// this does NOT require a selfie/photo/document image, which matches this
// codebase's original KYC schema exactly (kyc_full_name / kyc_id_type /
// kyc_id_number / kyc_country — text only, no upload flow).
//
// Three more Dojah products now cover creators outside that lookup's
// 7-country reach, once schema_dojah_document_analysis_migration.sql added
// an optional photo-upload path to KYC submit:
//   - analyzeDocument()      — ID document authenticity (below)
//   - checkLiveness()        — confirms a selfie is a live, present person
//   - verifySelfieWithId()   — matches that selfie's face against the ID
// See each function's own header comment for scope and doc citations.
//
// Docs (fetched live, not from memory, while building this):
//   Auth (AppId + Authorization headers, no request signing):
//     https://docs.dojah.io/docs/technical-reference/authentication
//   Environments (sandbox.dojah.io / api.dojah.io, separate keys per env):
//     https://docs.dojah.io/docs/getting-started/environments
//   HTTP status codes / error shape ({"error": "..."} on 4xx):
//     https://docs.dojah.io/docs/technical-reference/response-codes
//     (400 "not found" example confirmed on https://docs.dojah.io/docs/nigeria/validate-bvn)
//   Per-country endpoints — see the citation on each ENDPOINT_MAP entry.
//
// ═══════════════════════════════════════════════════════════════════════════
// AUTH
// ═══════════════════════════════════════════════════════════════════════════
// Unlike Smile ID, Dojah does not sign/verify requests with an HMAC — every
// call just carries two headers:
//   AppId:         your Dojah App ID
//   Authorization: your Dojah secret key (NOT "Bearer <key>", the raw key)
// https://docs.dojah.io/docs/technical-reference/authentication

const axios  = require('../httpClient');
const crypto = require('crypto');

const SANDBOX_BASE_URL    = 'https://sandbox.dojah.io';
const PRODUCTION_BASE_URL = 'https://api.dojah.io';

function baseUrl() {
  return process.env.DOJAH_ENV === 'production' ? PRODUCTION_BASE_URL : SANDBOX_BASE_URL;
}

function isConfigured() {
  return !!(process.env.DOJAH_APP_ID && process.env.DOJAH_SECRET_KEY);
}

function authHeaders() {
  const appId  = process.env.DOJAH_APP_ID;
  const secret = process.env.DOJAH_SECRET_KEY;
  if (!appId || !secret) {
    throw new Error('DOJAH_APP_ID / DOJAH_SECRET_KEY are not configured.');
  }
  return { AppId: appId, Authorization: secret };
}

// ═════════════════════════════════════════════════════════════════════════════
// ID TYPE / ENDPOINT COVERAGE
// ═════════════════════════════════════════════════════════════════════════════
// Each Dojah country lookup is its own endpoint with its own query param name
// and its own response shape (unlike Smile ID's single /id_verification
// endpoint with an id_type field) — so, unlike smileid.js's resolveSmileIdType
// (which just mapped to a string), each entry here is a full descriptor:
// { path, param, parseEntity }. parseEntity() normalizes each endpoint's
// differently-shaped response into { officialFullName, officialDob } so the
// rest of this file (and routes/payouts.js's name cross-check) doesn't need
// to know per-country field names.
//
// Coverage mirrors what the old Smile ID integration supported (UG, KE, NG,
// ZA, GH, ZW), plus Angola (AO), which Dojah also documents a discrete
// first/last-name ID lookup for and which fits this same
// { path, param, parseEntity } shape exactly.
//
// Every other country in Dojah's docs is deliberately still excluded, for
// one of two reasons:
//   - Zambia: Dojah's only Zambia personal-ID endpoint (NRC lookup,
//     /api/v1/zm/kyc/nrc) returns a taxpayer registry record (taxpayer_name,
//     tpin, tax status) rather than a discrete first/last name + date of
//     birth identity record — same underlying reason smileid.js excluded
//     Zambia, just a different vendor's version of the same gap.
//     https://docs.dojah.io/docs/zambia/lookup-national-id
//   - Canada, UK, US: these are a fundamentally different product — a
//     name + date-of-birth + street address "2+2 matching" service (POST,
//     with fields like street_name/house_number/post_code/gender that
//     schema_kyc_migration.sql's kyc_full_name/kyc_id_type/kyc_id_number/
//     kyc_country columns have nowhere to hold), not a "look up this ID
//     number, get back a name" GET like every ENDPOINT_MAP entry below.
//     Their responses are pass/fail match verdicts (e.g. UK's
//     interpretResult: "Pass"/"Fail"), not an entity record with a name to
//     extract — so there's no officialFullName/officialDob to normalize
//     into, and they can't be bolted onto this file's shape without a
//     schema change (address fields) and a different route/UI flow to
//     collect them. Left out rather than force-fit.
//     https://docs.dojah.io/docs/canada/canada-ekyc
//     https://docs.dojah.io/docs/unitedkingdom/uk-ekyc
//     https://docs.dojah.io/docs/unitedstates/verify-us-individual
const ENDPOINT_MAP = {
  // Uganda — https://docs.dojah.io/docs/uganda/lookup-nin
  UG: {
    national_id: {
      path: '/api/v1/ug/kyc/nin',
      param: 'nin',
      parseEntity: (e) => ({
        officialFullName: joinName(e.first_name, e.middle_name, e.last_name),
        officialDob: e.date_of_birth || null,
      }),
    },
  },

  // Kenya — https://docs.dojah.io/docs/kenya/lookup-national-id
  //         https://docs.dojah.io/docs/kenya/lookup-passport
  KE: {
    national_id: {
      path: '/api/v1/ke/kyc/id',
      param: 'id',
      parseEntity: (e) => ({
        officialFullName: joinName(e.first_name, e.middle_name, e.last_name),
        officialDob: e.date_of_birth || null,
      }),
    },
    passport: {
      path: '/api/v1/ke/kyc/passport',
      param: 'id_number',
      parseEntity: (e) => ({
        officialFullName: joinName(e.first_name, e.middle_name, e.last_name),
        officialDob: e.date_of_birth || null,
      }),
    },
  },

  // Nigeria
  //   NIN:             https://docs.dojah.io/docs/nigeria/lookup-nin
  //   Driver's licence: https://docs.dojah.io/docs/nigeria/lookup-drivers-license
  //   Voter's ID:       https://docs.dojah.io/docs/nigeria/lookup-voters-id
  NG: {
    national_id: {
      path: '/api/v1/kyc/nin',
      param: 'nin',
      parseEntity: (e) => ({
        officialFullName: joinName(e.first_name, e.middle_name, e.last_name),
        officialDob: e.date_of_birth || null,
      }),
    },
    drivers_license: {
      path: '/api/v1/kyc/dl',
      param: 'license_number',
      // This endpoint's response uses camelCase fields, unlike every other
      // Dojah lookup here — confirmed on the doc page, not a typo.
      parseEntity: (e) => ({
        officialFullName: joinName(e.firstName, e.middleName, e.lastName),
        officialDob: e.birthDate || null, // DD-MM-YYYY per the doc's sample, unlike the YYYY-MM-DD used elsewhere
      }),
    },
    voter_id: {
      path: '/api/v1/kyc/vin',
      param: 'vin',
      parseEntity: (e) => ({
        officialFullName: e.full_name || null,
        officialDob: e.date_of_birth || null,
      }),
    },
  },

  // South Africa — https://docs.dojah.io/docs/southafrica/lookup-national-id
  // (the no-photograph variant — /kyc/id_withphoto also exists but there's
  // no image-capture flow in this backend to make use of the photo)
  ZA: {
    national_id: {
      path: '/api/v1/za/kyc/id',
      param: 'id_number',
      parseEntity: (e) => ({
        officialFullName: e.full_name || joinName(e.first_name, e.middle_name, e.last_name),
        officialDob: e.date_of_birth || null,
      }),
    },
  },

  // Ghana — https://docs.dojah.io/docs/ghana/lookup-card
  // Only first_name/last_name/gender are returned — no middle name, no DOB.
  GH: {
    national_id: {
      path: '/api/v1/gh/kyc/card',
      param: 'id',
      parseEntity: (e) => ({
        officialFullName: joinName(e.first_name, null, e.last_name),
        officialDob: null,
      }),
    },
  },

  // Angola — https://docs.dojah.io/docs/angola/lookup-national-id
  // Only first_name/last_name/active(status) are returned — no middle
  // name, no DOB (same gap as Ghana's card lookup).
  AO: {
    national_id: {
      path: '/api/v1/ao/kyc/nin',
      param: 'id',
      parseEntity: (e) => ({
        officialFullName: joinName(e.first_name, null, e.last_name),
        officialDob: null,
      }),
    },
  },

  // Zimbabwe — https://docs.dojah.io/docs/zimbabwe/lookup-national-id
  ZW: {
    national_id: {
      path: '/api/v1/zw/kyc/nin',
      param: 'id_number',
      parseEntity: (e) => ({
        officialFullName: joinName(e.first_name, null, e.surname),
        officialDob: e.date_of_birth || null,
      }),
    },
  },
};

function joinName(...parts) {
  const s = parts.filter(Boolean).join(' ').trim();
  return s || null;
}

/**
 * @param {string} country - 2-letter country code (creators.kyc_country)
 * @param {string} idType  - our internal enum: national_id | passport | drivers_license | voter_id
 * @returns {object|null} the ENDPOINT_MAP entry, or null if unsupported
 */
function resolveEndpoint(country, idType) {
  const entry = ENDPOINT_MAP[String(country || '').toUpperCase()];
  if (!entry) return null;
  return entry[idType] || null;
}

function isSupported(country, idType) {
  return !!resolveEndpoint(country, idType);
}

// Client-side format sanity check only — used to avoid burning an API call
// on an obviously malformed number. These are general, publicly-known
// national-ID formats, NOT sourced from Dojah's docs (Dojah, unlike Smile
// ID, does not publish per-country ID-number regexes) — so treat these as a
// best-effort convenience, not an authoritative validation.
const ID_NUMBER_REGEX = {
  UG: { national_id: /^[A-Z0-9]{14}$/i },
  KE: { national_id: /^[0-9]{1,9}$/, passport: /^[A-Z0-9]{7,9}$/ },
  NG: { national_id: /^[0-9]{11}$/ },
  ZA: { national_id: /^[0-9]{13}$/ },
  GH: { national_id: /^GHA-?\d{9}-?\d$/i },
};

/**
 * Returns true if there's no known regex for this country/id_type (i.e.
 * "don't know, don't block") or if the number matches.
 */
function isPlausibleIdNumber(country, idType, idNumber) {
  const regex = ID_NUMBER_REGEX[String(country || '').toUpperCase()]?.[idType];
  if (!regex) return true;
  return regex.test(String(idNumber || ''));
}

// ═════════════════════════════════════════════════════════════════════════════
// OUTCOME CLASSIFICATION
// ═════════════════════════════════════════════════════════════════════════════
// Dojah has no per-result "ResultCode" field like Smile ID — success is
// HTTP 200 with the record in `entity`; failure is a non-2xx status with a
// {"error": "..."} body. Status meanings are documented generally at
// https://docs.dojah.io/docs/technical-reference/response-codes ; the
// specific "<ID> not found" 400 shape is confirmed by the BVN lookup's
// documented error example (https://docs.dojah.io/docs/nigeria/validate-bvn),
// which is the only per-endpoint error example Dojah's docs show — every
// other lookup page only documents the success shape, so the classification
// below is the general HTTP contract, not a per-endpoint-confirmed one.
//
// @returns {'valid'|'not_found'|'invalid_format'|'transient_error'|'unknown'}
function classifyHttpError(status, errorMessage) {
  const msg = String(errorMessage || '').toLowerCase();
  switch (status) {
    case 400:
      // The documented "BVN not found" example is itself a 400 — a 400
      // whose message says "not found" means no record, not a bad request.
      return msg.includes('not found') ? 'not_found' : 'invalid_format';
    case 404:
      return 'not_found';
    case 401:
    case 403:
      // Credentials/plan problem — not the applicant's fault, needs an
      // admin to fix, so treat as retry-later rather than a rejection.
      return 'transient_error';
    case 402:
      // Wallet balance too low to run the check.
      return 'transient_error';
    case 424:
      // Dojah's documented "third-party failure" — the upstream government
      // database didn't respond.
      return 'transient_error';
    case 429:
      return 'transient_error';
    case 500:
    case 504:
      return 'transient_error';
    default:
      return 'unknown';
  }
}

// Loose name-match check. A government ID lookup only confirms the ID
// NUMBER exists and returns whatever name is on file — it does not itself
// compare that name to what the creator typed in, so that cross-check is on
// us, using the officialFullName each ENDPOINT_MAP entry's parseEntity()
// extracts from the response.
function namesLooselyMatch(submittedName, officialName) {
  const normalize = (s) => String(s || '')
    .toUpperCase()
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '') // strip accents
    .replace(/[^A-Z ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  const submittedTokens = normalize(submittedName);
  const officialTokens  = normalize(officialName);
  if (!submittedTokens.length || !officialTokens.length) return false;

  const officialSet = new Set(officialTokens);
  const overlap = submittedTokens.filter(t => officialSet.has(t)).length;

  // Require at least 2 shared name tokens (or every token, for a 1-2 word
  // name) — tolerant of middle names/initials/reordering, but not so loose
  // that "John Doe" matches "John Smith".
  const required = Math.min(2, submittedTokens.length);
  return overlap >= required;
}

/**
 * Perform a government ID lookup. Synchronous — Dojah returns the full
 * result in the HTTP response body, no webhook/callback for these endpoints.
 *
 * @param {object} params
 * @param {string} params.country   - 2-letter country code
 * @param {string} params.idType    - national_id | passport | drivers_license | voter_id
 * @param {string} params.idNumber
 * @param {string} [params.submittedFullName] - what the creator typed, for our own name cross-check
 */
async function lookupId({ country, idType, idNumber, submittedFullName }) {
  if (!isConfigured()) {
    throw new Error('DOJAH_APP_ID / DOJAH_SECRET_KEY are not configured.');
  }

  const endpoint = resolveEndpoint(country, idType);
  if (!endpoint) {
    throw new Error(`Dojah has no documented lookup endpoint for country=${country} idType=${idType}.`);
  }

  const headers = authHeaders();

  try {
    const response = await axios.get(`${baseUrl()}${endpoint.path}`, {
      headers,
      params: { [endpoint.param]: String(idNumber) },
    });

    const entity = (response.data || {}).entity || {};
    const { officialFullName, officialDob } = endpoint.parseEntity(entity);

    return {
      outcome: 'valid',
      officialFullName,
      officialDob,
      nameMatch: namesLooselyMatch(submittedFullName, officialFullName),
      raw: response.data,
    };
  } catch (err) {
    if (!err.response) throw err; // network error — let the caller's try/catch handle it

    const status = err.response.status;
    const errorMessage = err.response.data?.error || err.response.data?.message || null;
    const outcome = classifyHttpError(status, errorMessage);

    return {
      outcome,
      officialFullName: null,
      officialDob: null,
      nameMatch: null,
      raw: err.response.data,
      httpStatus: status,
      errorMessage,
    };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// DOCUMENT ANALYSIS — automated KYC for countries ENDPOINT_MAP doesn't cover
// ═════════════════════════════════════════════════════════════════════════════
// See schema_dojah_document_analysis_migration.sql for why this exists:
// ENDPOINT_MAP above only covers 7 countries; every creator elsewhere
// (all of MercadoPago's BR/MX/CO/AR/CL/PE and Xendit's ID/PH/MY/TH/VN/SG
// markets included) has had zero automated check until now.
//
// PRODUCT USED: Dojah's Document Analysis — POST {{baseUrl}}/api/v1/document/analysis,
// which authenticates a photo of the ID document itself (not a
// government-database lookup by ID number), with template coverage across
// 200 countries. Confirmed directly against Dojah's current published API
// reference (request/response tables, not just the truncated sandbox
// sample) on 2026-08-01:
//   https://docs.dojah.io/docs/document-analysis/document-analysis
//
// ⚠ CONFIRMED — this endpoint does NOT return extracted personal data ⚠
// The documented response is a pass/fail authenticity + template-match
// result: entity.status.{overall_status,reason,document_images,text,
// document_type,expiry} and entity.document_type.{document_name,
// document_country_name,document_country_code}. There is no full_name,
// date_of_birth, or any other identity field in the documented response —
// this is different from what the migration's original header comment
// assumed ("OCRs a photo... extracted personal data"). Dojah's separate
// Generic OCR Service (/api/v1/ml/ocr/generic) returns raw unordered text
// blocks from an image, which could in principle be scanned for a name,
// but that's unstructured and unreliable enough that it's not worth wiring
// up for a name cross-check — better to leave name verification to the
// human reviewer for this path, same as an unclear lookupId() result
// already does. So: analyzeDocument() below returns pass/fail + document
// type only; it never claims to know the document holder's name, and
// (as before) never auto-verifies or auto-rejects KYC on its own — the
// caller always leaves the submission pending for manual review.
const DOCUMENT_ANALYSIS_PATH = '/api/v1/document/analysis';

/**
 * Run Dojah's Document Analysis check against a photo of a creator's ID
 * document. Synchronous, same request/response pattern as lookupId().
 *
 * @param {object} params
 * @param {string} params.imageBase64 - base64-encoded photo of the front of
 *   the ID document, with any "data:image/...;base64," prefix already
 *   stripped (Dojah's docs require this). NOT persisted anywhere by this
 *   codebase — sent to Dojah, the extracted result is what gets stored, the
 *   image itself is discarded once this function returns. See
 *   schema_dojah_document_analysis_migration.sql.
 * @param {string} [params.submittedFullName] - unused for now (this endpoint
 *   doesn't return a name to cross-check against); accepted so callers don't
 *   need to change their call site if/when a name check becomes possible.
 */
async function analyzeDocument({ imageBase64 }) {
  if (!isConfigured()) {
    throw new Error('DOJAH_APP_ID / DOJAH_SECRET_KEY are not configured.');
  }
  if (!imageBase64) {
    throw new Error('imageBase64 is required for Dojah document analysis.');
  }

  const headers = authHeaders();

  try {
    const response = await axios.post(
      `${baseUrl()}${DOCUMENT_ANALYSIS_PATH}`,
      {
        input_type:     'base64',
        imagefrontside: imageBase64,
      },
      { headers }
    );

    const entity = (response.data || {}).entity || {};
    const documentName = entity.document_type?.document_name || null;
    // Confirmed: overall_status is an integer, 1 = VALID, 0 = INVALID.
    const passedDojahChecks = entity.status?.overall_status === 1;

    return {
      // Deliberately NOT reusing lookupId()'s 'valid' outcome string —
      // this is an authenticity/template-match signal, not an identity
      // confirmation, so callers should always leave it pending for a
      // human rather than routing it through auto-verify/auto-reject.
      outcome:      passedDojahChecks ? 'document_passed_dojah_checks' : 'document_failed_dojah_checks',
      documentName,
      officialFullName: null, // not returned by this endpoint — see caveat above
      officialDob:       null, // not returned by this endpoint — see caveat above
      nameMatch:          null, // no name data to compare against
      raw: response.data,
    };
  } catch (err) {
    if (!err.response) throw err; // network error — let the caller's try/catch handle it

    const status = err.response.status;
    const errorMessage = err.response.data?.error || err.response.data?.message || null;

    return {
      outcome: classifyHttpError(status, errorMessage),
      documentName: null,
      officialFullName: null,
      officialDob: null,
      nameMatch: null,
      raw: err.response.data,
      httpStatus: status,
      errorMessage,
    };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// LIVENESS + SELFIE/ID FACE MATCH — biometric layer on top of document analysis
// ═════════════════════════════════════════════════════════════════════════════
// analyzeDocument() above only ever confirms the ID *document* looks
// authentic — it says nothing about whether the person submitting it is who
// they claim to be, or even a real person physically present at submission
// time (a photo of a photo, or someone else's ID entirely, would still
// "pass" it). These two additional Dojah products close that gap and are
// both confirmed against Dojah's current published API reference (request/
// response tables, not the truncated sandbox samples) on 2026-08-01:
//
//   Liveness Check      — POST {{baseUrl}}/api/v1/ml/liveness/
//     https://docs.dojah.io/docs/biometrics/liveness-check
//     Confirms the selfie is of a real, physically-present person (not a
//     photo/print/screen) via entity.liveness.{liveness_check,
//     liveness_probability}. liveness_probability is 0-100; the docs are
//     explicit that liveness_check is just that same score thresholded at
//     50, so we pass the boolean straight through rather than re-deriving it.
//
//   Selfie Photo ID Verification — POST {{baseUrl}}/api/v1/kyc/photoid/verify
//     https://docs.dojah.io/docs/globalverification/selfie-photo-id
//     Matches the face in a selfie against the face on the submitted ID
//     photo, via entity.selfie.{confidence_value,match}. Optionally accepts
//     first_name/last_name and, if given, ALSO returns whether those match
//     what's on the document — unlike analyzeDocument(), this endpoint DOES
//     give us a name cross-check for the no-lookup-coverage countries.
//
// ⚠ ONE DOCUMENTED INCONSISTENCY, RESOLVED DELIBERATELY ⚠
// The page's prose note says "a confidence value from 60 and above shows a
// successful match", but its own Response Fields table says
// entity.selfie.match is "true if confidence_value >= 90" — a straight
// contradiction within the same page. Rather than pick one of the two
// numbers ourselves, we use entity.selfie.match as-is: it's the field Dojah
// itself computes and returns, so whichever threshold Dojah actually applies
// server-side is baked into it already. We never recompute a match verdict
// from confidence_value locally.
//
// NEITHER of these auto-verifies or auto-rejects KYC on its own, same
// posture as analyzeDocument() and for the same reason: a passed liveness +
// face-match check is real evidence, stronger than document analysis alone,
// but it's still a biometric-similarity score rather than a government
// database record — the kind of signal this codebase has consistently
// treated as "make the human reviewer's job fast" rather than "replace the
// human reviewer" (see lookupId()'s name-mismatch branch in
// routes/payouts.js for the same call on a stronger signal). If auto-verify
// on a combined liveness+match+name-match pass is ever wanted, that's a
// deliberate policy change to make explicitly in routes/payouts.js, not a
// side effect of adding these two functions.
const LIVENESS_PATH        = '/api/v1/ml/liveness/';
const SELFIE_PHOTOID_PATH  = '/api/v1/kyc/photoid/verify';

/**
 * Run Dojah's Liveness Check against a selfie image.
 * @param {object} params
 * @param {string} params.imageBase64 - base64-encoded selfie, prefix already
 *   stripped. Not persisted anywhere by this codebase — same discard-after-use
 *   handling as analyzeDocument()'s ID photo.
 */
async function checkLiveness({ imageBase64 }) {
  if (!isConfigured()) {
    throw new Error('DOJAH_APP_ID / DOJAH_SECRET_KEY are not configured.');
  }
  if (!imageBase64) {
    throw new Error('imageBase64 is required for Dojah liveness check.');
  }

  const headers = authHeaders();

  try {
    const response = await axios.post(
      `${baseUrl()}${LIVENESS_PATH}`,
      { image: imageBase64 },
      { headers }
    );

    const entity = (response.data || {}).entity || {};
    const liveness = entity.liveness || {};
    const face     = entity.face || {};

    return {
      outcome:            liveness.liveness_check ? 'liveness_passed' : 'liveness_failed',
      livenessProbability: typeof liveness.liveness_probability === 'number' ? liveness.liveness_probability : null,
      faceDetected:        face.face_detected === true,
      multifaceDetected:   face.multiface_detected === true,
      raw: response.data,
    };
  } catch (err) {
    if (!err.response) throw err; // network error — let the caller's try/catch handle it

    const status = err.response.status;
    const errorMessage = err.response.data?.error || err.response.data?.message || null;

    return {
      outcome: classifyHttpError(status, errorMessage),
      livenessProbability: null,
      faceDetected: null,
      multifaceDetected: null,
      raw: err.response.data,
      httpStatus: status,
      errorMessage,
    };
  }
}

/**
 * Match a selfie against the face on a submitted ID document photo, and
 * (best-effort) cross-check a name against what's printed on that document.
 *
 * @param {object} params
 * @param {string} params.selfieImageBase64 - base64 selfie, prefix stripped.
 * @param {string} params.idImageBase64 - base64 photo of the ID DOCUMENT
 *   (not a face) — see the Dojah doc's own warning that this is a common
 *   integration mistake to swap.
 * @param {string} [params.submittedFullName] - split on whitespace into
 *   first_name (first token) / last_name (remaining tokens) for Dojah's
 *   optional name-match fields. This is a heuristic, not a proper name
 *   parser — multi-word first names or single-word full names will split
 *   imperfectly, same caveat this file's namesLooselyMatch() already lives
 *   with for lookupId(). Omitted entirely (not sent) if there's nothing to
 *   split into at least two tokens, so Dojah is never sent a blank field.
 */
async function verifySelfieWithId({ selfieImageBase64, idImageBase64, submittedFullName }) {
  if (!isConfigured()) {
    throw new Error('DOJAH_APP_ID / DOJAH_SECRET_KEY are not configured.');
  }
  if (!selfieImageBase64 || !idImageBase64) {
    throw new Error('selfieImageBase64 and idImageBase64 are both required for Dojah selfie/ID verification.');
  }

  const headers = authHeaders();
  const body = { selfie_image: selfieImageBase64, photoid_image: idImageBase64 };

  const tokens = String(submittedFullName || '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    body.first_name = tokens[0];
    body.last_name  = tokens.slice(1).join(' ');
  }

  try {
    const response = await axios.post(
      `${baseUrl()}${SELFIE_PHOTOID_PATH}`,
      body,
      { headers }
    );

    const selfie = (response.data || {}).entity?.selfie || {};

    // Only meaningful when we actually sent first_name/last_name above —
    // otherwise Dojah has nothing to compare and these fields are absent.
    const nameMatch = (tokens.length >= 2 && selfie.first_name && selfie.last_name)
      ? (selfie.first_name.match === true && selfie.last_name.match === true)
      : null;

    return {
      outcome:          selfie.match === true ? 'selfie_matched_id' : 'selfie_did_not_match_id',
      matchConfidence:  typeof selfie.confidence_value === 'number' ? selfie.confidence_value : null,
      nameMatch,
      documentCardType: selfie.card_type || null,
      idImageBlurry:    selfie.photoId_image_blurry === true,
      selfieImageBlurry: selfie.selfie_image_blurry === true,
      raw: response.data,
    };
  } catch (err) {
    if (!err.response) throw err; // network error — let the caller's try/catch handle it

    const status = err.response.status;
    const errorMessage = err.response.data?.error || err.response.data?.message || null;

    return {
      outcome: classifyHttpError(status, errorMessage),
      matchConfidence: null,
      nameMatch: null,
      documentCardType: null,
      idImageBlurry: null,
      selfieImageBlurry: null,
      raw: err.response.data,
      httpStatus: status,
      errorMessage,
    };
  }
}

/**
 * Convenience wrapper for the common call site (routes/payouts.js KYC
 * submit): runs both biometric checks together and returns both results, so
 * callers don't need to sequence/await two calls themselves. The two Dojah
 * requests run in parallel — they're independent products, not a
 * request/response chain — so a failure in one doesn't block the other from
 * completing; each result is classified on its own via the same
 * per-function try/catch as checkLiveness()/verifySelfieWithId() above.
 */
async function runBiometricCheck({ selfieImageBase64, idImageBase64, submittedFullName }) {
  const [liveness, selfieMatch] = await Promise.all([
    checkLiveness({ imageBase64: selfieImageBase64 }),
    verifySelfieWithId({ selfieImageBase64, idImageBase64, submittedFullName }),
  ]);
  return { liveness, selfieMatch };
}

// ═══════════════════════════════════════════════════════════════════════════
// eKYC WIDGET — hosted verification flow, any country
// ═══════════════════════════════════════════════════════════════════════════
// Unlike everything above (a single backend REST call per check), the eKYC
// Widget is a hosted, client-side flow: the creator goes through it in their
// browser (via the CDN-hosted widget.js + the app's public key/app ID —
// never the secret key, which stays server-side only), Dojah extracts the
// ID's name/DOB via OCR, runs document authenticity + liveness + selfie/ID
// face-match, and (where a government-ID lookup exists for that country)
// cross-checks it against the database too. Crucially this does NOT depend
// on ENDPOINT_MAP / the 7-country lookup coverage — OCR extraction and
// biometric checks work the same for every country, so this is the path
// that removes the country limit entirely.
//
// Docs (fetched live while building this):
//   JS widget setup / config / callbacks / verification statuses:
//     https://docs.dojah.io/sdks/javascript-library
//   Webhook subscription, payload shape (no `entity` wrapper), statuses:
//     https://docs.dojah.io/docs/technical-reference/subscribe-to-service
//   Webhook signature verification (HMAC-SHA256, x-dojah-signature header):
//     https://docs.dojah.io/docs/technical-reference/verify-events
//   Re-fetching verification details by reference_id (image links expire in
//   1hr, so this is also how a delayed/missed webhook gets reconciled):
//     https://docs.dojah.io/docs/technical-reference/get-verification-details
//
// Dojah's own docs are explicit that the SDK's onSuccess/onError/onClose
// callbacks must NEVER be trusted for the actual decision — only "the user
// finished the steps", not "the user passed". The only two sources of
// truth are the signed webhook and this verification-details lookup.

const WIDGET_VERIFICATION_PATH = '/api/v1/kyc/verification';

/**
 * Fetch the current state of a widget verification by reference_id — used
 * both to reconcile a webhook that hasn't arrived yet (creator polling
 * GET /api/payouts/kyc/widget/status) and by admins re-checking a stuck
 * submission. Synchronous REST call, unlike the widget flow itself.
 * https://docs.dojah.io/docs/technical-reference/get-verification-details
 */
async function getWidgetVerificationDetails({ referenceId }) {
  if (!isConfigured()) {
    return { outcome: 'not_configured', errorMessage: 'Dojah is not configured.' };
  }
  if (!referenceId) {
    throw new Error('referenceId is required for getWidgetVerificationDetails.');
  }
  try {
    const response = await axios.get(`${baseUrl()}${WIDGET_VERIFICATION_PATH}`, {
      headers: authHeaders(),
      params: { reference_id: referenceId },
      timeout: 15000,
    });
    return parseWidgetNotification(response.data || {});
  } catch (err) {
    if (!err.response) throw err; // network error — let the caller's try/catch handle it

    const status = err.response.status;
    const errorMessage = err.response.data?.error || err.response.data?.message || null;

    return {
      outcome: classifyHttpError(status, errorMessage),
      referenceId,
      verificationStatus: null,
      overallStatus: false,
      idCheckPassed: false,
      selfieCheckPassed: false,
      officialFullName: null,
      officialDob: null,
      documentType: null,
      documentCountry: null,
      raw: err.response.data,
      httpStatus: status,
      errorMessage,
    };
  }
}

/**
 * Normalizes a widget notification payload — same shape whether it arrived
 * via webhook (top-level, no `entity` wrapper — see subscribe-to-service
 * docs) or via GET verification-details (also top-level, per that page's
 * sample response). Deliberately does NOT decide verified/rejected — same
 * non-decisional contract as analyzeDocument()/lookupId() — the caller
 * (webhook handler or /kyc/widget/status route) makes that call.
 */
function parseWidgetNotification(payload) {
  const idData     = payload?.data?.id?.data?.id_data || {};
  const idImageData = payload?.data?.id?.data || {};
  const idStatus    = payload?.data?.id?.status === true;
  const selfieStatus = payload?.data?.selfie?.status === true;
  const verificationStatus = payload?.verification_status || null; // Ongoing/Completed/Pending/Failed/Abandoned

  const officialFullName = joinName(idData.first_name, idData.middle_name, idData.last_name) || null;

  return {
    referenceId:        payload?.reference_id || null,
    verificationStatus, // Dojah's own top-level status for the whole flow
    overallStatus:       payload?.status === true, // top-level boolean, per docs
    idCheckPassed:        idStatus,
    selfieCheckPassed:     selfieStatus,
    officialFullName,
    officialDob:           idData.date_of_birth || null,
    documentType:          idData.document_type || null,
    documentCountry:       payload?.data?.countries?.data?.country || null,
    // Dojah's own docs warn these expire ~1hr after being issued — NEVER
    // persist them (schema_dojah_widget_kyc_migration.sql deliberately has
    // no column for them). Only meant to be read once, right after this
    // function runs, and shown to whoever asked for them (the admin image
    // review route re-fetches a fresh set on every open for exactly this
    // reason — see routes/admin.js GET /kyc/:username/widget-images).
    idImageUrl:            idImageData.id_url || null,
    idBackImageUrl:        idImageData.back_url || null,
    selfieImageUrl:         payload?.data?.selfie?.data?.selfie_url || null,
    raw: payload,
  };
}

/**
 * Verify a Dojah webhook is authentic before acting on it.
 * HMAC-SHA256 of the *raw* request body (not the parsed/re-serialized
 * object — key order/whitespace differences would break the hash), signed
 * with the app's Dojah secret key, sent in the x-dojah-signature header as
 * a hex digest. https://docs.dojah.io/docs/technical-reference/verify-events
 *
 * Fails closed: any missing secret/header/malformed hex returns false
 * rather than throwing, same convention as the other provider signature
 * verifiers in routes/webhooks.js.
 */
function verifyWidgetWebhookSignature(rawBody, signatureHeader) {
  const secret = process.env.DOJAH_SECRET_KEY;
  if (!secret || !rawBody || !signatureHeader) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(
      Buffer.from(expected, 'hex'),
      Buffer.from(signatureHeader, 'hex')
    );
  } catch {
    // Buffer.from throws on non-hex/wrong-length input — not a valid signature.
    return false;
  }
}

module.exports = {
  isConfigured,
  isSupported,
  isPlausibleIdNumber,
  resolveEndpoint,
  classifyHttpError,
  namesLooselyMatch,
  lookupId,
  analyzeDocument,
  checkLiveness,
  verifySelfieWithId,
  runBiometricCheck,
  getWidgetVerificationDetails,
  parseWidgetNotification,
  verifyWidgetWebhookSignature,
  // Exported for scripts/subscribeDojahWebhook.js — reuses the exact same
  // sandbox/production URL + AppId/Authorization header logic every other
  // Dojah call in this file already uses, rather than duplicating it.
  baseUrl,
  authHeaders,
};
