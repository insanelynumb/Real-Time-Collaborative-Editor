-- The persisted state of every document: the binary Yjs state, which is the source of
-- truth. HTML / JSON / search text are derived from it and can always be regenerated.
--
-- Owned by the sync service (migrations live here, not in Django). Django never writes
-- to this table and never interprets `state`.
CREATE TABLE document_state (
    document_id uuid        PRIMARY KEY,
    state       bytea       NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
