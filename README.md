# Real-Time Collaborative Editor

A collaborative rich-text editor where several people edit the same document at once and every edit merges, with no overwriting and no lost work.

> **Status: Phase 0 (foundation) complete.** The repository has been restructured into a production-grade monorepo with CI, containers and a tested toolchain. The *original* Quill editor still runs (served by the Django app) until Phase 1 replaces it with the CRDT-based editor. See the [roadmap](#roadmap).

## How it will work

Documents are synchronised with **Yjs** (a CRDT), edited with **Tiptap/ProseMirror**, and relayed by a **Hocuspocus** sync server. **Django** is the control plane for accounts, sharing and permissions. Read [docs/architecture.md](docs/architecture.md) for the full design and [docs/adr/](docs/adr/README.md) for why each choice was made.

## Repository layout

```
apps/
  api/      Django control plane (+ the legacy Quill/Channels editor until Phase 1)
  sync/     Node/TypeScript sync service (Hocuspocus)
  web/      React + Vite client
docs/       architecture and decision records
scripts/    helper scripts
compose.yaml   local stack (Postgres, Redis, api, sync)
Makefile       the command entry point: run `make help`
```

## Prerequisites

- **Docker** (with Compose v2)
- **[uv](https://docs.astral.sh/uv/)** for Python (it installs Python 3.13 for you)
- **Node 22+** (24 LTS recommended, see `.nvmrc`) with **Corepack** (bundled with Node): run `corepack enable` once
- **make**

## Quick start

```bash
make install     # creates .env (with a fresh random secret key) and installs Python + Node dependencies
make up          # builds and starts everything in containers
```

Then open:

| What | URL |
|---|---|
| Legacy editor (API) | http://localhost:8010/ (redirects to a fresh room) |
| API health | http://localhost:8010/healthz · http://localhost:8010/readyz |
| Sync service health | http://localhost:1234/healthz · http://localhost:1234/readyz |

Stop with `make down`. The database volume is kept.

### Develop natively (auto-reload)

```bash
make infra-up    # only Postgres + Redis in Docker
make api         # terminal 1: Django with reload
make sync        # terminal 2: sync service with reload
make web         # terminal 3: Vite dev server  (http://localhost:5173)
```

### Quality gates

```bash
make check       # lint + type-check + all tests: exactly what CI runs
make test        # tests only
make lint        # ruff + eslint
make typecheck   # mypy (strict) + tsc
```

## Configuration

All configuration is environment variables. `.env.example` documents every one; `make env` copies it to `.env` and generates `DJANGO_SECRET_KEY`. **`.env` is git-ignored: never commit it.** The API refuses to start without a secret key. Default host ports (Postgres 5433, Redis 6380, API 8010, sync 1234, web 5173) were chosen to avoid clashes and can be changed in `.env`.

## Security notes

- The secret key that used to be committed in `settings.py` is in git history. Treat it as **compromised**; it is not used by anything in this repository any more.
- The sync service **denies every WebSocket connection** until real authentication exists (Phase 2). This is deliberate: Hocuspocus accepts everyone by default.
- Containers run as non-root users, and published ports bind to `127.0.0.1` only.

## Roadmap

| Phase | Goal | Status |
|---|---|---|
| 0 | Foundation: monorepo, toolchain, CI, containers, config and secrets hygiene | **Done** |
| 1 | CRDT core: Tiptap + Yjs editor, document persistence, legacy data migration | Next |
| 2 | Identity and permissions: accounts, roles, signed tickets, read-only enforcement | Planned |
| 3 | Collaboration features: presence, offline, history, comments, export | Planned |
| 4 | Scale and reliability: multi-node routing, compaction, load and chaos tests | Planned |
| 5 | Production readiness: IaC, observability, runbooks, security review | Planned |

## Legacy data

The original SQLite database (4 rooms, 85 saved snapshots) is preserved locally in `.local/legacy/` (git-ignored). Phase 1 converts it into the new document format.
