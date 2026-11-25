# Architecture

This document describes the **target** architecture and says, for each part, whether it exists yet. The reasoning behind the big choices is in the [ADRs](adr/README.md).

**Status key:** `built` exists and is tested today · `Phase N` planned for that roadmap phase.

## 1. The idea in one paragraph

The browser holds a CRDT copy of the document (a Yjs `Y.Doc`). The editor (Tiptap on ProseMirror) reads and writes that copy. A provider streams small binary updates to a Node **sync service**, which merges them, broadcasts them to other people and persists the result in Postgres. **Django** handles everything that is not live bytes: users, sharing, permissions, comments and the short-lived tickets that let a browser connect to one document.

## 2. System map

```
┌───────────────────────────── Browser ─────────────────────────────┐
│ React app (Vite + TypeScript)                       built (shell) │
│  ├─ TanStack Query ───────────► REST: docs, sharing, comments     │
│  └─ Tiptap editor                                      Phase 1    │
│      ├─ ProseMirror (schema, state, view)                         │
│      ├─ y-tiptap binding ⇄ Y.Doc ⇄ y-indexeddb (offline, Ph. 3)   │
│      └─ HocuspocusProvider (sync + awareness)                     │
└───────────────┬───────────────────────────────┬───────────────────┘
          HTTPS │                               │ WSS (ticket = token)
                ▼                               ▼
        Django API (control plane)       Sync service (data plane)
        built: health + legacy app       built: deny-all server, health,
        Phase 2: accounts, roles,                graceful shutdown
                 tickets, JWKS           Phase 1: load/store documents
        Phase 3: comments, history       Phase 2: verify tickets, read-only
          │                                        │
          └─────────────► PostgreSQL ◄─────────────┘   built (running)
                          Redis: pub/sub, rate limits    built (running)
```

## 3. Six invariants

These are the rules that keep the design coherent. Break one only with a new ADR.

1. **Only the sync service understands document bytes.** Django treats them as opaque.
2. **The binary Yjs state is the source of truth.** HTML, JSON and search text are derived and disposable.
3. **Django decides; the sync service enforces.** Django works out "Alice is an editor on document 42". The sync service makes sure a viewer's writes are dropped.
4. **The server never trusts the client** for identity, role, document name or cursor labels.
5. **No document content in logs, ever.**
6. **Schema changes are additive and versioned.** The editor schema is part of the wire format.

## 4. Responsibilities

| Control plane: Django (`apps/api`) | Data plane: sync service (`apps/sync`) |
|---|---|
| Users, login, sessions | Live `Y.Doc` per open document |
| Document list, titles | Merging and broadcasting updates |
| Sharing, roles, invites, link settings | Presence and cursors (awareness) |
| Comment threads, notifications | Debounced persistence |
| Issuing WebSocket tickets | Read-only enforcement |
| Export, search, audit log | Close/refresh connections on permission change |

## 5. What exists today (Phase 0)

| Piece | State |
|---|---|
| `GET /healthz`, `GET /readyz` on the API (readiness checks Postgres and Redis) | built |
| `GET /healthz`, `GET /readyz` on the sync service (readiness fails while draining) | built |
| Sync service: Hocuspocus 4.9 with a **deny-all** `onAuthenticate`; unknown HTTP paths return 404 | built |
| Sync service: validated configuration, structured logs, bounded graceful shutdown | built |
| Legacy Quill + Channels editor, preserved and covered by characterization tests | built (removed in Phase 1) |
| CI: lint, type-check, tests, migrations check, Django deploy checklist, container smoke test | built |
| Document load/store, Tiptap editor, tickets, roles, comments, history | not yet |

## 6. Key flows (target)

**Open a document.** The client fetches document metadata from Django, creates a `Y.Doc`, loads the local copy from IndexedDB, then connects with `token: () => fetchTicket(docId)`. That function runs on every reconnect, so tickets are always fresh. The sync service verifies the ticket (signature, expiry, document, role), sets the connection read-only if the role requires it, loads the document if it is not in memory, and runs the sync handshake.

**Type a letter.** ProseMirror transaction → y-tiptap writes into the `Y.XmlFragment` → `Y.Doc` emits a tens-of-bytes update → provider sends it → server (if not read-only) applies and broadcasts → peers apply and render. After about 2 s of quiet (10 s maximum) the server persists.

**A viewer tries to edit.** A tampered client sends an update; the server's read-only flag drops it and replies with a negative sync status. Hiding the toolbar is cosmetic; this is the real enforcement.

**Offline, then back.** Editing continues locally and is saved to IndexedDB. On reconnect the client gets a fresh ticket and the handshake exchanges state vectors, so each side receives only what it missed.

**Permission change.** Django publishes `perm.changed` on Redis; sync nodes close connections for that document; clients reconnect and ask for new tickets, and anyone who lost access is refused. A periodic token re-check and a per-connection session deadline are the backstop.

**Restore a version.** Restoring is a *new forward edit* that replaces the content with the old content, not an overwrite, so every client sees it and the previous state stays recoverable.

**Rolling deploy.** SIGTERM → readiness fails → connections close → pending saves flush (bounded by a timeout) → exit. Clients reconnect elsewhere and re-sync.

## 7. Failure behaviour (target)

| Failure | Effect | Why it is safe |
|---|---|---|
| Sync node crashes | Up to a few seconds of unsaved server state are lost | Clients keep full copies and re-send what the server lacks |
| Postgres down | Saves fail | A failing store keeps the document in memory and retries; editing continues. Alert on persist lag. |
| Redis down | Cross-node fan-out and permission events stop | A single node is unaffected; the session deadline bounds how stale a permission can be |
| Django down | Open sessions keep editing; new connections cannot get tickets | The data plane does not call Django per keystroke |
| Sync service down | UI loads; editing continues offline | IndexedDB plus the handshake repairs state on return |

## 8. Scaling model

Start with one node. To add nodes, route each document to one node by hashing its id in the URL path, and make saves merge-safe so a stale writer can never regress stored state. The Redis extension is for availability when one document must be served from several nodes; it does not reduce CPU, because every instance handles every message.

## 9. Planned data model

```sql
-- Owned by Django
documents   (id uuid pk, title, owner_id, link_access, schema_version, created_at, updated_at, deleted_at)
memberships (document_id, user_id, role)           -- owner | editor | commenter | viewer
comment_threads / comments / audit_log

-- Owned by the sync service (its own database role; Django gets SELECT only)
document_state    (document_id pk, state bytea, state_size, updated_at)
document_versions (id, document_id, state bytea, label, reason, created_by, created_at)
document_text     (document_id pk, body, updated_at)   -- derived, for search
```
