-- Week 5: rule-checker results, per-board agent switch, append-only audit log.

ALTER TABLE proposals ADD COLUMN IF NOT EXISTS violations jsonb NOT NULL DEFAULT '[]';
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS usage jsonb NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS board_settings (
  board          text PRIMARY KEY,
  agent_enabled  boolean NOT NULL DEFAULT true,
  updated_by     text,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  board        text NOT NULL,
  actor        text NOT NULL,
  action       text NOT NULL,
  proposal_id  uuid,
  details      jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS audit_log_board_at ON audit_log (board, at DESC);

-- The log can only be added to. Any UPDATE, DELETE or TRUNCATE fails,
-- whoever runs it, short of dropping the trigger itself.
CREATE OR REPLACE FUNCTION audit_log_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only (% refused)', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_log_no_update ON audit_log;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();

DROP TRIGGER IF EXISTS audit_log_no_truncate ON audit_log;
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();
