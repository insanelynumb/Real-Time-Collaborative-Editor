# Real-Time Collaborative Editor

A collaborative rich-text editor where several people edit the same document at once and every edit merges: no overwriting, no lost work, even across disconnects. People sign in, own documents, share them with specific people or by link, and the server enforces who may read and who may write.

> **Status: Phase 4 (scale and reliability) complete.** The sync tier now runs as **more than one node** behind a router that sends every document to the same node, with Redis keeping a document correct for the brief moments it is open on two. Stored documents use a denser encoding with a verified compaction job, nodes shed load instead of falling over, and there are **load and chaos tests** (kill a node, stop Redis, stop Postgres while people type) plus a **restore drill** that proves point-in-time recovery. On top of comments (3C), version history and export (3B), presence and offline (3A) and the Phase 2 accounts, roles and signed tickets. A few failure cases are knowingly left open: see [Known limitations](#known-limitations) and the [roadmap](#roadmap).

## What works today

- **Accounts.** Register and sign in with an email and password. Sessions are server-side cookies.
- **Documents you own.** A dashboard lists documents you own or have been given. Create, rename and delete them.
- **Sharing.** Give a specific person (who already has an account) the role **viewer**, **commenter** or **editor**, or switch the document's link to **off / anyone can view / anyone can edit**. Changes apply **immediately**: someone you remove is cut off on the spot, someone you demote becomes read-only without reloading.
- **Real-time editing.** Simultaneous edits to the same text merge; nothing is overwritten.
- **Who is here.** Other people's cursors and selections appear in the text, labelled with their name, and a row of coloured initials shows who is in the document. The names and colours are decided by the **server**, so nobody can pose as someone else.
- **Rich text.** Headings, bold/italic/underline, bullet and numbered lists, alignment, text and highlight colour, inline code, links (typed or pasted URLs become links).
- **Durable.** Documents survive reloads, server restarts and database outages. If a save fails, the server keeps the document in memory and retries until it succeeds.
- **Works offline.** For signed-in people, every document is also saved on the device. If the connection drops you can keep typing, even close the tab or restart the browser; when the connection returns, offline edits from several people merge. A document you have opened before **opens with no connection at all** (a service worker lets the app itself start), and the dashboard lists what is available offline. **Signing out erases everything saved on the device.**
- **Version history.** Editors and owners can open **History**: the server keeps earlier states automatically (at most one every 10 minutes while people edit), and anyone can **name a version** ("Sent to the client"). Click a version to **preview** it, read-only and clearly marked, then **restore** it. A restore is a normal edit that everyone receives and that merges with what people are typing; the text it replaced is saved first as a "Before a restore" version, so a restore can itself be undone. Only the owner can delete a version. Everyone connected is told when a restore happens.
- **Export.** Download the document, or any past version, as a **web page**, **Markdown** or **plain text**, or choose **PDF** (it opens the browser's print dialog: choose "Save as PDF"). Anyone who can read a document can export it. Exported links and colours are checked and all text is escaped, so a hostile document cannot put a script or a booby-trapped link in the file.
- **Comments.** Commenters, editors and owners (signed in) select some words and press **Add comment**; the words stay highlighted for everyone who may see comments, even while other people type before, inside or after them. Threads have replies, can be edited by their author, resolved and reopened, and deleted (by their author, or by the owner). New comments from other people appear within a moment, without reloading. **Viewers and people who only have a link never see comments.** If the words a thread was about are deleted, the thread stays, shows them as they were, and says it lost its place. Comments are not part of the document and are not exported.
- The original Quill editor's data can be imported (`make import-legacy`) and given an owner (`make adopt-document`).

## How it works

Documents are **Yjs** CRDTs: tiny binary updates that can arrive late, out of order or twice and still converge. The browser edits with **Tiptap/ProseMirror**; a **Hocuspocus** server relays updates and saves them to **PostgreSQL**. An **nginx router** sends everyone on a document to the same sync node (two nodes run by default). **Django** is the control plane: it knows who people are and what they may do, and it signs a **60-second ticket** per document that the sync service verifies before letting a connection in. Redis carries "this person's access changed" messages so the sync service can drop connections immediately, and keeps a document in step across nodes for the moments it is open on two.

Read [docs/architecture.md](docs/architecture.md) for the design, [docs/adr/](docs/adr/README.md) for why each choice was made, and [docs/runbooks/](docs/runbooks/) for operating it.

## Repository layout

```
apps/
  api/       Django control plane: accounts, documents/sharing, tickets, JWKS, health, admin
  sync/      Node/TypeScript sync service: Hocuspocus, ticket auth, persistence, version history, its own SQL migrations; load and chaos tools in scripts/
  router/    nginx: sends each document's WebSocket to one sync node (the only sync port published)
  web/       React + Vite + Tiptap client (served by nginx, which also proxies /api to Django)
packages/
  editor-schema/   the Tiptap schema shared by web and sync (it is part of the data format)
docs/        architecture, decision records, and runbooks (docs/runbooks)
scripts/     helper scripts (.env bootstrap, the restore drill)
compose.yaml   local stack: postgres, redis, api, two sync nodes, the router, web
Makefile       the command entry point: run `make help`
```

## Prerequisites

- **Docker** (with Compose v2)
- **[uv](https://docs.astral.sh/uv/)** for Python (it installs Python 3.13 for you)
- **Node 22+** (24 LTS recommended, see `.nvmrc`) with **Corepack** (bundled with Node): run `corepack enable` once
- **make**

## Quick start

```bash
make install     # creates .env (fresh secrets), installs Python + Node dependencies, builds shared packages
make up          # builds and starts everything in containers
```

Open **http://localhost:5173**, choose **Create account**, then **New document**. To try sharing, open the document's **Share** dialog, then sign in as a second person in another browser (or a private window) and open the same link.

| What | URL |
|---|---|
| The editor | http://localhost:5173 |
| API health | http://localhost:8010/healthz · http://localhost:8010/readyz |
| Sync router health | http://localhost:1234/healthz (the router only; the nodes publish no port: see [the cluster runbook](docs/runbooks/cluster.md) to look inside one) |
| Django admin | http://localhost:8010/admin/ (create an admin with `cd apps/api && uv run python manage.py createsuperuser`) |

Stop with `make down` (the database volume is kept; `docker compose down -v` also deletes your accounts and documents).

### Import the old Quill rooms (optional, one-time)

Your original SQLite database is kept in `.local/legacy/` (git-ignored).

```bash
make import-legacy ARGS=--dry-run   # preview
make import-legacy                  # import
make adopt-document ID=<room-uuid> EMAIL=you@example.com   # give the room an owner (an account must exist)
```

Import never overwrites a document that already exists, skips empty rooms and names that are not UUIDs, and treats the old HTML as untrusted. Imported rooms have **no owner** until adopted, so nobody can open them until you run `adopt-document`. Then open `http://localhost:5173/d/<room-uuid>`.

### Develop natively (auto-reload)

```bash
make infra-up    # only Postgres + Redis in Docker
make api         # terminal 1: Django (runserver)
make sync        # terminal 2: sync service with reload
make web         # terminal 3: Vite dev server  (http://localhost:5173, proxies /api to Django)
```

`make migrate` applies both the Django and the sync service's database migrations.

### Quality gates

```bash
make check       # lint + type-check + all tests: exactly what CI runs
make test        # tests only
make lint        # ruff + eslint
make typecheck   # mypy (strict) + tsc
make e2e         # 118 end-to-end checks against the RUNNING stack (run `make up` first)
make compact     # convert stored documents to the denser format (ARGS=--dry-run to preview; docs/runbooks/storage-format.md)
make backup      # dump the database to backups/ (git-ignored)
make restore-drill   # prove point-in-time recovery on a throwaway Postgres (docs/runbooks/backup-and-restore.md)
```

Load and chaos tests are run on a **throwaway** stack, never the real one: see [docs/runbooks/load-and-chaos.md](docs/runbooks/load-and-chaos.md).

The API and sync tests need Postgres and Redis (`make infra-up`; `make test-api` and `make test-sync` do it for you). Each test run creates and drops its own throwaway database. `make e2e` registers throwaway accounts, and registration is rate limited per address (10 an hour), so after several runs use `make reset-limits` (development only: it empties the API's Redis cache database). The sync nodes also limit WebSocket connections per address (60 a minute, kept in each node's memory, so `make reset-limits` does not clear it) and every e2e connection comes from one address: **if you run it again within a minute or two and section 12 fails with "timed out waiting for all to sync", wait a minute**; the log says `upgrade refused: too many connection attempts`.

## Configuration

All configuration is environment variables. `.env.example` documents every one. `make env` creates `.env` (with random `DJANGO_SECRET_KEY` and `TICKET_SIGNING_SEED`) or, if one exists, **appends any variable it is missing without changing your values**. **`.env` is git-ignored: never commit it.** Default host ports (Postgres 5433, Redis 6380, API 8010, sync 1234, web 5173) were chosen to avoid clashes and can be changed in `.env`. Port 1234 is the **router**; the two sync nodes behind it publish nothing.

The settings you are most likely to touch:

| Variable | What it does |
|---|---|
| `TICKET_SIGNING_SEED` | Ed25519 key that signs tickets. Only Django has it; the sync service verifies with the public key at `/.well-known/jwks.json` |
| `SYNC_TICKET_JWKS_URL` | Where the sync service fetches that public key |
| `SYNC_ALLOWED_ORIGINS` | Browser origins allowed to open a WebSocket (exact match; a missing `Origin` is refused) |
| `SYNC_REDIS_URL` | Redis for "access changed" messages |
| `DJANGO_TRUSTED_PROXY_COUNT` / `SYNC_TRUSTED_PROXY_COUNT` | How many reverse proxies append to `X-Forwarded-For`. Used for rate limiting; a wrong value lets clients forge their address |
| `REGISTRATION_OPEN` | `false` stops new accounts being created |
| `SYNC_MAX_CONNECTION_AGE_SECONDS` | Longest a socket lives before it must fetch a new ticket (default 900) |
| `SYNC_SAVE_RETRY_BASE_MS` / `SYNC_SAVE_RETRY_MAX_MS` | Retry timing after a failed save (default 1000 / 30000) |
| `SYNC_VERSION_AUTO_INTERVAL_SECONDS` | At most one automatic version per document this often (default 600; `0` turns automatic versions off, named versions still work; maximum 86400) |
| `SYNC_VERSION_AUTO_MAX` / `SYNC_VERSION_NAMED_MAX` | Versions kept per document: automatic ones (the oldest are deleted; default 100) and named ones (further requests are refused; default 200) |

## Security notes

- **Authentication and authorization are real.** Passwords are hashed with Argon2. Sessions are `HttpOnly`, `SameSite=Lax` cookies (`Secure` in production). Every non-GET API call needs a CSRF token. Login and registration are rate limited.
- **The sync service never trusts the browser.** A connection needs a ticket signed by Django, bound to one document and one role, valid for 60 seconds. The WebSocket's `Origin` must be allowed. A viewer's or commenter's writes are **dropped by the server** whatever the page does. See [ADR 0008](docs/adr/0008-signed-websocket-tickets.md) and [ADR 0009](docs/adr/0009-authorization-and-enforcement.md).
- **The old `dev-open` mode no longer exists.** There is no way to run the sync service without ticket verification ([ADR 0006](docs/adr/0006-auth-deny-by-default-dev-open.md), superseded).
- nginx serves a strict Content-Security-Policy (no inline scripts, no `eval`, no framing).
- Document ids must be canonical lowercase UUIDs. Anything else (the old app turned `/favicon.ico` into a "room") is rejected before touching the database.
- Document text is never written to logs.
- The secret key that used to be committed in `settings.py` is in git history. Treat it as **compromised**; nothing here uses it.
- Containers run as non-root users, and published ports bind to `127.0.0.1` only.

## Troubleshooting

**The editor says it can't open the document (reason: Forbidden).** The sync service refused the ticket. The usual cause is an old `.env` without `TICKET_SIGNING_SEED`: run `make env`, then `docker compose up -d` to recreate the containers. A page on a different origin than `SYNC_ALLOWED_ORIGINS` is refused too.

**"Unavailable".** The sync service could not fetch Django's public keys (`SYNC_TICKET_JWKS_URL`), or it is refusing something it cannot do right now (its node has lost Redis and does not hold this document yet, or it is at a limit). Check that the API and Redis are up (`docker compose ps`); the browser retries by itself.

**A document will not open behind my own proxy.** Connections must arrive at `ws://host/<document id>`: the node refuses a URL whose path does not name the document in the ticket (`SYNC_REQUIRE_DOCUMENT_PATH`). A proxy that rewrites or drops the path breaks that, and breaks the routing too.

**The page looks out of date after an upgrade.** The app is kept by a service worker so it can start offline; a new version takes over at once but is used from the *next* visit, so reload once. To force it: browser developer tools → Application → Service Workers → Unregister (and "Clear site data" if you also want to drop the saved offline copies).

**A document will not open offline.** Only documents you have opened **while signed in** are saved on the device, and signing out erases them. The dashboard shows what is available offline.

**Sign-up or sign-in says "Too many attempts".** Rate limits are per address. Wait, or on a development machine run `make reset-limits`.

**A port is already in use.** Change the matching `*_PORT` in `.env` and re-run `make up`. Changing `VITE_SYNC_URL` (the address the *browser* uses to reach the sync service) also needs `make up`, because it is baked into the web image at build time.

**`make` says `pnpm: command not found`.** Run `corepack enable`, or use the Makefile targets, which call `corepack pnpm` directly.

**Start over with an empty database.** `docker compose down -v`, then `make up`. This also deletes accounts.

## Known limitations

- **No email verification, password reset or change-password** (they need outgoing email). Consequently you can only share with someone who **already has an account**.
- Changing a document's link access reconnects **everyone**, including the owner, who sees a brief "Offline" message (about a second).
- A `commenter` cannot change the text, but can comment (see below); a `viewer` can only read.
- **Comments can lose their place.** A thread is attached to its words by a position that survives typing, with the quoted words as a fallback. If the paragraph is turned into a heading or list, split in front of the words, or cut and pasted, the position is lost and the thread is found again by its words (shown as approximate). If the words are deleted, changed too much, or appear twice, the thread stays in the panel, with the words as they were, but is not highlighted. Pressing Enter *inside* commented words leaves the highlight ending at the split.
- **Deleted text lives on in a comment's quote.** Removing something sensitive from the document does not remove it from a thread that was about it, until the thread is deleted (the owner can delete any thread).
- A commenter could fill a document's 200 thread slots; the owner can delete them. There is no per-person cap yet. Limits: 2,000 characters a comment, 50 comments a thread, 1,000 a document, 240 comment writes an hour per account.
- Comments need a connection (they are not kept for offline use), have no @mentions and send no email (the app cannot send email yet), and are plain text. People who only have a link cannot comment, even on a document anyone with the link may edit; they need an account.
- A stolen ticket works for up to 60 seconds; tickets are not single-use yet.
- Login, registration, document creation and tickets need Redis (their rate limiter fails closed), so a Redis outage stops sign-ins and new connections while open sessions keep editing.
- **Saved copies on the device are not encrypted**, so anyone who can use that browser profile can read them until the person **signs out** (which erases them). An expired session or a closed browser does *not* erase them: that would destroy unsynced offline edits. If the browser itself will not give the app storage, the status says changes are held only in the open tab. A write over the browser's storage quota fails silently, and some browsers (notably Safari) may delete site data after about a week without a visit.
- Offline, a document's saved title and role can be out of date; the server decides at the next connection. Creating, deleting and sharing documents need a connection.
- The offline service worker needs HTTPS (or `localhost`). Its update flow (a new version replacing the old one) is configured but was only exercised for first install.
- A cursor is shown only while that person's editor has focus (Tiptap's behaviour), so someone in a background tab has no visible caret, though they still appear in the "who is here" row.
- **Stored documents are denser, not smaller forever.** New saves use a more compact encoding and `make compact` converts the rest; the saving is real on heavily edited documents (measured 23 to 67%) and negligible on tiny ones. Each saved version is still a whole copy of the document, so version storage grows with document size (bounded by the retention settings above). **During a rolling deploy from an older release, set `SYNC_STATE_FORMAT=1` first** ([runbook](docs/runbooks/storage-format.md)).
- **There is no limit on how large one document may grow.** A malicious editor is bounded only by a byte-rate limit per connection (1 MiB a second) and the connection limits. It needs a product decision.
- **A document lives on one node.** A single very hot document cannot be spread over more nodes. One node reached its ceiling at about 3000 connections in the load test (on one laptop, generator and servers sharing it).
- **Open source nginx cannot health-check.** While a sync node is down, each new connection to one of its documents spends one second finding that out; remove a node that stays down from the router's list ([runbook](docs/runbooks/cluster.md)).
- **Failure cases knowingly left open** (details in [ADR 0015](docs/adr/0015-routing-and-fanout.md)): a connection arriving in the instant before a node notices Redis is gone can hang up to 30 seconds; a new document opened during a Postgres outage hangs about 20 seconds before the browser retries; version operations are serialised per node, not across nodes, and the "versions changed" notice is not relayed to the other node; cursor colours can collide for people on different nodes.
- Nodes cannot **start** against a read-only database; a node that is already running just logs failed saves and carries on.
- Redis has no persistence in the development stack (nothing in it is irreplaceable), and the development Postgres has no WAL archiving. Production backups are a runbook, proven by `make restore-drill`, not something the stack does for you.
- **A document's history keeps text that was deleted from it.** Anyone who can edit can read earlier versions, so deleting something sensitive from the text does not remove it from the history until an owner deletes the versions containing it.
- Any editor can restore a version, which replaces everyone's current text (after saving it as a safety version). There is no separate permission for it.
- Automatic versions are coarse: edits made and replaced within one interval are not recoverable unless someone named a version. A restore cannot be undone with Ctrl+Z; use the "Before a restore" version it creates.
- History is not available to viewers, commenters or link visitors, and needs a connection (it is not kept for offline use). Exporting to Word is not supported.
- Exported Markdown writes underline, colour and alignment as inline HTML, which some Markdown renderers strip, leaving plain text.
- `cryptography` is pinned below 47: version 47 crashes (illegal instruction) inside Docker on the Apple Silicon setup this was built on. Dependabot is told to skip it; see `apps/api/pyproject.toml`.
- In dark mode the colour pickers show a black/white placeholder for "no colour set".

## Roadmap

| Phase | Goal | Status |
|---|---|---|
| 0 | Foundation: monorepo, toolchain, CI, containers, config and secrets hygiene | **Done** |
| 1 | CRDT core: Tiptap + Yjs editor, persistence, legacy data import, convergence tests | **Done** |
| 2 | Identity and permissions: accounts, roles, signed tickets, read-only enforcement | **Done** |
| 3 | Collaboration features. **3A** presence and offline, **3B** version history and export, **3C** comments | **Done** |
| 4 | Scale and reliability: multi-node routing and fan-out, a denser stored format with verified compaction, load shedding, load and chaos tests, a drilled restore. A few failure cases are left open (see above) | **Done** |
| 5 | Production readiness: IaC, observability, runbooks, security review | Planned |
