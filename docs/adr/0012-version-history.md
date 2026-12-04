# 0012. Version history: automatic and named versions, restored as a forward edit

- Status: Accepted
- Date: 2026-12-03

## Context

People need to go back: to see what a document said yesterday, to name a moment ("sent to the client"), and to undo a bad edit, a deletion, or someone else's mess. Several facts shape how that can work:

- A Yjs document **garbage-collects deleted content**. The current state cannot be rewound, so a past state exists only if it was **saved as a whole** at the time. A version is therefore a full snapshot (`Y.encodeStateAsUpdate`), which is complete and loadable on its own.
- Saving a document replaces the stored row. The moment worth keeping is the state **just before** a destructive save, not the state after it.
- "Restore" must not disconnect people or break what they are doing. Replacing the whole Yjs document, or deleting and re-inserting all its content, would move everyone's cursor to the start and would conflict with anything typed at that moment.
- Facts verified in the installed libraries while building (not assumed from documentation):
  - Hocuspocus 4.9.0 **does not await** the `onStateless` hook. A hook that throws becomes an *unhandled rejection*, which `apps/sync/src/index.ts` treats as fatal and exits on. One bad message must never be able to do that.
  - `y-prosemirror`'s `prosemirrorJSONToYXmlFragment` **diffs structurally** against what is already in the fragment, even with no prior mapping: unchanged blocks keep their Yjs identity and only the differences become Yjs operations. A test using a Yjs relative position (a cursor) in an unchanged paragraph shows it survives a restore, and fails if the content is deleted and re-inserted instead.
  - A transaction with a `{ source: 'local' }` origin is broadcast to every connection and triggers the normal debounced save.
  - Stateless messages arrive on the connection that was authenticated, so the role in the signed ticket is what decides what a message may do.

## Decision

### What is stored

Table `document_versions` (migration `0002`), owned by the sync service. One row per version: the **full Yjs state** (`bytea`), its SHA-256 (`state_hash`), size, kind, optional label (1 to 100 characters, required for named versions by a `CHECK`), who made it (`created_by_id`, `created_by_name`: a name, so history stays readable if the account is later renamed or removed), `captured_at` (when the *content* was current, shown to people and used to sort) and `created_at` (when the row was inserted, used by the interval rule).

Kinds: `auto` (the server keeps it), `named` (a person chose to), `before-restore` (the safety copy made by a restore).

There is deliberately **no foreign key** to `document_state` (the same reason as in [ADR 0005](0005-document-persistence.md)); every query is scoped by `document_id`, so a version id from one document can never reach another document's history.

### Automatic versions

When a save is about to replace a stored state, that **old state** is kept as an `auto` version if both hold: it is not already in the history (hash match), and at least `SYNC_VERSION_AUTO_INTERVAL_SECONDS` (default 600; `0` turns this off) has passed since the history was last added to, or, for a document with no history yet, since the document was created.

Why this shape:

- Keeping the state being **replaced** captures the good state right before a destructive edit.
- The interval is measured from the last version's `created_at`, not from the content's time, so editing in bursts does not leave a near-duplicate at the start of each burst.
- It runs **inside the save transaction after the row is locked** (`SELECT ... FOR UPDATE`), so two saves cannot both decide to snapshot, and a snapshot exists only if the save that caused it committed.
- It sits inside a **`SAVEPOINT`**. If keeping a version fails (full disk, a bug), the savepoint is rolled back, the failure is logged, and **the save still happens**. Without the savepoint, one failed statement would abort the whole transaction and lose the user's edit. A test makes only the version insert fail and shows the save succeeds; removing the `ROLLBACK TO SAVEPOINT` makes that test fail.
- Retention: the newest `SYNC_VERSION_AUTO_MAX` (default 100) automatic versions are kept; the oldest are deleted by the same transaction.

### Named versions

Made from the **live in-memory document**, not the database row, which can be several seconds behind what is on screen. The page waits for "no unsynced changes" before offering to save, so the version contains what the person typed. Names are normalised: one line, control, zero-width and bidirectional-override characters removed, NFC, 1 to 100 characters. At most `SYNC_VERSION_NAMED_MAX` (default 200) per document; beyond that the request is refused with `limit-reached` rather than deleting someone's version.

### The protocol: stateless messages on the existing WebSocket

Requests `versions.list | get | create | restore | delete`, each with a client request id, answered by `versions.ok` or `versions.error` carrying the same id. Two announcements: `versions.changed` (to editors and owners only: refresh your list) and `document.restored` (to everyone: the text just changed, by whom).

Why this channel and not new HTTP endpoints: no new URL to protect, no CORS/CSP/proxy change, the role comes from the signed ticket of the connection that is already authenticated, and the request reaches the node that holds the live document. (Django treats document bytes as opaque, [invariant 1](../architecture.md#3-six-invariants); an endpoint there would have to call the sync service.)

The handler's rules, each with a test:

1. **It never throws.** Everything is caught and answered with an error (see the Hocuspocus fact above). A test sends 21 kinds of hostile messages and then shows the server is still serving.
2. **The document comes from the connection**, never from the message. The schema is a zod `strictObject`, so a request that names another document is refused rather than quietly obeyed.
3. **The role comes from the ticket.** List, preview, save and restore need an editor or owner; delete needs the owner. A viewer or commenter is refused and nothing in the database changes.
4. **Bounded everywhere:** requests over 2 KiB are refused without being parsed; a per-connection token bucket (burst 10, 2 per second); a per-document queue that runs operations one at a time and refuses more than 20 waiting (`busy`); the list is capped; a preview over 4 MiB is refused (`too-large`).
5. **Errors are generic to the client** (fixed messages per code); the detail goes to the log. No document content is logged ([invariant 5](../architecture.md#3-six-invariants)).
6. The wire shape has a display name for the author, never an account id.

### Preview

The server decodes a version into ProseMirror JSON and **validates it against the editor schema** (`nodeFromJSON(...).check()`) before sending. A version that is not a valid document (damaged bytes, a node this app does not have) is answered `corrupt` and can be neither previewed nor restored. The browser shows it in a separate read-only editor bound to nothing, so looking at the past cannot change the present.

### Restore

A restore is a **minimal forward edit**, not a replacement:

1. Validate the version (above).
2. Keep the live state as a `before-restore` version (skipped if that exact state is already in the history).
3. **Race check.** Saving that copy is a database round trip, during which someone may type. A listener on the document's `update` event watches for that; if anything arrived, the copy is out of date, so it is deleted and the step is repeated, up to 3 times, then the restore fails with `busy` and changes nothing. A copy that missed an edit would let the restore destroy that edit with no way back.
4. In the **same synchronous step** as the last check (nothing can be typed in between), apply `prosemirrorJSONToYXmlFragment` inside `document.transact(..., { source: 'local' })`.
5. Keep only the newest 50 `before-restore` versions, announce the restore to everyone, and tell editors the list changed.

Every client receives it as an ordinary update and merges it with anything typed concurrently. The restore is **not** undoable with Ctrl+Z (it came from the server, not from that person's editor); the safety version **is** the undo. A restore requested by a connection that has since left is not applied.

### Who sees it

History is for **editors and owners**. Viewers, commenters and link visitors cannot list, preview or restore (a read-only person has no need to rewind, and past states can contain text that was deliberately deleted). Everyone is *told* when a restore happens, since their screen changed under them. This was a product decision made while building, not specified by the requester; reversing it means changing one predicate in `versions.ts`.

## Alternatives considered

- **Snapshot on every save.** Saves happen every few seconds; this would write the whole document that often. Rejected for storage and noise.
- **Yjs snapshots (`Y.snapshot`) with garbage collection turned off.** Cheap per snapshot, but turning off GC makes every document grow forever with every deletion. Rejected.
- **Replace the whole document on restore** (delete everything, insert the old content), or swap in a new `Y.Doc` and reconnect everyone. Rejected: cursors jump, concurrent typing conflicts, and reconnecting everyone is disruptive. The structural diff changes only what differs.
- **HTTP endpoints on Django.** Rejected for the reasons above.
- **Let viewers see history.** Rejected for now (see above).
- **Per-user rate limit instead of per-connection.** More correct against someone opening many tabs, but needs shared state; the per-connection limit plus the per-document queue bound the damage, and the connection count is already limited per address.

## Consequences

- **History keeps deleted text.** Anyone who can edit can read text that someone later deleted, until the owner deletes the versions that contain it. Deleting text from a document does **not** remove it from its history.
- **Any editor can restore**, which rewrites everyone's current text. The confirm step and the safety version are the mitigations; there is no per-restore permission.
- **Storage:** each version is the whole document state. The worst case per document is roughly 100 automatic + 200 named + 50 safety versions, each the size of the document. Retention bounds this but does not make it small for very large documents.
- **Automatic versions are coarse.** Edits made and replaced within one interval are not recoverable unless someone named a version, and the most recent state exists only in the live document until the next save replaces it.
- Versions of a deleted document remain (as `document_state` does) until a cleanup that does not exist yet.
- **Multiple nodes (Phase 4):** version operations run on the node holding the live document, and the per-document queue is in-process. Several nodes serving one document would need a distributed lock. Not built.
- Not measured: how long building a preview takes for very large documents (the size cap is tested; the time is not).
- Not done: restoring *part* of a document, comparing two versions (a diff view), naming or renaming an existing version, and a cap on the size of one version row.
