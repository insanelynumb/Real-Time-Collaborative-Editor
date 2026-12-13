# Architecture

This document describes the **target** architecture and says, for each part, whether it exists yet. The reasoning behind the big choices is in the [ADRs](adr/README.md).

**Status key:** `built` exists and is tested today · `Phase N` planned for that roadmap phase.

## 1. The idea in one paragraph

The browser holds a CRDT copy of the document (a Yjs `Y.Doc`). The editor (Tiptap on ProseMirror) reads and writes that copy. A provider streams small binary updates to a Node **sync service**, which merges them, broadcasts them to other people and persists the result in Postgres. **Django** handles everything that is not live bytes: users, sharing, permissions, comments and the short-lived tickets that let a browser connect to one document.

## 2. System map

```
┌───────────────────────────── Browser ─────────────────────────────┐
│ React app (Vite + TypeScript)                            built    │
│  ├─ TanStack Query ───────────► REST /api: login, documents,      │
│  │                                sharing, tickets       built    │
│  │                              comments                 built    │
│  ├─ History panel + version preview (editors, owners)    built    │
│  ├─ Comments panel + highlights (commenters and up)      built    │
│  ├─ Export: HTML, Markdown, text, PDF (print), in-browser built   │
│  └─ Tiptap editor                                        built    │
│      ├─ ProseMirror (schema from @collab/editor-schema)  built    │
│      ├─ y-tiptap binding ⇄ Y.Doc                         built    │
│      ├─ y-indexeddb (a copy on this device)              built    │
│      ├─ CollaborationCaret (cursors) + who is here       built    │
│      └─ HocuspocusProvider (sync + awareness)            built    │
│ Service worker: app starts with no network               built    │
└───────┬───────────────────────────────────────┬───────────────────┘
 HTTPS  │ same origin: nginx (or the Vite       │ WSS to /<document id>, token = a 60 s
 /api   │ dev proxy) forwards /api to Django    │ ticket fetched fresh on every connect
        │                                       ▼
        │                           Router (nginx): the hash of the path
        │                           picks the node; 1 document → 1 node    built
        ▼                                       ▼
Django API (control plane)  built       Sync service, two nodes (data plane)  built
  accounts: register, login (cookie      verifies the ticket (jose + the JWKS),
    session, CSRF), Argon2 passwords     checks Origin on the HTTP upgrade,
  documents: owner, members, link        read-only for viewers/commenters,
    access, roles                        per-IP and per-connection limits,
  tickets: EdDSA JWTs + /.well-known/    drops connections when access changes,
    jwks.json                            retries failed saves, loads/stores
  publishes "access changed" to Redis    documents, graceful shutdown
  comments: threads, anchors, rules      owns its schema + migrations
    (ADR 0014); publishes "comments      rewrites every presence update
    changed" to Redis                    (who/where: server decides)
                                         version history: snapshots, preview,
                                         restore, over stateless messages
                                         tells commenters and up "comments
                                         changed" (a notice, no content)
        │   ▲                                    │  ▲
        │   └──── JWKS (public key) ─────────────┘  │ subscribes to
        │                                            │ "access changed" and
        └──────────► PostgreSQL ◄────────────────────┘ "comments changed"
                     Redis: Django cache and rate limits, the permission
                     and comments channels, and the fan-out between sync
                     nodes (built). Postgres backups: `make backup`, and
                     point-in-time recovery proved by `make restore-drill`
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
| Users, login, sessions (built) | Live `Y.Doc` per open document (built) |
| Document list, titles (built) | Merging and broadcasting updates (built) |
| Sharing, roles, link settings (built); invites by email (not built: needs email) | Presence: rewrites every cursor / "who is here" update so the server decides name, colour and ownership (built, [ADR 0010](adr/0010-presence-server-decides-identity.md)) |
| Comment threads: text, anchors, rules, limits (built, [ADR 0014](adr/0014-comments.md)); notifications by email (not built: needs email) | Debounced persistence, retry of failed saves (built) |
| Issuing WebSocket tickets, publishing the key set (built) | Ticket verification, Origin check, read-only enforcement (built) |
| Search, audit log (later) | Close connections on permission change (built) |
| | Version history: automatic and named snapshots, preview, restore, owner-only delete (built, [ADR 0012](adr/0012-version-history.md)) |
| | A content-free "comments changed" notice, sent only to commenters and up (built, [ADR 0014](adr/0014-comments.md)) |
| | More than one node: the router sends a document to one node by hashing its id; Redis fan-out keeps a document in step for the moments it is open on two (built, [ADR 0015](adr/0015-routing-and-fanout.md)) |
| | Load shedding (connection, document and byte-rate limits), a denser stored format, and a verified compaction job (built, [ADR 0016](adr/0016-storage-format-and-load-shedding.md)) |

Export is neither: it runs in the browser on what the person can already read ([ADR 0013](adr/0013-export-in-the-browser.md)). Neither are the **highlights**: each browser paints them from the stored anchors and never writes them to the shared document.

## 5. What exists today (Phase 4)

| Piece | State |
|---|---|
| Real-time editing: Tiptap + Yjs in the browser, Hocuspocus on the server; concurrent edits merge | built |
| Documents persist in Postgres (merge-safe saves, flush on shutdown, survive restarts and database outages), see [ADR 0005](adr/0005-document-persistence.md) | built |
| A save that fails is retried with backoff and the document is kept in memory until it succeeds, so a database outage cannot lose edits even if every client leaves ([ADR 0009](adr/0009-authorization-and-enforcement.md)) | built |
| Convergence proven by property tests, a real-server fuzz with network partitions, and real Tiptap editors | built |
| Sync service owns its schema (`apps/sync/migrations`) and applies it with its own migration runner | built |
| Accounts: email + password registration and login, server-side cookie sessions, CSRF protection, Argon2 hashing, rate limits ([ADR 0007](adr/0007-accounts-sessions-same-origin-api.md)) | built |
| Documents with an owner, per-person roles (viewer, commenter, editor) and link access (off, view, edit) | built |
| Signed 60-second EdDSA tickets and a JWKS endpoint; the sync service verifies them and binds each connection to one document and one role ([ADR 0008](adr/0008-signed-websocket-tickets.md)) | built |
| Read-only enforced **by the sync service**; Origin required on the WebSocket upgrade; per-IP upgrade limit; per-connection message-flood limit | built |
| Changing access takes effect at once: Django publishes on Redis, sync nodes close the affected sockets; a maximum connection age is the backstop | built |
| Web app: login, register, dashboard, sharing dialog, role-aware editor, clear pages for "sign in", "no access", "not found", "unavailable"; a strict Content-Security-Policy | built |
| **Presence** (Phase 3A): other people's cursors and selections, in the colour the server chose, and a "who is here" list; the server rewrites every update, refuses impersonation, blanking-out and junk, and tells each connection how it appears ([ADR 0010](adr/0010-presence-server-decides-identity.md)) | built |
| **Offline** (Phase 3A): a signed-in person's documents are saved on the device (IndexedDB), edits made offline survive a closed tab and sync when the connection returns, a document used before opens with no connection, and a service worker lets the app itself start with no network. Sign out erases everything saved on the device ([ADR 0011](adr/0011-offline-copy-on-device.md)) | built |
| Legacy Quill data imported (`make import-legacy`), then given an owner (`make adopt-document`) | built |
| **Version history** (Phase 3B): the server keeps the state a save replaces as an automatic version (at most one per 10 minutes by default), people can save **named** versions, preview any version read-only, **restore** one (as a forward edit that merges with live typing, after saving the current text as a safety version) and, for owners, delete one. Editors and owners only; everyone is told when a restore happens ([ADR 0012](adr/0012-version-history.md)) | built |
| **Export** (Phase 3B): HTML (a self-contained page with a no-script policy), Markdown, plain text, and PDF through the print dialog; of the live document or of a past version; every value is allowlisted and every text escaped ([ADR 0013](adr/0013-export-in-the-browser.md)) | built |
| **Comments** (Phase 3C): select words and start a thread; replies, edits, resolve and reopen, deletes; the words are highlighted for everyone who may see comments and stay attached while others type (Yjs relative positions, with the quoted words as a fallback); commenters, editors and owners only, and only with an account; changes appear live through a content-free notice ([ADR 0014](adr/0014-comments.md)) | built |
| **More than one sync node** (Phase 4): an nginx router sends every connection for a document to the same node (consistent hash of the URL path), nodes publish no port, a node refuses a connection whose path names a different document, and a failed or draining node's connections are retried on the next node one at a time. Redis fan-out keeps a document correct for the brief moments it is open on two nodes; saves never depend on it ([ADR 0015](adr/0015-routing-and-fanout.md)) | built |
| **Load shedding** (Phase 4): a node caps its connections (`503`, `Retry-After`), the documents it holds (`Unavailable`) and the bytes per second one connection may send; a draining node takes nobody new ([ADR 0016](adr/0016-storage-format-and-load-shedding.md)) | built |
| **A denser stored format and compaction** (Phase 4): new saves use Yjs update format 2 (23 to 59% smaller on heavily edited documents); `make compact` converts the rest, proves each conversion, never overwrites a newer save, and can convert back ([ADR 0016](adr/0016-storage-format-and-load-shedding.md), [runbook](runbooks/storage-format.md)) | built |
| **Load and chaos tests** (Phase 4): `scripts/load.ts` measures how long a keystroke takes to reach another person and checks nothing was lost; `scripts/chaos.ts` kills a node, stops a node, restarts Redis and stops Postgres while people type, and checks that every edit survived, including after killing **every** node ([runbook](runbooks/load-and-chaos.md)) | built |
| **Backups** (Phase 4): `make backup` (a dump), and `make restore-drill`, which proves point-in-time recovery on a throwaway Postgres ([runbook](runbooks/backup-and-restore.md)) | built |
| `GET /healthz`, `GET /readyz` on the API (Postgres + Redis) and the sync service (Postgres, fails while draining); `GET /statusz` on each node (what it holds, no document ids) | built |
| End-to-end script against the running stack (`make e2e`, 118 checks, including version history, comments and which node a document lives on) | built |
| CI: lint, type-check, tests (sync and API against real Postgres and Redis), migrations check, Django deploy checklist, container smoke test (including the service worker), e2e | built (not yet run on GitHub) |
| Email verification, password reset, change password, inviting people who have no account | not built (needs outgoing email) |
| @mentions and email notifications for comments | not built (needs outgoing email) |
| A limit on how big one document may grow, a cross-node lock for version operations, and the other open items in [ADR 0015](adr/0015-routing-and-fanout.md) | not built |

## 6. Key flows

**Register and sign in.** The web app asks `GET /api/auth/csrf` (which sets the CSRF cookie), then `POST /api/auth/register` or `/login` with the `X-CSRF-Token` header. Django answers with a `HttpOnly`, `SameSite=Lax` session cookie. The browser calls `/api` on its **own origin** and nginx (or the Vite dev proxy) forwards it, so there is no CORS and the cookie is first-party. A refused write is retried once after refreshing the CSRF token.

**Open a document.** The page loads the document's metadata from Django (`401` if you are signed out and have no access, `403` if you are signed in and have none, `404` if it does not exist; ids are random 122-bit UUIDs, so nobody can probe for them). It creates a `Y.Doc` and connects with `token: () => fetchTicket(docId)`. That function runs on **every** connect and reconnect, so tickets are always fresh. `POST /api/documents/<id>/ticket` returns a 60-second signed JWT carrying `sub`, `name`, `doc` and `role`. The sync service checks the browser's `Origin`, verifies the signature against Django's JWKS (algorithm pinned, issuer, audience, expiry, `jti` and a 2-minute maximum age required), checks that `doc` equals the document being opened, sets the connection **read-only** if the role is viewer or commenter, loads the document if it is not in memory and runs the sync handshake. The provider reports the granted scope and the UI follows it.

**Type a letter.** ProseMirror transaction → y-tiptap writes into the `Y.XmlFragment` → `Y.Doc` emits a tens-of-bytes update → provider sends it → server (if not read-only) applies and broadcasts → peers apply and render. After about 2 s of quiet (10 s maximum) the server persists.

**A viewer tries to edit.** A tampered client sends an update; the server's read-only flag drops it and replies with a negative sync status. Hiding the toolbar is cosmetic; this is the real enforcement.

**Permission change.** Changing a member, a role, link access or deleting a document makes Django publish `{documentId, userId|null}` on the Redis channel `collab:perm-changed`, after the database transaction commits. Every sync node closes the WebSocket of the matching connections (`null` means everyone). The provider reconnects and asks for a new ticket: removed people are refused, demoted people come back read-only, and the page swaps in place without a reload. If a node loses and regains its Redis connection it cannot know what it missed, so it closes everything. Whatever happens to Redis, every connection also ends after at most 15 minutes (plus or minus 10%), which forces a fresh ticket.

**A save fails.** If Postgres rejects a save, the document stays in memory and `UnsavedDocuments` retries it on its own with exponential backoff (1 s up to 30 s, with jitter). While it is unsaved the server refuses to unload it, even if every client leaves. When a save succeeds it is released. At shutdown the server makes one last attempt.

**Offline, then back.** Editing continues locally and, for a signed-in person, every change is also saved in IndexedDB on the device (one database per account and document). Closing the tab loses nothing. Opening the document again with no connection works: the service worker starts the app, the identity and the document's title and role come from the saved records (only because the server could not be *reached*; a definite 401/403/404 is never overridden), and the editor shows the saved content. On reconnect the client gets a fresh ticket and the handshake exchanges state vectors, so each side receives only what it missed, including everything typed offline. If the person was demoted meanwhile, the server drops those edits and the page says so. See [ADR 0011](adr/0011-offline-copy-on-device.md).

**Who is here.** Each browser publishes its cursor as awareness. The sync service rewrites every update before relaying it: name, colour and id come from the signed ticket, only a strictly validated cursor survives, and a connection may only publish or remove client ids it owns. It also tells each connection how it appears to others (`presence.self`). Batching (`flushDelay: 100`) keeps a held-down key under the flood limit. See [ADR 0010](adr/0010-presence-server-decides-identity.md).

**Save a version, preview, restore (Phase 3B).** Editors and owners open the History panel; the page asks `versions.list` over the already-authenticated WebSocket (a stateless message with a request id) and the sync service answers from Postgres. "Save version" is sent only when the tab has no unsynced changes, and the server snapshots the **live** in-memory document, not the possibly-stale database row. A preview is the version decoded to ProseMirror JSON and **validated against the editor schema** on the server, shown in a separate editor bound to nothing. **Restore** keeps the live state as a `before-restore` version (re-doing it if anyone typed during that database write, giving up with `busy` after 3 tries), then, in one synchronous step, applies the old content as a structural diff in a `local`-origin transaction. Every client receives an ordinary update and merges it with concurrent typing; cursors in unchanged text survive. It is not undoable with Ctrl+Z; the safety version is the undo. Everyone connected is told ("Alice restored the document to the version from ..."). The server also keeps automatic versions: when a save replaces a stored state, that old state is kept if the history has not been added to in the last 10 minutes, inside the save transaction and a savepoint, so a failed snapshot can never fail the save. See [ADR 0012](adr/0012-version-history.md).

**Export (Phase 3B).** In the browser, from the document on screen or a previewed version: a serializer per format walks the ProseMirror JSON, every attribute value passes an allowlist, every text is escaped, and the file is handed to the browser as a download. PDF is the print dialog with a print stylesheet. See [ADR 0013](adr/0013-export-in-the-browser.md).

**Comment on some words (Phase 3C).** A commenter selects words (the browser's own selection, which also works in a read-only editor) and presses *Add comment*. The page turns the selection into two Yjs relative positions (`anchorFromSelection`; the start hangs right, the end hangs left) plus the words themselves, shows a draft with the words marked, and on send posts `{anchor, quote, body}` to `POST /api/documents/<id>/threads` with the CSRF token. Django checks the account, the role (`403 comments_forbidden` for a viewer), the anchor's *shape* and the text, then, **under a row lock on the document**, checks the limits, writes the thread and its first comment, and after commit publishes `{documentId}` on `collab:comments-changed`. Each sync node sends `{"type":"comments.changed"}` to the commenter-and-up, signed-in connections on that document. Their pages wait 250 ms (a burst is one request) and re-fetch the list; the REST call is what decides what each person may see. The editor paints a decoration over each open thread's words: found through the anchor, or, if Yjs has re-created the text (a heading made from a paragraph, say), found again by a unique match of the quoted words and marked approximate, or reported lost. A local edit moves the highlights by ProseMirror's position mapping, a remote edit re-resolves them from Yjs, and a pause after typing re-checks them. Nothing is written to the shared document. See [ADR 0014](adr/0014-comments.md).

**A document and its node (Phase 4).** The browser connects to `ws://host/<document id>`. The router (nginx) hashes that path and forwards the WebSocket to one sync node; everyone on the document therefore lands on the same node, which is why nodes share almost no work. The node checks that the path names the document in the ticket. If the chosen node cannot be reached (a connect times out) or answers `503` (it is draining or full), the router tries the next node on the ring **for that one connection** and remembers nothing, so a node that blips does not cause a document to be split across nodes afterwards. For the brief windows when a document is open on two nodes anyway, each node announces changes on a Redis channel named after the document and answers with whatever the announcer is missing. See [ADR 0015](adr/0015-routing-and-fanout.md).

**Rolling deploy.** SIGTERM → the node stops taking new connections (`503`, which the router sends elsewhere) → pending saves flush (bounded by a timeout) → connections close → exit. The people on it reconnect through the router to another node and re-sync (about two seconds). Replace nodes one at a time ([runbook](runbooks/cluster.md)).

## 7. Failure behaviour

Rows marked **verified** were exercised by automated tests and, where noted, a real browser against the running stack.

| Failure | Effect | Why it is safe |
|---|---|---|
| Sync node crashes | The people on it are cut off (~50 ms) and are back on the other node in about 2 seconds (1 s client back-off, 1 s router connect timeout to the dead address). Up to a few seconds of unsaved server state are lost | **Verified** by killing the busiest node under load: no edit lost, no document left on two nodes, and after then killing **every** node a new person still saw all the text. Clients keep full copies and re-send what the server lacks |
| Sync server restarts mid-session | Browsers show "Offline. Your changes are saved on this device…", stay editable, then reconnect automatically (about 5 s in testing) | **Verified**, including in a real browser with the web server, API and sync service all stopped: the app started from the service worker, the document opened from the device, edits typed offline survived a reload, and after the services returned they synced and reached another person's open tab. If the device cannot keep a copy, the text says the changes are held only in this tab |
| Device storage is unavailable, blocked, or deleted from under an open tab | Editing carries on; the status says changes are held only in this tab (unavailable), or saving to the device stops without an error (deleted) | Unit-tested against a stand-in for the storage library; "deleted while open" is also tested against the real one. A write over the device's quota fails silently (library behaviour) |
| Someone is demoted or removed while offline | On reconnect the server refuses their edits; the page tells a demoted person that changes made on this device were not accepted and offers to discard them. A removed person's saved copy is erased | **Verified** against a real server (edits restored from the device are applied for an editor and refused for a viewer) |
| A client floods presence or sends forged presence | Forged and surplus entries are dropped; a flood closes the socket | **Verified** over the live stack, including impersonation, removing someone else's presence, and junk fields |
| Keeping an automatic version fails (for example the extra row cannot be written) | The save still succeeds; the failure is logged | **Verified** by a test that makes only the version insert fail, and by a mutation check: removing the savepoint rollback makes it fail |
| Someone types while a restore is saving its safety copy | The copy is saved again, so it contains their text; after 3 tries the restore is refused as `busy` and changes nothing | **Verified** against a real server with real Tiptap editors, including a mutation check that removes the "did anything change?" test |
| A client sends malformed, oversized or forged version requests | Answered with an error or ignored; the server keeps running; another document's version ids are never reachable | **Verified** (21 hostile messages, role and isolation tests). Hocuspocus does not await the handler, so a throw would exit the process: the handler catches everything |
| The database fails during a history request | The request answers "unavailable"; editing is unaffected; a restore whose safety copy cannot be saved is not applied | **Verified** |
| A comment notice is lost (Redis is down, or the page's connection was down when it was sent) | The page keeps showing the list it last fetched, which can be stale: nothing polls and nothing refetches when the window regains focus. The list is fetched again when the connection (or the browser's network) comes back, and on reload; a person's own write updates their own thread at once | By design: the notice only says "ask again" and carries no data, so missing one can delay a view but never show anything wrong or private. Reconnect-refetch is **verified** in a unit test; a Redis outage during a write was not tested |
| Saving a comment fails (network, server error, rate limit, a limit reached) | The text stays in the box with the server's reason, and can be sent again; the document and the other comments are untouched | **Verified** in the page tests, including the 422, 409 and 429 answers. A request that is still in flight when the panel is closed finishes and clears its draft (a regression test for that) |
| A comment's anchor cannot be resolved (the words were deleted, or Yjs re-created them) | The thread is found again by its quoted words if they appear exactly once in one block (marked approximate); otherwise it is shown without a highlight, with its quote | **Verified** with real Tiptap editors synced through Yjs (heading conversion, deletion, ambiguity, hostile anchors) |
| Someone is demoted to viewer while the panel is open | The panel, the draft, the highlights and the cached list disappear on the next ticket; the API refuses them at once (`403 comments_forbidden`) and the sync service stops sending them notices | **Verified** (end to end for the API and the notices; in the page tests for what is shown) |
| Postgres down | Saves fail. Open documents stay connected and keep editing; a new document cannot be opened (it hangs about 20 s before the client retries: a known open item); nodes cannot *start* against a read-only database | **Verified.** The failed document is kept in memory and retried with backoff; it cannot be unloaded while unsaved, even if every client leaves; the shutdown flush tries once more. **Verified under chaos:** edits typed *during* the outage were saved once it returned, and survived killing every node |
| Network partition between a client and the server | The client keeps editing; the provider reconnects by itself | **Verified** by a fuzz test that cuts and restores real connections (150 seeds) |
| Redis down | Open sessions keep editing, and so do documents already open on a node; a new document is refused (`Unavailable`) once the node has noticed; access changes are not pushed to sync nodes, and Django's login, registration, document creation and **ticket** endpoints fail with a server error, because their rate limiter needs Redis and fails closed (`/readyz` reports it) | The connection-age limit bounds how stale a permission can be; when Redis returns every node closes every connection **once** so nothing stays stale (**verified under chaos**: all 60 people were cut off once and back in ~1 s). Failing closed means an outage cannot become an unlimited-password-guessing window; the cost is that reconnects cannot get tickets until Redis returns. A connection arriving before a node has noticed can hang up to 30 s (open item) |
| A node's Redis link is cut but Redis is up | Documents open on that node keep working; it refuses a document it does not hold; saves are unaffected | **Verified** with a proxy that severs the link: saves never depend on Redis, and the refusal is immediate (`Unavailable`) |
| A document ends up open on two nodes (a node came back, or a deploy) | Each node relays changes through Redis, so both copies converge | **Verified** with two real nodes and real Redis. The router makes this rare (it remembers no failures, so a node that blips does not split documents) |
| The router's chosen node is dead or draining | That one connection is retried on the next node: a dead address costs one connect timeout (1 s); a draining node answers `503` and costs nothing | **Verified** (kill and stop under load); the drain refusal is also unit-tested |
| Django down | Open sessions keep editing; new connections cannot get tickets; the sync service keeps verifying with its cached key set for up to 10 minutes | The data plane does not call Django per keystroke |
| Django unreachable when the sync service needs its key set (cold start) | The connection is refused with reason `Unavailable`, and the browser retries; a bad ticket is refused with `Forbidden`, and the browser stops | **Verified.** The two reasons are different so a client does not retry a definite "no" forever |
| A viewer sends write messages | Dropped by the server | **Verified**, including a mutation check showing the test fails if the read-only flag is removed |
| A page on another origin opens a WebSocket, or there is no `Origin` | Refused with HTTP 403 before the upgrade | **Verified** |
| A client floods messages or opens connections in a loop | The socket is closed (code 4429) / HTTP 429 | **Verified.** The flood limiter closes instead of throwing because Hocuspocus logs a stack trace per thrown error |
| A ticket is stolen | It works for up to 60 seconds, for that one document and role, from a non-browser client (which can send any `Origin`) | Accepted: no single-use `jti` tracking yet |
| Content from a *newer* app version this one cannot display | Editing pauses, the content is kept | **Verified.** Left to defaults, the editor would delete the unknown content *for everyone*; the web app uses `enableContentCheck` and detaches from the shared document instead |

## 8. Scaling model

**One document lives on one node.** The router (nginx) hashes the URL path `/<document id>` with a consistent hash, so the same document always goes to the same node, adding or removing a node moves only the documents that lived on it, and nodes share almost no work. Saves are merge-safe, so a stale writer can never regress stored state ([ADR 0005](adr/0005-document-persistence.md)). The Redis extension is **not** the scaling mechanism (it makes every instance handle every message of every document it has open); it is the safety net for the brief windows when one document is open on two nodes. The permission channel works across nodes: each node subscribes and closes only the connections it holds. Decisions and measurements: [ADR 0015](adr/0015-routing-and-fanout.md).

What was measured, on one laptop with the generator and every server sharing it (so "this much, here", not a capacity promise): **1000 people over 200 documents, p95 2.3 ms; 3000 people over 600 documents on two nodes, p95 4.3 ms with each node at about half a core; the same 3000 on one node, p95 35 to 93 ms with the node at its ceiling.** One node tops out near 3000 connections with this traffic. The limits that follow from the design: a single very hot document cannot be spread over more nodes, and open source nginx cannot health-check, so a dead node costs each new connection to its documents one second until it is removed from the router's list.

**Stored state** is already about the size of the live document (the incoming state is merged first); the lever is the encoding, which format 2 improves by 23 to 59%, and most bytes are in saved versions ([ADR 0016](adr/0016-storage-format-and-load-shedding.md)).

## 9. Data model

```sql
-- Owned by the sync service: built. Applied by its own migration runner (apps/sync/migrations).
document_state    (document_id uuid PRIMARY KEY, state bytea NOT NULL, format smallint (1 | 2),
                   created_at, updated_at)           -- format: which Yjs update encoding `state` holds (ADR 0016)
document_versions (id uuid pk, document_id uuid, kind 'auto'|'named'|'before-restore', label (1-100 chars,
                   required when named), state bytea, format smallint (1 | 2), state_hash bytea (sha256 of
                   the canonical form), bytes, created_by_id,
                   created_by_name, captured_at (when the content was current), created_at)
                                                     -- ADR 0012. No foreign key, like document_state.

-- Owned by Django: built (apps/api/accounts, apps/api/documents, apps/api/comments)
accounts_user       (id uuid pk, email unique, display_name, password (Argon2), is_active, is_staff,
                     is_superuser, date_joined, last_login)
documents_document  (id uuid pk, title, owner_id -> accounts_user, link_access, created_at,
                     updated_at, deleted_at)       -- link_access: none | view | edit; soft delete
documents_membership(id, document_id -> documents_document, user_id -> accounts_user, role,
                     created_at)                   -- role: viewer | commenter | editor
                                                   -- UNIQUE (document_id, user_id)
comments_commentthread(id uuid pk, document_id -> documents_document (cascade), anchor jsonb,
                     quote (1-300 chars), created_by_id -> accounts_user (set null), created_at,
                     resolved_at, resolved_by_id -> accounts_user (set null))
                                                   -- ADR 0014. anchor = two Yjs relative positions,
                                                   -- validated, never interpreted by Django
comments_comment    (id uuid pk, thread_id -> comments_commentthread (cascade), author_id ->
                     accounts_user (set null), body (1-2000 chars, CHECK), created_at, edited_at)

-- On the device (the browser), for signed-in people only: ADR 0011. Erased on sign out.
IndexedDB     collab:v1:doc:<userId>:<documentId>   the Yjs updates of one document (y-indexeddb)
localStorage  collab:v1:me                          who is signed in
              collab:v1:doc-meta:<userId>:<documentId>   title, role, link setting (validated on read)
              collab:v1:index, collab:v1:wipe       which copies exist; "an erase is under way"
Cache Storage the app's own files (index.html, JS, CSS), kept by the service worker. Never /api.

-- Planned
audit_log                                                                                  -- later
document_text     (document_id pk, body, updated_at)                                       -- derived, for search
```

The owner is stored on the document, not as a membership row; the effective role is the most permissive of ownership, membership and link access, computed in one function (`documents.permissions.resolve_role`). `document_state` has no foreign key to `documents_document` because the two services own their tables separately: a document id in `document_state` with no Django row is an *orphan* (an imported legacy room before `make adopt-document`), and nobody can open it.

The sync service will get its own least-privilege database role (Django: read-only on its tables); today local development uses a single role.
