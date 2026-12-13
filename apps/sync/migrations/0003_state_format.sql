-- Which Yjs encoding the bytes in `state` are in (ADR 0016).
--
--   1  the original update format, which is what the browser and the WebSocket speak
--   2  the denser "v2" format: the same information, 23% to 59% smaller in measurements (the saving
--      is largest for text typed one character at a time, which is how people type)
--
-- Every row written before this migration is format 1, which is the default, so nothing changes until a
-- row is saved again (it is then written in the configured format) or `node dist/compact.js` converts it.
-- Adding a column with a constant default does not rewrite the table.
--
-- Version history has the same column: a version is "exactly what document_state holds, frozen".
ALTER TABLE document_state
    ADD COLUMN format smallint NOT NULL DEFAULT 1 CHECK (format IN (1, 2));

ALTER TABLE document_versions
    ADD COLUMN format smallint NOT NULL DEFAULT 1 CHECK (format IN (1, 2));
