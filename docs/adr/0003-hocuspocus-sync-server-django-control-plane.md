# 0003. Hocuspocus as the sync server; Django stays as the control plane

- Status: Accepted
- Date: 2026-11-25

## Context

Yjs defines how documents merge but not how updates travel between machines. We need a server that keeps live documents in memory, relays updates and presence, enforces who may write, and persists state. We also already have a Django codebase, and we still need accounts, sharing, comments and exports that are ordinary web-application concerns.

## Decision

Split the system into two planes:

- **Data plane: `apps/sync`**, a Node/TypeScript service built on **Hocuspocus** (`@hocuspocus/server` 4.x, Node 22+). It speaks the sync protocol, relays awareness, enforces read-only connections *on the server*, and persists documents through its `onLoadDocument` / `onStoreDocument` hooks.
- **Control plane: `apps/api`**, Django. Users, documents, roles, sharing, comments, and the short-lived signed **tickets** that authorise a browser to open one specific document. The sync service verifies tickets with a public key only, so it can never mint one.

Only the sync service interprets document bytes; Django treats them as opaque.

## Alternatives considered

- **`pycrdt-websocket` inside Django (one runtime).** Fewest moving parts and the smallest migration, but less proven at scale and harder to convert rich-text content on the server (export, search).
- **Managed service (Liveblocks, Tiptap Cloud, y-sweet).** Fastest to ship; adds per-use cost and lock-in.

The planned benchmark spike between options was **not run**: the project owner chose this option directly. Performance is validated instead by the load tests planned for Phase 4. Revisit this ADR if those results disagree.

## Consequences

Verified against `@hocuspocus/server` 4.9.0 while building Phase 0:

- **Hocuspocus is open-access by default.** With no `onAuthenticate` hook, any client is accepted. A mutation test showed an unmodified server authenticating an arbitrary client. Phase 0 therefore ships a *deny-all* hook, and real ticket verification replaces it in Phase 2.
- **It is not wire-compatible with plain `y-websocket`.** Hocuspocus wraps the standard Yjs sync steps in its own envelope (document name plus message types such as Sync, Awareness, Auth, Stateless). Switching servers later means switching the client provider too. Stored document bytes and the editor code stay portable.
- **Rejecting a connection:** reject with a `CloseEvent`-shaped value that has *no* `message` (see `ConnectionRejected`). Hocuspocus logs any rejection with a message, including a stack trace, which would flood logs.
- **Unmatched HTTP paths return `200 "Welcome to Hocuspocus!"`** unless handled. We answer `404` ourselves and serve `/healthz` and `/readyz`.
- **The Redis extension propagates updates between instances but does not persist, and does not reduce CPU**: every instance handles every message. The recommended way to scale load is independent instances with documents routed by id.
- **`Server.destroy()` resolves only after every document unloads.** A failing store hook keeps a document in memory and retries, so a persistent database outage could hang shutdown. We bound shutdown with our own timeout.
- Two runtimes to operate, and server and provider versions must be upgraded together.

## Update, Phase 2 (2026-11-27)

Ticket verification replaced the deny-all hook; the design and its trade-offs are in [ADR 0008](0008-signed-websocket-tickets.md) and [ADR 0009](0009-authorization-and-enforcement.md). Two more Hocuspocus facts were verified while building it:

- **A server-side `connection.close()` does not close the WebSocket**: it sends a per-document "closed" message and the client stays idle. To make a client reconnect (and fetch a fresh ticket) the socket itself must be closed.
- **Throwing from `beforeHandleMessage` prints a stack trace per violation** (Hocuspocus logs it with `console.error` regardless of the message), so the per-connection flood limit closes the socket instead of throwing.
