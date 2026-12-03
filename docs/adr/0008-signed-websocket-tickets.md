# 0008. Short-lived signed tickets (EdDSA JWT + JWKS) authorise WebSocket connections

- Status: Accepted
- Date: 2026-11-27
- Supersedes: [0006](0006-auth-deny-by-default-dev-open.md)

## Context

The sync service must decide, for every connection, *who is this, may they open this document, and may they write?* without becoming a second copy of the accounts system, and without Django being involved in every keystroke ([ADR 0003](0003-hocuspocus-sync-server-django-control-plane.md): Django decides, the sync service enforces).

Facts verified against Hocuspocus 4.9.0 and its provider:

- The provider sends its `token` in a message *after* the WebSocket opens, so it never appears in a URL or an access log. If `token` is a function it is called on **every connect and reconnect**.
- If that function throws, the provider reports `authenticationFailed` and does **not** retry by itself.
- The server tells the client what it granted: the provider's `authenticated` event carries the scope `readonly` or `read-write`.
- Hocuspocus authenticates everyone unless a hook rejects ([ADR 0006](0006-auth-deny-by-default-dev-open.md)).

## Decision

**A ticket is a JWT signed by Django with Ed25519 (`EdDSA`).** Claims:

| Claim | Meaning |
|---|---|
| `iss`, `aud` | `collab-api` / `collab-sync` (configurable); a token for another service is useless here |
| `sub`, `name` | user id (or `anon:<random>` for a link visitor) and display name, **asserted by the server** (needed later for presence labels) |
| `doc` | the ONE document this ticket opens |
| `role` | `viewer`, `commenter`, `editor` or `owner`: Django's decision |
| `iat`, `exp`, `jti` | issued-at, 60-second expiry, unique id |

**The web app asks for a fresh ticket on every (re)connect** (`POST /api/documents/{id}/ticket`, with the session cookie, or none for a link-shared document). A person whose access was removed is therefore refused *there*, not at the sync service.

**The sync service verifies with the public key only**, fetched from Django's `/.well-known/jwks.json` and cached (`jose.createRemoteJWKSet`; it re-fetches, rate limited, when it meets an unknown `kid`). It can verify tickets but can never forge one. Verification is strict:

- the algorithm is **pinned to EdDSA** (so `alg: none` and HMAC-with-the-public-key forgeries fail; both are tested);
- issuer and audience must match; `exp` and `iat` are required, and a token older than 2 minutes is refused even if its `exp` is far away;
- `doc` must equal the document being opened;
- `jti`, `sub`, `name` and a known `role` must be present.

**Two kinds of refusal.** "This ticket is no good" closes with `Forbidden`. "We could not check" (the key server is unreachable) closes with `Unavailable`, which the web app treats as retryable rather than as "you have no access".

**Keys.** `TICKET_SIGNING_SEED` (32 random bytes, base64url) lives only in Django's environment; `make env` generates it using only the standard library. The `kid` is the RFC 7638 thumbprint. To rotate, publish the new key and move the old public key to `TICKET_RETIRED_PUBLIC_KEYS` for a few minutes so tickets minted just before the switch still verify. A Django system check fails `manage.py check` (and so CI and the deploy checklist) if the seed or the TTL is unusable.

**`dev-open` and `SYNC_ENV`/`SYNC_AUTH_MODE` are deleted.** There is no configuration that turns authentication off. Local development registers an account like anyone else, and every sync test mints real signed tickets through the same verifier.

## Alternatives considered

- **HS256 with a shared secret.** Simpler, but then the sync service holds the means to mint tickets; a compromise of it becomes a compromise of every document.
- **Opaque tickets checked by calling Django.** Puts Django on the connect path and makes the sync service fail when Django does; signed tickets keep it independent (open sessions continue, and cached keys still verify, if Django is down).
- **The session cookie on the WebSocket.** The sync service is on a different origin and port, and cookie-based WebSocket auth is the classic cross-site-hijacking setup.
- **Pinning one static public key in config.** Works, but makes key rotation a coordinated deploy.

## Consequences

- A stolen ticket works for at most 60 seconds *and only for its own document*. There is no single-use (`jti`) store, so within that window it can be replayed; making them single-use would need Redis on the connect path. Accepted.
- The JWKS fetch is a trust anchor: serve it over HTTPS or a private network in production.
- `cryptography` is pinned `>=46,<47`: later wheels crash with `SIGILL` when the Rust extension loads inside Docker on Apple Silicon (verified; 44 to 46 work). Dependabot is told to ignore 47+. Raise the bound only after checking `import jwt` in the API container.
- Zod and the web app: see [ADR 0009](0009-authorization-and-enforcement.md) for the browser-side consequences of the Content-Security-Policy.
