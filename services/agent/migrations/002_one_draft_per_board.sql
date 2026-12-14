-- At most one agent run per board at a time. The agent service relies on
-- this to reserve a board atomically when it starts drafting.
CREATE UNIQUE INDEX IF NOT EXISTS proposals_one_draft_per_board
  ON proposals (board) WHERE status = 'drafting';
