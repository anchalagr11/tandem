-- Weeks 9-10: partial approval. The changes a person left out when approving
-- only some of a proposal, kept so the card and the audit log can show them.
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS skipped jsonb NOT NULL DEFAULT '[]';
