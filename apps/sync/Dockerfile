# syntax=docker/dockerfile:1
# Build context is the REPOSITORY ROOT (the pnpm lockfile is shared across apps):
#   docker build -f apps/sync/Dockerfile .

# ---- base: Node LTS + pnpm (version pinned by package.json "packageManager") ---
FROM node:24-slim AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /repo

# ---- build: install, compile, extract a production-only tree ------------------
FROM base AS build
# Manifests first so the dependency layer is cached until a dependency changes.
# Every workspace member's manifest is needed for --frozen-lockfile to validate.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/sync/package.json apps/sync/package.json
COPY apps/web/package.json apps/web/package.json
RUN pnpm install --frozen-lockfile --filter @collab/sync...

COPY tsconfig.base.json ./
COPY apps/sync apps/sync
RUN pnpm --filter @collab/sync run build
# Copies package.json + dist/ and installs only production dependencies.
RUN pnpm --filter @collab/sync deploy --prod /out

# ---- runtime ---------------------------------------------------------------
FROM node:24-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 1234
CMD ["node", "dist/index.js"]
