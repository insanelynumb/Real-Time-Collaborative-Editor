# Real-Time Collaborative Editor

A collaborative rich-text editor where several people edit the same document at once and every edit merges: no overwriting, no lost work, even across disconnects.

> **Status: Phase 1 (CRDT core) complete.** Documents are synchronised with Yjs, edited with Tiptap, relayed by a Hocuspocus server and stored in PostgreSQL. **There is no authentication yet** (Phase 2): in local development anyone with a document's link can edit it, and the server refuses to run that way in production. See the [roadmap](#roadmap) and [Known limitations](#known-limitations).

## What works today

- Open `/` and you get a new document with a shareable link (`/d/<uuid>`). Anyone with the link edits it live.
- Simultaneous edits to the same text **merge**; nothing is overwritten.
- Rich text: headings, bold/italic/underline, bullet and numbered lists, alignment, text and highlight colour, inline code, and links (typed or pasted URLs become links).
- Documents survive reloads, server restarts and database outages.
- If the connection drops you can keep typing; when it returns, offline edits from several people merge.
- The original Quill editor's data can be imported (`make import-legacy`).

## How it works

Documents are **Yjs** CRDTs: tiny binary updates that can arrive late, out of order or twice and still converge. The browser edits with **Tiptap/ProseMirror**; a **Hocuspocus** server relays updates and saves them to **PostgreSQL**. **Django** is the control plane for the accounts and sharing coming in Phase 2.

Read [docs/architecture.md](docs/architecture.md) for the design and [docs/adr/](docs/adr/README.md) for why each choice was made.

## Repository layout

```
apps/
  api/       Django control plane (health + admin for now)
  sync/      Node/TypeScript sync service: Hocuspocus, persistence, its own SQL migrations
  web/       React + Vite + Tiptap client
packages/
  editor-schema/   the Tiptap schema shared by web and sync (it is part of the data format)
docs/        architecture and decision records
scripts/     helper scripts (.env bootstrap)
compose.yaml   local stack: postgres, redis, api, sync, web
Makefile       the command entry point: run `make help`
```

## Prerequisites

- **Docker** (with Compose v2)
- **[uv](https://docs.astral.sh/uv/)** for Python (it installs Python 3.13 for you)
- **Node 22+** (24 LTS recommended, see `.nvmrc`) with **Corepack** (bundled with Node): run `corepack enable` once
- **make**

## Quick start

```bash
make install     # creates .env (fresh secret key), installs Python + Node dependencies, builds shared packages
make up          # builds and starts everything in containers
```

Open **http://localhost:5173**. You are redirected to a new document; copy the link to a second browser tab and type in both.

| What | URL |
|---|---|
| The editor | http://localhost:5173 |
| API health | http://localhost:8010/healthz · http://localhost:8010/readyz |
| Sync service health | http://localhost:1234/healthz · http://localhost:1234/readyz |

Stop with `make down` (the database volume is kept; `docker compose down -v` also deletes your documents).

### Import the old Quill rooms (optional, one-time)

Your original SQLite database is kept in `.local/legacy/` (git-ignored).

```bash
make import-legacy ARGS=--dry-run   # preview
make import-legacy                  # import
```

It never overwrites a document that already exists, skips empty rooms and names that are not UUIDs, and treats the old HTML as untrusted. Then open `http://localhost:5173/d/<room-uuid>`.

### Develop natively (auto-reload)

```bash
make infra-up    # only Postgres + Redis in Docker
make api         # terminal 1: Django (runserver)
make sync        # terminal 2: sync service with reload
make web         # terminal 3: Vite dev server  (http://localhost:5173)
```

`make migrate` applies both the Django and the sync service's database migrations.

### Quality gates

```bash
make check       # lint + type-check + all tests: exactly what CI runs
make test        # tests only
make lint        # ruff + eslint
make typecheck   # mypy (strict) + tsc
```

The sync tests need Postgres (`make infra-up`; `make test-sync` does it for you). Each test run creates and drops its own throwaway database.

## Configuration

All configuration is environment variables. `.env.example` documents every one. `make env` creates `.env` (with a random `DJANGO_SECRET_KEY`) or, if one exists, **appends any variable it is missing without changing your values**. **`.env` is git-ignored: never commit it.** Default host ports (Postgres 5433, Redis 6380, API 8010, sync 1234, web 5173) were chosen to avoid clashes and can be changed in `.env`.

## Security notes

- **No authentication yet.** `SYNC_AUTH_MODE=dev-open` (set by `.env.example`) lets anyone with a link read and write that document. The sync service **refuses to start** with `dev-open` unless `SYNC_ENV` is `development` or `test`, and it defaults to `production` with auth set to `deny`. See [ADR 0006](docs/adr/0006-auth-deny-by-default-dev-open.md).
- Document ids must be canonical lowercase UUIDs. Anything else (the old app turned `/favicon.ico` into a "room") is rejected before touching the database.
- Document text is never written to logs.
- The secret key that used to be committed in `settings.py` is in git history. Treat it as **compromised**; nothing here uses it.
- Containers run as non-root users, and published ports bind to `127.0.0.1` only.

## Troubleshooting

**The page says "This document can't be opened (reason: Forbidden)".** The sync service is running in `deny` mode. Your `.env` probably predates the Phase 1 settings. Run `make env` (it appends the missing `SYNC_ENV` and `SYNC_AUTH_MODE`), then `docker compose up -d` to recreate the container.

**A port is already in use.** Change the matching `*_PORT` in `.env` and re-run `make up`. Changing `VITE_SYNC_URL` (the address the *browser* uses to reach the sync service) also needs `make up`, because it is baked into the web image at build time.

**`make` says `pnpm: command not found`.** Run `corepack enable`, or use the Makefile targets, which call `corepack pnpm` directly.

**Start over with an empty database.** `docker compose down -v`, then `make up`.

## Known limitations

- Edits made while **offline live only in the open browser tab**: closing it loses them. Browser storage arrives in Phase 3, and the UI says so while you are offline.
- No presence or remote cursors yet (Phase 3).
- Stored state is never compacted (Phase 4); documents with very long histories grow.
- In dark mode the colour pickers show a black/white placeholder for "no colour set".

## Roadmap

| Phase | Goal | Status |
|---|---|---|
| 0 | Foundation: monorepo, toolchain, CI, containers, config and secrets hygiene | **Done** |
| 1 | CRDT core: Tiptap + Yjs editor, persistence, legacy data import, convergence tests | **Done** |
| 2 | Identity and permissions: accounts, roles, signed tickets, read-only enforcement | Next |
| 3 | Collaboration features: presence, offline storage, history, comments, export | Planned |
| 4 | Scale and reliability: multi-node routing, compaction, load and chaos tests | Planned |
| 5 | Production readiness: IaC, observability, runbooks, security review | Planned |
