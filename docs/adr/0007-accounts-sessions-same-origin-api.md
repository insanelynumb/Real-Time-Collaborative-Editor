# 0007. Accounts: Django auth with email + password, session cookies, and one same-origin API

- Status: Accepted
- Date: 2026-11-27

## Context

Until Phase 2 anyone with a document's link could edit it ([ADR 0006](0006-auth-deny-by-default-dev-open.md)). Real identity is needed before anything is shared with people you do not fully trust. The choices are how people prove who they are, how the browser carries that proof, and how the browser reaches Django.

Constraints and facts:

- The project owner chose **email + password now, OIDC later** (no identity provider is available yet).
- The browser calls two services: Django (accounts, documents, tickets) and the sync service (WebSocket). Only the first uses cookies.
- Django's CSRF protection must cover *every* unsafe request, including ones from people who are not signed in (login, registration, link-shared ticket requests), or login CSRF and ticket-minting CSRF are possible.
- `django-ninja` marks its views `csrf_exempt` and enforces CSRF only inside an auth class, so protection has to be added deliberately.

## Decision

**Accounts.** Django's own authentication with a custom user model *from the start* (changing it later is painful): a UUID primary key, email as the login name, stored lower-cased, `display_name`. Passwords are hashed with **Argon2id**; the validators require at least 10 characters and reject common, numeric-only and name-like passwords.

**Sessions.** The ordinary Django session cookie: `HttpOnly` (scripts can never read it), `SameSite=Lax`, `Secure` outside development, 14 days. Logging in rotates the session key (session fixation).

**CSRF.** One global auth callable (`core.auth.session_auth`) runs for every API request and requires a valid CSRF token on every method except GET/HEAD/OPTIONS, **whether or not the caller is signed in**. The browser fetches the cookie from `GET /api/auth/csrf` and echoes it in `X-CSRFToken`; the web client retries a refused write once with a fresh token (Django rotates it on login).

**One origin.** The browser only ever calls `/api/...` on the web app's own origin. nginx (the web container) proxies `/api/` to Django, and Vite's dev server does the same in development. Cookies are therefore first-party, there is **no CORS configuration** to get wrong, and Django's CSRF origin check sees the same origin the page has. nginx *replaces* `X-Forwarded-For` with the real peer address (it is the edge), and Django is told to trust exactly one proxy hop.

**API shape.** `django-ninja` (typed with pydantic, OpenAPI in development only). Every failure is `{code, detail, fields?}`: the UI switches on the stable `code`, never on wording. Every `/api/` response carries `Cache-Control: no-store`.

**Abuse limits** (fixed windows in Redis, via the Django cache): login 30 attempts per address per 10 minutes, plus 10 *failures* per email per 15 minutes; registration 10 per address per hour; document creation, adding people by email and ticket requests are metered too. The client address is read from `X-Forwarded-For` only for the number of hops we operate (`DJANGO_TRUSTED_PROXY_COUNT`), counted from the right, because a client can forge anything further left.

**Deliberate omissions.** No email verification, no password reset and no change-password page yet. Consequently **people can only be added to a document if they already have an account** (an invite to an unverified address could be claimed by whoever registers it first). Registration can be closed (`REGISTRATION_OPEN=false`).

## Alternatives considered

- **OIDC only.** Right for a company deployment, but it needs a provider and client credentials that do not exist yet. Django's auth stays in place, so OIDC (for example `django-allauth`) can be added beside it.
- **Tokens in `localStorage`.** Readable by any injected script; a session cookie that scripts cannot read is strictly safer.
- **A separate API origin with CORS.** Needs `SameSite=None; Secure` cookies and an origin allow-list; more to misconfigure, no benefit here.
- **Django REST framework.** Mature, but Ninja's pydantic models give the typed contract and generated schema with less code. The CSRF behaviour above is the cost.

## Consequences

- Login is rate limited per email, so someone can lock an account for 15 minutes by failing on purpose. That is cheaper than letting passwords be guessed.
- Registering an existing email returns a distinct error (`email_taken`); account existence can be probed, slowly, by anyone. Adding people by email lets an *owner* probe too (metered). Both are accepted until verified email exists.
- The Django admin is still served directly on its own port; it shares the `sessionid` cookie name with the app because cookies are not port-scoped.
- Operators must set `DJANGO_TRUSTED_PROXY_COUNT` to the real number of proxies, or rate limits can be dodged (too high) or all users share one bucket (too low).
- Verified while building: `cryptography` 47 and later crash with `SIGILL` inside Docker on the project's Apple Silicon setup, taking the API down at import time. It is pinned `<47` in `pyproject.toml` (see [ADR 0008](0008-signed-websocket-tickets.md)).
