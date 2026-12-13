# 0015. More than one sync node: the router sends a document to one node by hashing its id; Redis fan-out is the safety net

- Status: Accepted
- Date: 2026-12-08

## Context

One Node process handles every connection of every document, and a Node process uses one CPU core for JavaScript. To serve more people, or to survive a node dying, there must be several nodes, and the question is **which node serves which document**.

Facts that shaped the answer, each measured or proved while building it:

- **Hocuspocus' Redis extension does not reduce load.** It makes every instance see every message of every document it has open. It is a way to keep one document correct when it is open on two nodes, not a way to spread work.
- **That extension can skip a save.** It takes a lock around storing, and treats "Redis is unreachable" the same as "another node is saving", so it skips our save. A failing test proved a document could be unloaded unsaved this way. Our saves already merge with what is stored and are serialised by a Postgres row lock ([ADR 0005](0005-document-persistence.md)), so the lock is unnecessary: `lockTimeout: 0` turns it off.
- **`broadcastStateless` is relayed to other nodes without its filter.** The history notice ("versions changed") is meant for editors and owners only; relayed across nodes it reached viewers. Proved with a test, then fixed by sending per connection instead.
- **nginx's passive failure tracking is built for short requests, and a WebSocket is not one.** After a node fails once, nginx trusts it fully again only when a request to it *completes*, and a WebSocket completes when it closes, which may be hours away. Until then it lets one new connection through every `fail_timeout` and sends everyone else to the next node. On the load rig, after a node was stopped and restarted, about half of the test documents were split across both nodes for minutes (once, 18 minutes after the last failure), with **no error in any log**. The decision trace of nginx's debug log showed it: the document's owner was skipped for every connection after the first, with each one a clean `101`.
- **How the Redis client behaves when Redis cannot be reached depends on *how* it cannot be reached.** With a proxy that resets the connection it failed within seconds; with Redis' address no longer answering, a new document's connection hung for 30+ seconds. A refusal must not depend on that.
- **Placement is only half of failover.** A cut-off client reconnects after its own back-off (1 s first), then the router has to find a node. Both are measured below.

## Decision

### One document, one node

- **The routing key is the URL path:** the web app connects to `ws://host/<document id>` (`syncUrlFor`). The node checks that the path names the document in the ticket and refuses a mismatch, so a client cannot steer one document's traffic to another document's node ([ADR 0008](0008-signed-websocket-tickets.md)).
- **The router is nginx** (`apps/router`) with `hash $uri consistent` (ketama): the same document always goes to the same node, and when a node is added or removed only the documents that lived on it move.
- **It forwards only a WebSocket to a lowercase-UUID path.** Everything else is a 404, including the nodes' `/readyz` and `/statusz`, which are for operators inside the network. It **replaces** `X-Forwarded-For` with the real peer address (a client cannot forge it) and limits connections per address. Nodes publish no ports; `SYNC_TRUSTED_PROXY_COUNT=1`.

### Failover: no memory, one connection at a time

- The upstream is `max_fails=0`: **nginx remembers no failures.** The owner is always tried first; a failed connect or a `503` retries on the next node on the ring **for that connection only** (`proxy_next_upstream error timeout http_503`, `proxy_connect_timeout 1s`). The same replay that split half the documents produced **no split across ten probes**.
- The price: while a node is down, every new connection to one of its documents spends the connect timeout (measured: 1 s) finding that out. Open source nginx has no active health check, so for an outage that lasts, take the node out of `SYNC_NODES` and restart the router ([runbook](../runbooks/cluster.md)).
- **A draining node refuses new connections** with `503` and `Retry-After: 1`. Its readiness check already failed, but this router never polls it, so the refusal has to come from the node.

### Redis fan-out, for the moments one document is on two nodes

- It is the Hocuspocus extension, with `lockTimeout: 0`, a unique `identifier` per node, a per-deployment channel prefix, and fast-failing client options. It exists for failover, failback and rolling deploys, when for a short while the same document can be open on two nodes.
- **Fail closed for new documents, open for open ones.** While a node's Redis link is down it refuses, at once, a document it does not hold (`Unavailable`, 4503), because it cannot tell whether another node holds it. A document already open **on that node** keeps taking people and keeps editing, and **saves never depend on Redis**.
- Version-history notices go to each connection individually, so the role filter holds across nodes. A restore is announced with `broadcastStateless` on purpose, so it reaches everyone.
- `GET /statusz` on each node (`node`, `draining`, `documents`, `connections`, `fanout`, `limits`; `?doc=<id>` adds whether that document is loaded here) lists no document ids.

## Alternatives considered

- **Redis fan-out alone, no routing.** Every node holds every document: CPU does not shrink as nodes are added. Rejected as the primary mechanism.
- **Stick people to a node by cookie or IP.** Two people on one document would land on different nodes: the exact case routing exists to avoid.
- **Route in Django** (hand back a node address with the ticket). Works, but puts a control-plane round trip and a stale-address problem in front of every connect, and the ticket already names the document.
- **nginx with `max_fails=1` and a shared zone.** The first thing tried. It cut the splitting (one document in eight, by a single connection) but did not remove it; the cause was the "completes only when closed" rule, not the sharing.
- **HAProxy, Envoy or a cloud load balancer with active health checks and consistent hashing.** The right tools for production at scale, and a drop-in replacement for the router: nothing else depends on nginx.

## Consequences

Measured on one laptop (a 14-CPU Docker VM), with the load generator and every server sharing it, so **read these as "this much, here", not a capacity promise**. Each person is a real provider on its own WebSocket; one person per document types, about four keystrokes per second.

| Run | Delivery delay (keystroke to another person) | CPU of one core |
|---|---|---|
| 1000 people, 200 documents, 2 nodes | p50 0.9 ms, p95 2.3 ms, p99 4.7 ms | nodes ~20%, router 13% |
| 3000 people, 600 documents, 2 nodes | p50 1.3 ms, p95 4.3 ms, p99 17 ms | nodes ~50% (peak 66%), router 42% |
| the same 3000 people on **one** node | p95 35 ms and 93 ms in two runs, p99 79 ms and 355 ms | the node 82–89% (peak 98–124%) |
| one hot document: 50 people, 5 typing | p50 3.7 ms, p95 8.7 ms, p99 13 ms | nodes under 10% |

One node reaches its ceiling at about 3000 connections with this traffic; two nodes at half each have wide headroom. **A single document lives on a single node**, so a very hot document cannot be spread over more nodes.

| Chaos | What a person feels | What is checked |
|---|---|---|
| node **killed** | cut off after ~50 ms, back in ~2.1 s (1 s client back-off + 1 s connect timeout to the dead address) | no edit lost; no document on two nodes; **after killing every node, a new person still sees all the text from Postgres** |
| node **stopped** (a deploy) | cut off after ~1.1 s (the node first saves what is unsaved), back ~2 s later | same |
| Redis stopped and started | open documents stay connected and keep receiving edits; when Redis returns every connection is closed **once** to re-authenticate ([ADR 0009](0009-authorization-and-enforcement.md)), ~1.1 s each | no edit lost |
| Postgres stopped and started | open documents stay connected and keep editing; nobody is disturbed when it returns | edits typed **during** the outage are saved after it returns and survive killing every node |

Known limits, written down rather than hidden:

- **Open: a connection that arrives in the instant before a node has noticed its Redis link is gone can hang** (up to the client's 30 s no-message timer). Once the node knows, it refuses at once.
- **Open: a new document opened during a Postgres outage hangs about 20 s** instead of being refused quickly. A failed load is not surfaced to the client promptly.
- A person opening a brand-new document during either outage gets in about 20 s after recovery, because of that 30 s timer.
- **Version operations (save, restore, delete) are serialised per node, not across nodes.** Two restores of one document in a split window merge like concurrent edits, and each saves a safety version first, so both are undoable. A Redis lock was not built.
- The "versions changed" notice is not relayed to editors on the other node.
- Cursor colours are assigned per node and can collide for two people on different nodes.
- nginx resolves the node names once, at start: a node that comes back on a new address needs a router restart.
- The drain refusal is unit-tested, but the chaos run cannot show a benefit: a stopped node exits about a second after the signal, before clients return.
- Nodes cannot **start** against a read-only database (migration bookkeeping writes). They fail loudly; a node already running only logs failed saves and carries on.
