# 0001. Use Yjs (a CRDT) for document synchronisation

- Status: Accepted
- Date: 2026-11-25

## Context

The original app sent the **entire document as HTML** over a WebSocket on every keystroke, and every receiver replaced its whole editor content with whatever arrived last (last-write-wins). Consequences:

- Two people typing at once silently destroy each other's edits.
- Cursors jump, because the whole content is replaced.
- Bandwidth grows with document size, not with the size of the edit.
- Offline editing is impossible.
- Raw HTML from other users is injected into the page (a stored-XSS path).

We need a model where concurrent edits **merge** instead of overwrite, edits are small, and a client that was offline can catch up.

## Decision

Represent every document as a **Yjs `Y.Doc`**, a Conflict-free Replicated Data Type (CRDT). Clients and the server exchange small binary *updates*. Updates are commutative, associative and idempotent, so they can arrive late, out of order, or duplicated and every replica still converges to the same document. Reconnecting clients exchange a *state vector* and send only what the other side is missing.

The binary Yjs state is the **source of truth**. HTML, JSON and search text are derived views and can be regenerated.

## Alternatives considered

- **Operational Transformation (OT).** Works, but needs a central server to order operations, the transformation rules are notoriously hard to get right, and offline editing is awkward.
- **Automerge, Loro, diamond-types.** Credible CRDTs. At the time of this decision Yjs has the broadest ecosystem for what we need: ProseMirror/Tiptap bindings, an awareness (presence) protocol, a per-user `UndoManager`, and mature browser persistence (`y-indexeddb`). Revisit if another library's editor bindings and server tooling catch up.
- **Keep last-write-wins and just debounce.** Reduces symptoms, removes none of the data loss.

## Consequences

- Concurrent editing, offline editing and cheap reconnects come built in.
- A document's history only grows. Tombstones are kept (garbage collection shrinks deleted content to small placeholders, not to nothing), so we need a compaction strategy for large documents.
- **Only one copy of `yjs` may exist in a build.** Two copies break internal `instanceof` checks. The workspace pins one exact version.
- Database content is opaque bytes. Anything needing plain text (search, export) is derived server-side from the same schema the clients use.
- Persisted state must be stored as the exact bytes Yjs produced. Rebuilding a `Y.Doc` from JSON on each connect creates a *new* history and duplicates content.
