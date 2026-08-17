// services/payoutErrors.js
//
// A single shared error class used across every payout provider module and
// the retry queue, so both sides agree on what "don't bother retrying this"
// means without importing each other in a circle.
//
// THE DISTINCTION:
//   PermanentPayoutError — the disbursement will NEVER succeed no matter
//     how many times it's retried, because something about the request
//     itself (or the platform's config) is wrong: a missing provider API
//     key, a malformed payout handle, an unsupported account format. Retrying
//     these on a timer just wastes cycles and delays the creator finding out
//     their money bounced. These fail immediately — same as today's behavior.
//
//   Anything else (plain Error, axios network errors, provider 5xx/429,
//     timeouts) — treated as TRANSIENT by default. The provider or network
//     had a bad moment; trying again in a few minutes has a real chance of
//     working. These go into the retry queue instead of immediately
//     reversing the creator's balance.
//
// Defaulting unclassified errors to "transient" is the safer failure mode:
// worst case, a genuinely permanent bug gets retried a handful of times
// before exhausting the queue (see MAX_ATTEMPTS in payoutRetryQueue.js) and
// still reverses the balance in the end — it just takes longer to surface.
// The alternative default (treat unknown errors as permanent) would risk
// instantly refunding a creator for what was actually just a network blip,
// which is the worse outcome.
class PermanentPayoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PermanentPayoutError';
    this.isPermanentPayoutError = true;
  }
}

module.exports = { PermanentPayoutError };
