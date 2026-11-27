# Architecture

This document describes the **target** architecture and says, for each part, whether it exists yet. The reasoning behind the big choices is in the [ADRs](adr/README.md).

**Status key:** `built` exists and is tested today · `Phase N` planned for that roadmap phase.

## 1. The idea in one paragraph

The browser holds a CRDT copy of the document (a Yjs `Y.Doc`). The editor (Tiptap on ProseMirror) reads and writes that copy. A provider streams small binary updates to a Node **sync service**, which merges them, broadcasts them to other people and persists the result in Postgres. **Django** handles everything that is not live bytes: users, sharing, permissions, comments and the short-lived tickets that let a browser connect to one document.

## 2. System map

```
┌───────────────────────────── Browser ─────────────────────────────┐
│ React app (Vite + TypeScript)                            built    │
│  ├─ TanStack Query ───────────► REST: docs, sharing, comments     │
│  │                                                   Phase 2/3    │
│  └─ Tiptap editor                                        built    │
│      ├─ ProseMirror (schema from @collab/editor-schema)  built    │
│      ├─ y-tiptap binding ⇄ Y.Doc                         built    │
│      ├─ y-indexeddb (offline copy)                      Phase 3   │
│      └─ HocuspocusProvider (sync; awareness: Phase 3)    built    │
└───────────────┬───────────────────────────────┬───────────────────┘
          HTTPS │                               │ WSS (dev-open now; ticket = token in Phase 2)
                ▼                               ▼
        Django API (control plane)       Sync service (data plane)
        built: health, admin             built: load/store documents,
        Phase 2: accounts, roles,                seeding, merge-safe saves,
                 tickets, JWKS                   health, graceful shutdown,
        Phase 3: comments, history               own schema + migrations
                                         Phase 2: verify tickets, read-only
          │                                        │
          └─────────────► PostgreSQL ◄─────────────┘   built
                          Redis: Django cache (built);
                          pub/sub, rate limits (Phase 2)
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

## 5. What exists today (Phase 1)

| Piece | State |
|---|---|
| Real-time editing: Tiptap + Yjs in the browser, Hocuspocus on the server; concurrent edits merge | built |
| Documents persist in Postgres (merge-safe saves, flush on shutdown, survive restarts and database outages), see [ADR 0005](adr/0005-document-persistence.md) | built |
| New documents are seeded by the server; link-based rooms at `/d/<uuid>`; `/` creates a new one | built |
| Convergence proven by property tests, a real-server fuzz with network partitions, and real Tiptap editors | built |
| Sync service owns its schema (`apps/sync/migrations`) and applies it with its own migration runner | built |
| Access control: **deny-all by default**, `dev-open` for local development only ([ADR 0006](adr/0006-auth-deny-by-default-dev-open.md)) | built (placeholder) |
| Legacy Quill data imported (`make import-legacy`; never overwrites an existing document) | built |
| `GET /healthz`, `GET /readyz` on the API (Postgres + Redis) and the sync service (Postgres, fails while draining) | built |
| Django: health endpoints and admin only. All real-time code was removed; it runs plain WSGI under gunicorn | built |
| CI: lint, type-check, tests (sync against a real Postgres), migrations check, Django deploy checklist, container smoke test of all four services | built |
| Offline persistence in the browser, presence/cursors, version history, comments | Phase 3 |
| Accounts, roles, signed tickets, Origin checks, read-only enforcement | Phase 2 |
| Compaction of stored state, multi-node routing, load tests | Phase 4 |

## 6. Key flows (target)

**Open a document.** The client fetches document metadata from Django, creates a `Y.Doc`, loads the local copy from IndexedDB, then connects with `token: () => fetchTicket(docId)`. That function runs on every reconnect, so tickets are always fresh. The sync service verifies the ticket (signature, expiry, document, role), sets the connection read-only if the role requires it, loads the document if it is not in memory, and runs the sync handshake.

**Type a letter.** ProseMirror transaction → y-tiptap writes into the `Y.XmlFragment` → `Y.Doc` emits a tens-of-bytes update → provider sends it → server (if not read-only) applies and broadcasts → peers apply and render. After about 2 s of quiet (10 s maximum) the server persists.

**A viewer tries to edit.** A tampered client sends an update; the server's read-only flag drops it and replies with a negative sync status. Hiding the toolbar is cosmetic; this is the real enforcement.

**Offline, then back.** Editing continues locally and is saved to IndexedDB. On reconnect the client gets a fresh ticket and the handshake exchanges state vectors, so each side receives only what it missed.

**Permission change.** Django publishes `perm.changed` on Redis; sync nodes close connections for that document; clients reconnect and ask for new tickets, and anyone who lost access is refused. A periodic token re-check and a per-connection session deadline are the backstop.

**Restore a version.** Restoring is a *new forward edit* that replaces the content with the old content, not an overwrite, so every client sees it and the previous state stays recoverable.

**Rolling deploy.** SIGTERM → readiness fails → connections close → pending saves flush (bounded by a timeout) → exit. Clients reconnect elsewhere and re-sync.

## 7. Failure behaviour

Rows marked **verified** were exercised in Phase 1 (automated tests, and a real browser against the running stack).

| Failure | Effect | Why it is safe |
|---|---|---|
| Sync node crashes | Up to a few seconds of unsaved server state are lost | Clients keep full copies and re-send what the server lacks |
| Sync server restarts mid-session | Browsers show "Offline… keep this tab open", stay editable, then reconnect automatically (about 5 s in testing) | **Verified.** Two tabs made *different* offline edits and both survived the merge. Until browser offline storage exists (Phase 3), edits live only in the open tab |
| Postgres down | Saves fail | **Verified.** A failing store keeps the document in memory and retries on the next save; editing continues |
| Network partition between a client and the server | The client keeps editing; the provider reconnects by itself | **Verified** by a fuzz test that cuts and restores real connections (150 seeds) |
| Redis down | Cross-node fan-out and permission events stop | A single node is unaffected; the session deadline bounds how stale a permission can be (Phase 2/4) |
| Django down | Open sessions keep editing; new connections cannot get tickets | The data plane does not call Django per keystroke |
| Content from a *newer* app version this one cannot display | Editing pauses, the content is kept | **Verified.** Left to defaults, the editor would delete the unknown content *for everyone*; the web app uses `enableContentCheck` and detaches from the shared document instead |

## 8. Scaling model

Start with one node. To add nodes, route each document to one node by hashing its id in the URL path, and make saves merge-safe so a stale writer can never regress stored state (already true: see [ADR 0005](adr/0005-document-persistence.md)). The Redis extension is for availability when one document must be served from several nodes; it does not reduce CPU, because every instance handles every message.

## 9. Data model

```sql
-- Owned by the sync service: BUILT. Applied by its own migration runner (apps/sync/migrations).
document_state (document_id uuid PRIMARY KEY, state bytea NOT NULL, created_at, updated_at)

-- Owned by Django: PLANNED for Phase 2
documents   (id uuid pk, title, owner_id, link_access, schema_version, created_at, updated_at, deleted_at)
memberships (document_id, user_id, role)           -- owner | editor | commenter | viewer
comment_threads / comments / audit_log

-- Owned by the sync service: PLANNED
document_versions (id, document_id, state bytea, label, reason, created_by, created_at)   -- Phase 3
document_text     (document_id pk, body, updated_at)                                       -- derived, for search
```

The sync service will get its own least-privilege database role (Django: read-only on its tables); today local development uses a single role.
