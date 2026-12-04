-- Version history: saved points in a document's life that people can look at and go back to.
--
-- Owned by the sync service, like document_state: only this service understands `state`
-- (a complete Yjs state, exactly what document_state holds, frozen at one moment).
--
--   kind 'auto'            taken by the server while people edit (see src/db/document-store.ts)
--   kind 'named'           saved on purpose by an editor, with a label ("Draft for review")
--   kind 'before-restore'  taken by the server just before a restore replaces the content, so
--                          a restore can itself be undone
--
-- Two times, because they mean different things:
--   captured_at  when the CONTENT was the document's state. Shown to people, and what lists are sorted by.
--   created_at   when this row was inserted. Drives "at most one automatic snapshot per interval".
--
-- There is deliberately no foreign key to document_state: a version can be saved for a document
-- whose first save has not happened yet (a named version a second after creating the document).
CREATE TABLE document_versions (
    id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    document_id     uuid        NOT NULL,
    kind            text        NOT NULL CHECK (kind IN ('auto', 'named', 'before-restore')),
    label           text        CHECK (label IS NULL OR char_length(label) BETWEEN 1 AND 100),
    state           bytea       NOT NULL,
    -- sha256 of `state`, so "is this already in the history?" needs no comparison of megabytes.
    state_hash      bytea       NOT NULL,
    bytes           integer     NOT NULL CHECK (bytes >= 0),
    created_by_id   text,
    created_by_name text,
    captured_at     timestamptz NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    CHECK (kind <> 'named' OR label IS NOT NULL)
);

CREATE INDEX document_versions_by_document
    ON document_versions (document_id, captured_at DESC, created_at DESC);
