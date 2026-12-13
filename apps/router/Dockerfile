# The sync router: sends everyone who opens one document to the SAME sync node (ADR 0015).
#
#   docker build -f apps/router/Dockerfile .          (the build context is the repository root, like the other images)
#
# It is plain nginx. The only thing it knows about the application is that a WebSocket URL looks like
# /<document id>, and that the same id must always reach the same node. It holds no state.
FROM nginxinc/nginx-unprivileged:1.30-alpine

# Rendered at container start: the entrypoint substitutes the one variable named in the filter (so nginx's
# own $variables are left alone) and writes conf.d/default.conf.
COPY apps/router/router.conf.template /etc/nginx/templates/default.conf.template
# Settings that are the same everywhere (the shared-memory zone and the Upgrade map).
COPY apps/router/10-http.conf /etc/nginx/conf.d/10-http.conf
# Runs before nginx starts and writes the list of nodes from $SYNC_NODES (see the script).
COPY --chmod=755 apps/router/40-sync-nodes.sh /docker-entrypoint.d/40-sync-nodes.sh

ENV NGINX_ENVSUBST_FILTER='^(ROUTER_MAX_CONNECTIONS_PER_IP)$' \
    SYNC_NODES=sync:1234 \
    ROUTER_MAX_CONNECTIONS_PER_IP=200
EXPOSE 8080
