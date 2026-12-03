# 0006. Deny connections by default; `dev-open` is an explicit, development-only escape hatch

- Status: **Superseded by [0008](0008-signed-websocket-tickets.md)** (Phase 2). `dev-open`, `SYNC_ENV` and `SYNC_AUTH_MODE` no longer exist; every connection needs a signed ticket. The reasoning below is kept as history, and the lessons about Hocuspocus (it is open by default; reject with an empty message) still apply.
- Date: 2026-11-25

## Context

Real authentication (signed tickets, roles) is Phase 2. But Phase 1 needs browsers to open and edit documents, so something has to let them in. The risk is that "temporary open access" becomes permanent or reaches a production deployment.

Verified in the 4.9.0 source: **Hocuspocus accepts every client unless an `onAuthenticate` hook rejects it.** An unmodified server authenticated an arbitrary client in a mutation test.

The original app's only access control was "knowing the room's UUID in the URL" (and it accepted *any* string as a room, including `/favicon.ico`).

## Decision

Two settings control access, and the safe value is the default for both:

| Setting | Values | Default |
|---|---|---|
| `SYNC_ENV` | `development`, `test`, `production` | **`production`** |
| `SYNC_AUTH_MODE` | `deny`, `dev-open` | **`deny`** |

- `deny` rejects every connection.
- `dev-open` accepts any client that asks for a valid document id, and exists only for local development.
- **Configuration validation refuses to start** if `dev-open` is combined with `SYNC_ENV=production`, and because `production` is the default, forgetting `SYNC_ENV` is also refused.
- Starting in `dev-open` logs a prominent warning on every boot.
- In every mode the document name must be a canonical lowercase UUID, so a client can never make the server touch an arbitrary key.
- Rejections use a `CloseEvent`-shaped value with an empty message (`ConnectionRejected`). Hocuspocus logs any rejection that has a message, stack trace included, which would let anyone flood the logs.

Local `.env.example` sets `SYNC_ENV=development` and `SYNC_AUTH_MODE=dev-open`; the Compose file's own fallbacks are the safe values.

## Alternatives considered

- **No authentication until Phase 2.** Hocuspocus would then be open in every environment, including any accidental deployment.
- **Build real authentication in Phase 1.** Pulls accounts, roles and tickets into the CRDT-core phase and delays the exit criteria.
- **A shared static token.** Looks like security, adds none (it ships in the browser bundle), and then has to be removed anyway.

## Consequences

- Anyone with a document's link can read and write it in local development. That is the same trust model as the original app, but it cannot be enabled in production.
- `dev-open` is deleted or kept strictly behind the development flag when Phase 2 lands.
- For Phase 2: in the 4.9.0 typings the `onAuthenticate` payload exposes `connectionConfig.readOnly` (the older docs snippet shows `connection.readOnly`). Read-only enforcement will use the typed field; the server drops updates from read-only connections.
- A developer whose old `.env` predates these settings now gets a *denied* sync service rather than an open one. `make env` appends missing variables from `.env.example` (never changing existing values) so that fails safe and is easy to fix.
