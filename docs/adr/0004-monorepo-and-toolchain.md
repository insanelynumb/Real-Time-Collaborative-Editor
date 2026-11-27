# 0004. Monorepo layout and toolchain choices

- Status: Accepted
- Date: 2026-11-25

## Context

The project becomes three deployable things (Django API, Node sync service, React web app) plus shared code. It started as a single Django project with a committed SQLite database, committed bytecode, a committed secret key, and no list of dependencies at all.

## Decision

**One repository, one lockfile per language.**

```
apps/api/    Django control plane           (uv, Python 3.13, Django 5.2 LTS)
apps/sync/   Node sync service              (pnpm workspace, Node 22+, TypeScript)
apps/web/    React + Vite client            (pnpm workspace)
packages/    shared TypeScript packages     (editor-schema: the Tiptap schema, the Yjs field name, the document-id rule)
docs/        ADRs and architecture
compose.yaml local stack; Makefile is the command entry point
```

**Toolchain**

| Area | Choice | Why |
|---|---|---|
| Python | 3.13 with **uv** and a committed `uv.lock` | Fast, reproducible. 3.9 and 3.10 are end-of-life. |
| Django | **5.2 LTS** (security support to Apr 2028) | Long-term support. 5.2.8+ also supports Python 3.14. |
| Database | **PostgreSQL 17** everywhere (dev, CI, prod) | Parity. SQLite is deliberately unsupported. |
| Cache/pub-sub | **Redis 8** | The Django cache now; later pub/sub for permission changes and rate limits. |
| Node | **24 LTS** target, **22** minimum | Hocuspocus 4 requires 22+. |
| Node packages | **pnpm 12** via Corepack, pinned in `packageManager` | Strict dependency resolution; install scripts denied unless listed in `allowBuilds` (currently only `esbuild`). |
| TypeScript | **6.0.x**, one version repo-wide | `typescript-eslint` 8.74 declares support for `<6.1.0`. Move to 7 once the linter supports it. |
| Lint/format | **ruff**, **mypy --strict** (Django plugin), **ESLint** with type-aware rules | One linter per language, shared mental model. |
| Tests | **pytest**, **Vitest**, later Playwright and k6 | |
| Config | **12-factor**: environment variables, `.env` for local use only | No secrets in git. The app refuses to start without `DJANGO_SECRET_KEY`. |

**Default host ports** avoid common clashes: Postgres 5433, Redis 6380, API 8010, sync 1234, web 5173. All are overridable in `.env`.

## Alternatives considered

- **Separate repositories per service.** Cross-cutting changes (for example a schema change touching web and sync) become multi-repo coordination.
- **npm or yarn workspaces.** pnpm's strict resolution catches undeclared imports, and its build-script allow-list is a supply-chain safeguard.
- **TypeScript 7 now.** The new compiler is available, but the linter we rely on does not support it yet, and mixing versions in one repo is worse.
- **Compose file under `infra/`.** A root `compose.yaml` is where people expect it, and Compose reads the root `.env` automatically.

## Consequences

- `make check` runs exactly what CI runs.
- The old secret key remains in git history. It must be treated as compromised, never reused, and is no longer valid for anything we run. History is not rewritten.
- The legacy Quill/Channels app lived on in `apps/api/documents/` until Phase 1 replaced it (see the update below).
- Container images are built per service, each running as a non-root user. The sync and web images' build contexts are the repository root, because the pnpm lockfile and the shared package are shared.

## Update, Phase 1 (2026-11-25)

- The legacy Quill/Channels app is **gone**, as planned. The API is plain WSGI under gunicorn, so Django now uses persistent database connections (`CONN_MAX_AGE`), which ASGI/Channels did not allow. `channels`, `channels-redis`, `daphne` and `uvicorn` were removed; an explicit `redis` client remains for the cache.
- `packages/editor-schema` exists (`@collab/editor-schema`): the Tiptap extension list, the Yjs field name, the empty-document factory and the document-id rule. It is built to `dist/` before anything that imports it (`make packages`; CI does the same).
- A **web image** (static bundle behind unprivileged nginx) joins the API and sync images.
- Dependabot also covers `apps/web`'s Dockerfile.
- Typing: the shared package type-re-exports from the Tiptap extension packages so every consumer receives their command-chain type augmentations, instead of each app importing them.
