-- 003_outbox_claimed_at: remembers when an outbox row entered 'sending' so a host crash cannot strand it
-- forever (plan 4.10, BACKEND-REMAINING 1.12). claimOutbox sets it; recoverStuckSends uses it.
-- RLS needs no change: outbox keeps ENABLE + FORCE and its one tenant policy from 001 (the column inherits).

ALTER TABLE outbox ADD COLUMN claimed_at timestamptz;

-- Backfill: rows already 'sending' from before this migration are treated as claimed at their last touch,
-- so a recovery run sees them as stuck instead of never.
UPDATE outbox SET claimed_at = not_before WHERE status = 'sending' AND claimed_at IS NULL;

-- Recovery scans 'sending' rows of one session by claim time.
CREATE INDEX outbox_sending_claimed ON outbox (session_id, claimed_at) WHERE status = 'sending';
