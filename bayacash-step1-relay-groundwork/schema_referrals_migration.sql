-- BayaCash — Creator referrals migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- Each creator gets a lazily-assigned referral_code (added to the existing
-- creators table). A referral is recorded once at signup (services/db.js
-- recordReferralSignup, called from routes/auth.js registration when a
-- ?ref=<code> was present) and becomes reward-eligible once the referred
-- creator completes their first successful payout — see
-- services/referrals.js for the reward-granting sweep.

ALTER TABLE creators ADD COLUMN IF NOT EXISTS referral_code TEXT UNIQUE;

CREATE TABLE IF NOT EXISTS creator_referrals (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    referrer_creator_id   UUID REFERENCES creators(id) NOT NULL,
    referred_creator_id   UUID UNIQUE REFERENCES creators(id) NOT NULL,
    status                TEXT NOT NULL DEFAULT 'pending'
                              CHECK (status IN ('pending', 'rewarded')),
    reward_granted        BOOLEAN NOT NULL DEFAULT false,
    rewarded_at           TIMESTAMPTZ,
    created_at            TIMESTAMPTZ DEFAULT now(),

    CONSTRAINT chk_no_self_referral CHECK (referrer_creator_id != referred_creator_id)
);

CREATE INDEX IF NOT EXISTS idx_creator_referrals_referrer
  ON creator_referrals(referrer_creator_id, created_at DESC);

-- Sweep query in services/referrals.js: unrewarded referrals whose
-- referred creator has since completed a payout.
CREATE INDEX IF NOT EXISTS idx_creator_referrals_unrewarded
  ON creator_referrals(referred_creator_id) WHERE reward_granted = false;
