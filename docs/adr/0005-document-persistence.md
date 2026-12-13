# 0005. Persist each document as one merge-safe Yjs state row; the sync service owns its schema

- Status: Accepted
- Date: 2026-11-25

## Context

Phase 1 must make documents survive reloads, restarts and crashes. The binary Yjs state is the source of truth ([ADR 0001](0001-yjs-crdt-for-document-sync.md)); HTML, JSON and search text are derived. We need to decide how to store that state, who owns the table, and how saves behave when things go wrong.

Facts measured while building this (not assumed):

- **`Y.mergeUpdates` is order-sensitive for size, not for content.** Where updates overlap, the *first* argument wins. Merging `[stored, incoming]` re-inflated a document that had deleted 4,980 of 5,000 characters from 61 bytes back to 5,024 bytes. Merging `[incoming, stored]` kept it at 61.
- **Hocuspocus silently ignores an `onLoadDocument` result that fails `instanceof Uint8Array`.** A `Buffer` from `pg` fails that check in any other JavaScript realm (for example a jsdom test environment), and the document opens *empty* with no error.
- A failing `onStoreDocument` keeps the document in memory and retries on the next save, so edits are not lost during a database outage.

## Decision

**One row per document.**

```sql
document_state (document_id uuid PRIMARY KEY, state bytea NOT NULL,
                created_at timestamptz, updated_at timestamptz)
```

`state` is exactly what `Y.encodeStateAsUpdate` produced, never rebuilt from JSON or HTML (rebuilding creates a *new* history and duplicates content on the next connect).

**Merge-safe saves.** A save inserts if the row is new (`ON CONFLICT DO NOTHING`, race-free); otherwise it locks the row (`SELECT … FOR UPDATE`) and writes `Y.mergeUpdates([incoming, stored])`. A stale writer, such as a second node that has not seen the latest edits, can therefore never erase stored data, and concurrent savers serialise. **The incoming state goes first**, to keep garbage-collected size.

**Loading returns a plain `Uint8Array`** (a zero-copy view), never a `Buffer`.

**New documents are seeded by the server**, once, with a single empty paragraph. If clients created it, several clients opening a new document at the same moment would each add a paragraph.

**Document ids are lowercase canonical UUIDs**, validated before any database access and shared between browser and server through `@collab/editor-schema`. Lowercase matters because Postgres normalises a `uuid` column, so `ABC…` and `abc…` would be one row but two live in-memory documents.

**The sync service owns its schema and migrations** (`apps/sync/migrations/NNNN_name.sql`, applied by `node dist/migrate.js`). The runner applies each file in its own transaction, serialises concurrent runners with a Postgres advisory lock, and stores a checksum so editing an already-applied file is an error. Django migrations stay separate, so each service can be developed and tested without the other.

**Saves are debounced** (2 s after quiet, 10 s at most), flushed on graceful shutdown, and retried on failure.

## Alternatives considered

- **Append-only update log plus snapshots.** Needed eventually for version history and large documents, but strictly more machinery (compaction, replay). Deferred to Phases 3 and 4; the single row is a valid starting point for both.
- **Django owns the table (migrations or an unmanaged model).** One migration tool, but couples the sync service's tests and releases to Django and blurs which service owns the data.
- **Store HTML or JSON and rebuild the document on connect.** Rejected: it duplicates content and breaks merging.
- **Overwrite instead of merge on save.** Smaller and simpler, but a stale writer could silently erase newer edits.

## Consequences

- Persistence, restart durability, flush-on-shutdown and survival of a database outage are covered by tests against a real Postgres.
- The state only ever grows: `mergeUpdates` does not garbage-collect, and nothing compacts it yet. A compaction job is a Phase 4 task. Every save rewrites the whole row, which the debounce keeps affordable for ordinary documents. *(Update, Phase 4: measured, this overstated it. The stored row is already about the size of the live document, because the incoming state is merged first; the real saving is a denser encoding, and most bytes are in saved versions. See [ADR 0016](0016-storage-format-and-load-shedding.md).)*
- A separate, least-privilege database role for the sync service is not in place yet (local development uses one superuser). It was not done in Phase 2; it is tracked for Phases 4 and 5.
- Two migration systems exist (`django_migrations` and `sync_schema_migrations`). Production must run both as release steps before starting the new version.
- The one-time legacy import never touches a document that already exists, because a merge-safe save onto an existing document would *union* the old content in and duplicate text.
