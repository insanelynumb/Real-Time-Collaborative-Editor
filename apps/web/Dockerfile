# syntax=docker/dockerfile:1
# Build context is the REPOSITORY ROOT (the pnpm lockfile and the shared package live there):
#   docker build -f apps/web/Dockerfile .

# ---- build: install, compile the shared package, bundle the app -----------------
FROM node:25-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /repo

# Manifests first so the dependency layer is cached until a dependency changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/sync/package.json apps/sync/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/editor-schema/package.json packages/editor-schema/package.json
RUN pnpm install --frozen-lockfile --filter @collab/web...

COPY tsconfig.base.json ./
COPY packages/editor-schema packages/editor-schema
COPY apps/web apps/web

# The sync service's public WebSocket URL is baked into the bundle at build time (Vite inlines
# VITE_* variables), so it is public by definition. Never pass a secret here.
ARG VITE_SYNC_URL=ws://localhost:1234
ENV VITE_SYNC_URL=$VITE_SYNC_URL
RUN pnpm --filter @collab/editor-schema run build && pnpm --filter @collab/web run build

# ---- runtime: static files behind an unprivileged nginx -----------------------------
FROM nginxinc/nginx-unprivileged:1.30-alpine AS runtime
# nginx.conf.template is rendered at container start: the entrypoint substitutes the two variables
# below (the filter stops it touching nginx's own $variables) and writes conf.d/default.conf.
COPY apps/web/nginx.conf.template /etc/nginx/templates/default.conf.template
ENV NGINX_ENVSUBST_FILTER='^(API_UPSTREAM|SYNC_ORIGIN)$' \
    API_UPSTREAM=http://api:8000 \
    SYNC_ORIGIN=ws://localhost:1234
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
