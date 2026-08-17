// services/sseTickets.js
//
// Browsers' native EventSource() can't set an Authorization header, so an
// SSE endpoint that needs to know *who* is connecting has to authenticate
// some other way. The common shortcut — put the actual JWT in the URL's
// query string — is deliberately avoided here: that JWT is long-lived
// (same one used for every other API call) and a query string routinely
// ends up in server access logs, browser history, and any reverse-proxy
// logs in between, none of which should ever hold a bearer token capable
// of full account access.
//
// Instead: an already-authenticated request (normal Authorization header)
// mints a one-time, short-lived, single-purpose ticket via POST; the
// EventSource connection then presents *that* in its query string instead.
// A leaked ticket is worth at most 30 seconds and exactly one connection
// attempt — a meaningfully smaller blast radius than a leaked JWT.
//
// Used by GET /api/messages/events (creator) and GET /api/messages/fan/events
// (fan) in routes/messages.js. Same in-memory-only scope/limitation as
// services/alertBus.js and services/messageBus.js — fine for a single
// instance; a multi-instance deployment would need these in Redis instead,
// since a ticket minted on instance A must be consumable on whichever
// instance the SSE connection happens to land on.

const crypto = require('crypto');

const TICKET_TTL_MS = 30_000;

// ticket -> { kind: 'creator' | 'fan', identity: string, expiresAt: number }
const tickets = new Map();

let sweepTimer = null;

function sweepExpired() {
  const now = Date.now();
  for (const [ticket, entry] of tickets) {
    if (entry.expiresAt <= now) tickets.delete(ticket);
  }
}

// Lazily starts a periodic sweep so expired-but-never-consumed tickets
// (e.g. a POST that mints one but whose EventSource never actually
// connects) don't accumulate in memory forever. Cheap and idempotent to
// call — only the first call actually schedules anything.
function ensureSweepScheduled() {
  if (sweepTimer) return;
  sweepTimer = setInterval(sweepExpired, TICKET_TTL_MS);
  sweepTimer.unref?.(); // never keep the process alive on its own
}

/**
 * Mints a one-time ticket for `identity` (a creator username or fan id).
 * @param {'creator'|'fan'} kind
 * @param {string} identity
 * @returns {string} ticket
 */
function issueTicket(kind, identity) {
  ensureSweepScheduled();
  const ticket = crypto.randomBytes(24).toString('base64url');
  tickets.set(ticket, { kind, identity, expiresAt: Date.now() + TICKET_TTL_MS });
  return ticket;
}

/**
 * Validates and immediately consumes a ticket (single-use — a second
 * attempt with the same value always fails, even within the TTL window).
 * @param {'creator'|'fan'} kind
 * @param {string} ticket
 * @returns {string|null} the identity the ticket was issued for, or null
 */
function consumeTicket(kind, ticket) {
  if (!ticket) return null;
  const entry = tickets.get(ticket);
  if (!entry) return null;
  tickets.delete(ticket); // single-use regardless of outcome below
  if (entry.kind !== kind) return null;
  if (entry.expiresAt <= Date.now()) return null;
  return entry.identity;
}

function ticketCount() {
  return tickets.size;
}

module.exports = { issueTicket, consumeTicket, ticketCount };
