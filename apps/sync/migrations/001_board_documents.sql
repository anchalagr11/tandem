-- One row per board: the full Yjs document state, merged on every store.
CREATE TABLE IF NOT EXISTS board_documents (
  name        text PRIMARY KEY,
  data        bytea NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
