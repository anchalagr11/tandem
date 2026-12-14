CREATE TABLE IF NOT EXISTS proposals (
  id                 uuid PRIMARY KEY,
  board              text NOT NULL,
  request            text NOT NULL,
  requested_by       text NOT NULL,
  planner            text NOT NULL,
  status             text NOT NULL,          -- drafting | pending | applying | applied | rejected | failed
  summary            text,
  ops                jsonb NOT NULL DEFAULT '[]',
  preview            jsonb NOT NULL DEFAULT '[]',
  base_fingerprints  jsonb NOT NULL DEFAULT '{}',
  error              text,
  decided_by         text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  decided_at         timestamptz,
  finished_at        timestamptz
);
CREATE INDEX IF NOT EXISTS proposals_board_created ON proposals (board, created_at DESC);
