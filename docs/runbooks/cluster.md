# Runbook: the sync cluster

How the sync tier runs, how to change it, and what to do when part of it breaks. The reasoning is in [ADR 0015](../adr/0015-routing-and-fanout.md); the measurements and the known limits are there too.

## How it is laid out

```
 browsers ──► sync-router (nginx, the only published port, 1234)
                 │  hash of the URL path /<document id>
                 ├──► sync    (node 1, no published port)
                 └──► sync-2  (node 2, no published port)
                         │            │
                         └─► Postgres ◄┘      (documents, history, saved state)
                         └─► Redis ◄──┘       (access-change events, comments notices, fan-out)
```

- The same document always goes to the same node, so nodes share almost no work.
- **Redis fan-out only matters for the brief windows when one document is open on two nodes** (a node died and its documents moved, it came back and they move home, or a deploy is replacing nodes).
- Nodes publish no port. Reach one with `docker compose exec <service> ...`.

## Looking at it

| What | Command |
|---|---|
| Is the router up? | `curl -s localhost:1234/healthz` returns `{"status":"ok"}` (says nothing about the nodes) |
| What does a node hold? | `docker compose exec -T sync node -e "fetch('http://127.0.0.1:1234/statusz').then(r=>r.text()).then(console.log)"` |
| Is one document open on this node? | the same with `/statusz?doc=<id>`; `"loaded": true` means yes |

`/statusz` returns `node`, `draining`, `documents`, `connections`, `openSockets`, `limits` and `fanout` (`up`, `down` or `off`). It lists no document ids. **A document should be open on exactly one node**; two means a split window, which resolves as the older connections end.

## Adding a node

1. In `compose.yaml` copy the `sync-2` block as `sync-3` with `SYNC_NAME: sync-3`.
2. Add `sync-3:1234` to the router's `SYNC_NODES` and to its `depends_on`.
3. `docker compose up -d --build`. The router restarts (nginx looks the names up once, at start).

Only the documents whose hash now points at the new node move; the rest stay where they are. The ones that move are served by the new node the next time someone connects, and for a while both nodes may hold one.

## Removing a node (or taking a dead one out)

Open source nginx has **no active health check**, so while a node is down every new connection to one of its documents spends the connect timeout (1 second) before moving on. For an outage that lasts more than a few minutes:

1. Remove it from the router's `SYNC_NODES`.
2. `docker compose up -d sync-router`.

Its documents move to the next node on the ring.

## Deploying a new version without disturbing people

Replace the nodes **one at a time**:

1. `docker compose up -d --build --no-deps sync`. The node is told to stop: it **refuses new connections** (so the router sends them to the other node), saves what is unsaved, then closes its connections. People on it reconnect, through the router, to the other node, in about 2 seconds.
2. Wait until it is healthy (`docker compose ps`), then do the same for `sync-2`.

If the release changes the storage format, read [storage-format.md](storage-format.md) first: the order matters.

## When something breaks

| What | What people see | What to do |
|---|---|---|
| A node dies | The people on it are cut off and are back in about 2 seconds, on the other node. Nothing is lost: their editors keep every edit, and what the node had not saved yet is sent again | Restart it. Documents move home as people reconnect |
| Redis is down | Open documents keep working. A **new** document is refused (`Unavailable`) until Redis returns, on the nodes that have noticed. Access changes are not applied until it is back; every node closes every connection once when it returns, so nobody keeps a stale permission | Bring Redis back. Django's login and ticket endpoints also depend on it |
| Postgres is down | Open documents keep editing; saves retry until it is back, and **nothing typed during the outage is lost**. New documents cannot be opened. `/readyz` fails | Bring it back. Nodes cannot **start** against a read-only database, so a demoted primary needs promoting first |
| One node is overloaded | It refuses new connections (`503`, `Retry-After: 5`) and the router tries the other node | Add a node |

## Known limits (kept open on purpose)

- A document lives on **one** node, so one very hot document cannot be spread.
- Version-history operations are serialised per node, not across nodes. Two restores of one document in a split window merge like concurrent edits, and each saves a safety version first.
- A connection arriving in the instant before a node notices that Redis is gone can hang up to 30 seconds. A new document opened during a Postgres outage hangs about 20 seconds instead of being refused.
- See the end of [ADR 0015](../adr/0015-routing-and-fanout.md) for the rest.
