#!/bin/sh
# Writes nginx's list of sync nodes from the SYNC_NODES environment variable, e.g.
#
#   SYNC_NODES=sync-1:1234,sync-2:1234
#
# into /etc/nginx/conf.d/00-sync-upstream.conf, which nginx loads before the server block that uses it.
# (A template cannot loop over a variable-length list, which is why this is a script.)
#
# `hash $uri consistent` is the whole routing rule: the node is chosen from the URL path, which is
# "/<document id>", so the same document always goes to the same node. "Consistent" (ketama) means that
# when a node is added or removed, only the documents that were on it move; the rest stay where they are.
#
# max_fails=0: nginx keeps NO memory of failures. This is deliberate, and measured (see ADR 0015):
#
#   nginx's passive health tracking is built for short requests. After a node fails once, the node is only
#   fully trusted again when a request to it COMPLETES successfully, and a WebSocket completes only when it
#   closes, which may be hours away. Until then nginx lets ONE new connection through every fail_timeout and
#   sends everyone else to the next node on the ring. After a node was stopped and restarted on the load rig,
#   roughly half of the test documents were split across both nodes for minutes (one case: 18 minutes after
#   the last failure), with no error in any log. With max_fails=0 the owner of a document is ALWAYS tried
#   first, and a failed connection retries on the next node for THAT request only (proxy_next_upstream).
#   The same replay then produced no split at all across ten probes.
#
# The price is that while a node is down, every new connection to one of its documents spends
# proxy_connect_timeout (1s) finding that out before it moves on. Open source nginx has no active health
# check, so for an outage that lasts, take the node out of SYNC_NODES and restart the router; only the
# documents that lived on it move (that is what "consistent" buys).
set -eu

: "${SYNC_NODES:?SYNC_NODES must list the sync nodes, for example sync-1:1234,sync-2:1234}"

out=/etc/nginx/conf.d/00-sync-upstream.conf
{
  echo "upstream sync_nodes {"
  echo "    hash \$uri consistent;"
  count=0
  for node in $(echo "$SYNC_NODES" | tr ',' ' '); do
    # The value ends up inside a config file, so allow only what a host:port can contain.
    case "$node" in
      *[!A-Za-z0-9.:_-]*) echo "SYNC_NODES: refusing the entry '$node'" >&2; exit 1 ;;
    esac
    echo "    server $node max_fails=0;"
    count=$((count + 1))
  done
  echo "}"
  if [ "$count" -eq 0 ]; then echo "SYNC_NODES lists no nodes" >&2; exit 1; fi
} > "$out"

echo "sync router: routing to $(grep -c '^    server ' "$out") node(s): $SYNC_NODES"
