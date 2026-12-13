# Runbook: load and chaos tests

Two tools in `apps/sync/scripts` that answer "how much can this take?" and "what happens when part of it breaks?" with measurements, on a stack you can throw away. Results from the first runs are in [ADR 0015](../adr/0015-routing-and-fanout.md).

**Both tools sign their own WebSocket tickets from the stack's `TICKET_SIGNING_SEED`, and the chaos tool kills containers.** Use them only on a throwaway stack. Both refuse to run without `--confirm-disposable`, and the chaos tool refuses the real development project (`collab-editor`) outright.

## 1. A throwaway stack

The development stack is pinned to the compose project name `collab-editor`. Make a copy of the repository with its own secrets, ports and project name, so it cannot touch the real one:

```
rsync -a --exclude node_modules --exclude dist --exclude .git --exclude .venv --exclude /.env --exclude .local ./ /tmp/collab-load/
cd /tmp/collab-load && make env           # a new .env with new random secrets
```

In that copy's `.env`, change every port and origin to unused ones (these are what the first runs used):

```
POSTGRES_PORT=25433   REDIS_PORT=26380   API_PORT=28010   SYNC_PORT=21234   WEB_PORT=25173
DJANGO_CSRF_TRUSTED_ORIGINS=http://localhost:28010,http://localhost:25173
SYNC_ALLOWED_ORIGINS=http://localhost:25173
VITE_SYNC_URL=ws://localhost:21234
```

Start it under its own project name, **on every command** (do not `export` it: a stray export would point later commands at the wrong stack):

```
SYNC_UPGRADE_RATE_LIMIT_PER_MINUTE=1000000 ROUTER_MAX_CONNECTIONS_PER_IP=20000 \
  COMPOSE_PROJECT_NAME=collab-load docker compose up -d --build --wait
```

The two raised limits matter: one load generator is one client address, and the per-address guards (which are right for production) would otherwise be the thing being measured.

## 2. Load

```
cd apps/sync
npx tsx --env-file=/tmp/collab-load/.env scripts/load.ts \
  --sync ws://localhost:21234 --origin http://localhost:25173 --confirm-disposable \
  --documents 200 --clients 5 --duration 30 --docker-project collab-load
```

It opens real Hocuspocus clients (the library the web app uses), one WebSocket each, through the router. One person per document types, about four keystrokes a second, at random places in a shared text. Every keystroke carries a timestamp that the others read back, so it reports **how long a keystroke takes to reach another person**.

| Option | Meaning |
|---|---|
| `--scenario spread` (default) | many documents, a few people each |
| `--scenario hot` | one document with many people (`--clients 50 --writers 5` by default) |
| `--documents N --clients N --writers N` | the shape of the crowd |
| `--duration S --warmup S` | seconds measured, and typed before measuring |
| `--flush-delay-ms N` | client batching. `0` (default) measures the servers alone; the web app uses `100`, which a real browser adds on top |
| `--slo-p95-ms N` | fail the run above this p95 (default 100: **my own budget**, the project never set one) |
| `--docker-project NAME` | also report CPU and memory of that project's containers, and where documents landed |

It ends with checks, and **exits non-zero** if any fails:

- everyone got the document; no connection closed by the server; no ticket refused;
- **everyone on every document ended with the same text, with every typed character** (nothing lost), and a person arriving afterwards sees the same;
- the p95 budget;
- **the generator itself kept up.** It reports its own event-loop stall. If it could not keep up, the delays include its stalls and the run proves nothing.

Read the numbers as "this much, on this machine", not as a capacity promise: the generator and every server share one computer. Compare **runs on the same machine**: stop one node (`docker compose stop sync-2`) and repeat to see what a second node buys.

## 3. Chaos

```
npx tsx --env-file=/tmp/collab-load/.env scripts/chaos.ts \
  --sync ws://localhost:21234 --origin http://localhost:25173 \
  --project collab-load --confirm-disposable
```

`--scenario` picks one of `kill-node`, `drain-node`, `restart-redis`, `stop-postgres` (default: all). `--documents N --clients N --outage-seconds N` size it.

Each scenario breaks one thing while people type, then checks what must survive. The same promises everywhere: **nobody lost an edit**; people who were cut off got back in; nothing was served that should have been refused.

- `kill-node` and `stop-postgres` end with the strongest check: **every sync node is killed and started again**, so nothing is in memory anywhere, and a brand-new person must still see all the text. It can only have come from Postgres. For `stop-postgres` that includes what was typed *during* the outage.
- It leaves the stack whole between scenarios.

Output is a list of `PASS`/`FAIL` lines with notes (who was cut off, for how long). Exit code is non-zero if any check fails.

## 4. Writing a new scenario

`scripts/load/fleet.ts` has the people, `docker.ts` the container helpers. A new scenario is a function that starts a fleet, breaks something, waits for recovery, and returns checks. Two lessons from writing the first ones:

- **Start watching before the thing returns.** A reconnect can be over by the time a container's health check passes.
- **A check that cannot fail is worthless.** Each check here was made to fail at least once on purpose (a mutation, or a deliberately wrong expectation) before it was trusted. The first version of one test passed whether the connection was refused or simply hung.

## 5. Tear it down

```
cd /tmp/collab-load && COMPOSE_PROJECT_NAME=collab-load docker compose down -v --rmi local
rm -rf /tmp/collab-load
```
