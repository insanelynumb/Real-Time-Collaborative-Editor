# 0009. Authorization model and where each rule is enforced

- Status: Accepted
- Date: 2026-11-27

## Context

[ADR 0008](0008-signed-websocket-tickets.md) says how the sync service learns who a connection is. This one records what the roles are, how they are decided, and, most importantly, which component enforces which rule, because hiding a button is not security.

Facts verified against Hocuspocus 4.9.0 while building:

- With `connectionConfig.readOnly` set during `onAuthenticate`, the server **drops** document updates from that connection (both live updates and the first sync) and answers "not applied". A script that bypasses the toolbar gains nothing.
- `connection.close()` only sends a per-document "closed" message over a socket that stays open; a client that was not told to reconnect just sits there. Closing the **WebSocket itself** makes the provider reconnect and fetch a fresh ticket.
- Throwing from `beforeHandleMessage` makes Hocuspocus print a full stack trace per violation (`console.error`), a log-flooding tool in itself.
- The stock `@hocuspocus/extension-throttle` takes the client address from `X-Real-IP` / `X-Forwarded-For` unconditionally, so a client can forge it.
- A wildcard (`::`) listener can share an ephemeral port with another process's `127.0.0.1` listener on macOS; parallel test workers reached each other's sockets.

## Decision

**Roles.** A document has exactly one **owner** (its creator) and any number of **members**, each `viewer`, `commenter` or `editor`. A document also has **link access**: `none` (default), `view` or `edit`, which applies to everyone with the link, signed in or not.

A person's effective role is the **most permissive** of: ownership, their membership, and the link access. (A viewer on a link-editable document can edit: the link grants it to everyone.) This is computed in exactly one place (`documents.permissions.resolve_role`) and is what the ticket carries.

| Role | Read | Write text | Rename | Share, link access, delete |
|---|---|---|---|---|
| viewer, commenter | yes | **no** | no | no |
| editor | yes | yes | yes | no |
| owner | yes | yes | yes | yes |

`commenter` can read the text but not change it; what a commenter *can* do (take part in the discussion) arrived in Phase 3C and is decided in [ADR 0014](0014-comments.md). The table above is about the **text**: comments have their own rules.

**Who enforces what.**

| Rule | Enforced by |
|---|---|
| who you are, what role you have | Django (signs the ticket) |
| the ticket is genuine, fresh and for *this* document | sync service (`jose`) |
| read-only: no changes from viewers and commenters | **sync service**, via `connectionConfig.readOnly`; the UI merely reflects what the server granted (`authenticated` scope) |
| the page that opened the socket is ours | sync service: `Origin` must exactly match `SYNC_ALLOWED_ORIGINS`, and is **required** (a browser always sends one), checked on the HTTP upgrade before anything is established |
| document ids are canonical UUIDs | sync service (still; it is a database key) |

**Changes take effect immediately.** Django publishes `{documentId, userId|null}` on a Redis channel (after the transaction commits) when membership, a role, link access or deletion changes. Every sync node subscribes and **closes the WebSocket** of the affected connections; `userId: null` means everyone on the document. The provider reconnects, asks Django for a new ticket and gets the new answer: removed people are refused, demoted people come back read-only, and the web app swaps the page without a reload. If the Redis connection is lost and restored, the node cannot know what it missed, so it closes **every** connection (after a short delay, so the re-subscription is in place first).

**Backstop.** Whatever Redis does, every connection is closed after `SYNC_MAX_CONNECTION_AGE_SECONDS` (default 900, plus or minus 10% jitter so a thousand connections do not expire together), which forces a fresh ticket. This bounds how stale a permission can ever be.

**Abuse limits.** New connections are limited per client address (default 60 a minute; the address honours `X-Forwarded-For` only for `SYNC_TRUSTED_PROXY_COUNT` hops counted from the right) and answered with HTTP 429 before any upgrade. Each connection has a token bucket (default 50 messages a second sustained, 200 burst); exceeding it **closes the socket** instead of throwing. Messages over 8 MiB are refused by the WebSocket layer.

**Browser hardening.** nginx serves a Content-Security-Policy: scripts and styles only from our own origin, no `eval`, `connect-src` limited to this origin plus the sync service, framing forbidden. Two consequences, both found in a real browser: Tiptap's runtime `<style>` injection is disabled (`injectCSS: false`, the same rules ship in `index.css`), and zod's JIT (`new Function`) is turned off (`z.config({jitless: true})`, imported *before* any schema is built). `style-src-attr 'unsafe-inline'` remains, because the editor writes text colour as a `style` attribute; that permits attributes only, not `<style>` elements or scripts.

**One WebSocket per document** is an invariant of the web app, so closing a socket on a permission change affects only that document.

## Alternatives considered

- **Enforce roles only in the UI / only in Django.** Anyone can replace the client; Django never sees the WebSocket.
- **Re-check Django on every message.** Puts Django on the hot path; the ticket plus pushed revocation gives the same result without it.
- **Wait for the ticket to expire.** Up to 60 seconds, plus the connection lifetime: the whole point of the push is to avoid that window.
- **`@hocuspocus/extension-throttle`.** Rejected for the spoofable address; the replacement is about 60 lines with explicit proxy handling and unit tests.

## Consequences

- Changing link access reconnects **everyone** on the document, including the owner, who sees a brief "Offline… keep this tab open" message (about a second). Rare, and correct.
- Closing the socket assumes one document per socket. If the web app ever multiplexes documents, revocation must close per-document connections instead.
- Presence labels trust `name` because the server signed it. That is now built: the server **rewrites** every presence update so the label, colour and ownership are its own ([ADR 0010](0010-presence-server-decides-identity.md)).
- Not done: an audit log of permission changes; single-use tickets; per-user (rather than per-connection) flood limits; a least-privilege database role for the sync service. Tracked for Phase 4 and 5.
- A gap found while reading the Hocuspocus source is **fixed in this phase**: after a *failed* save, once every client disconnected, the document was unloaded without another attempt, so edits made during a database outage were lost. `failed-save.test.ts` reproduced it first (5 of 6 cases failed on the old code). `UnsavedDocuments` (`apps/sync/src/unsaved.ts`) now remembers a document whose save failed, retries with exponential backoff and jitter (`SYNC_SAVE_RETRY_BASE_MS`, default 1 s, up to `SYNC_SAVE_RETRY_MAX_MS`, default 30 s), **vetoes unloading** it (`beforeUnloadDocument`) until a save succeeds, then lets it go, and makes one last attempt at shutdown. The remaining exposure is a sync-node crash while a document is unsaved, which is the same few-seconds window as any other crash; clients still hold their copies.
