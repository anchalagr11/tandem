-- Weeks 6-7: stale re-checks, receipts for undo, and the outbox for outside actions.

ALTER TABLE proposals ADD COLUMN IF NOT EXISTS revision int NOT NULL DEFAULT 1;
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS stale_changes jsonb NOT NULL DEFAULT '[]';
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS receipt jsonb;
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS undone_by text;
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS undone_at timestamptz;
CREATE INDEX IF NOT EXISTS proposals_status ON proposals (status);

-- Outside actions (e.g. a message to team chat) wait here after the board
-- change is applied. A worker sends them with retries; the idempotency key
-- (proposal id + action index) goes out with every attempt so a receiver
-- can drop duplicates. Items that keep failing end up `dead`: the holding
-- queue a person can retry from.
CREATE TABLE IF NOT EXISTS outbox (
  id               uuid PRIMARY KEY,
  board            text NOT NULL,
  proposal_id      uuid NOT NULL,
  idx              int NOT NULL,
  kind             text NOT NULL,
  target           text NOT NULL,
  payload          jsonb NOT NULL,
  idempotency_key  text NOT NULL UNIQUE,
  status           text NOT NULL,   -- pending | sending | sent | dead | cancelled
  attempts         int NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  errors           jsonb NOT NULL DEFAULT '[]',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz
);
CREATE INDEX IF NOT EXISTS outbox_due ON outbox (next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS outbox_board ON outbox (board, created_at DESC);
CREATE INDEX IF NOT EXISTS outbox_proposal ON outbox (proposal_id);
