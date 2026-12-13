.DEFAULT_GOAL := help

# Load .env so ports and settings are shared by every target (no-op if the file is absent).
ifneq (,$(wildcard .env))
include .env
export
endif

API_PORT ?= 8010
PNPM := corepack pnpm

.PHONY: help env install packages infra-up infra-down up down logs migrate migrate-api migrate-sync \
        api sync web import-legacy adopt-document e2e compact backup restore-drill reset-limits lint format typecheck test test-packages \
        test-api test-sync test-web test-scripts check clean

help: ## Show this help
	@grep -hE '^[a-zA-Z0-9_-]+:.*## ' $(firstword $(MAKEFILE_LIST)) | awk 'BEGIN {FS = ":.*## "} {printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}'

# ---- setup ------------------------------------------------------------------

env: ## Create .env (new secret key), or append variables an older .env is missing
	python3 scripts/init_env.py

install: env ## Install all dependencies (Python via uv, Node via pnpm) and build shared packages
	cd apps/api && uv sync
	$(PNPM) install
	$(MAKE) packages

# The web app and sync service import this compiled package, so it must be built first.
packages: ## Build the shared TypeScript packages (packages/*)
	$(PNPM) --filter "./packages/*" run build

# ---- containers -------------------------------------------------------------

infra-up: env ## Start only Postgres + Redis (then run the apps natively)
	docker compose up -d --wait postgres redis

infra-down: ## Stop containers (the database volume is kept)
	docker compose down

up: env ## Build and start the WHOLE stack in containers
	docker compose up -d --build --wait

down: infra-down ## Alias for infra-down

logs: ## Follow container logs
	docker compose logs -f

# ---- run natively (each in its own terminal) --------------------------------

migrate: migrate-api migrate-sync ## Apply database migrations for the API and the sync service

migrate-api: infra-up
	cd apps/api && uv run python manage.py migrate

migrate-sync: infra-up packages
	cd apps/sync && $(PNPM) run migrate

api: migrate-api ## Run the Django API with auto-reload
	cd apps/api && uv run python manage.py runserver 127.0.0.1:$(API_PORT)

sync: migrate-sync ## Run the sync service with auto-reload
	cd apps/sync && $(PNPM) run dev

web: packages ## Run the Vite dev server (http://localhost:5173)
	cd apps/web && $(PNPM) run dev

import-legacy: migrate-sync ## One-time: import the old Quill rooms (use ARGS=--dry-run to preview)
	cd apps/sync && $(PNPM) run import-legacy $(ARGS)

# Imported documents exist in the sync service but have no owner, so nobody can open them until
# they are adopted by an account:  make adopt-document ID=<room-uuid> EMAIL=you@example.com
adopt-document: migrate-api ## Give an owner to an imported document (ID=<uuid> EMAIL=<account>)
	@test -n "$(ID)" -a -n "$(EMAIL)" || { echo "usage: make adopt-document ID=<document-uuid> EMAIL=<account email>"; exit 1; }
	cd apps/api && uv run python manage.py adopt_document $(ID) $(EMAIL)

# ---- verifying a running stack ---------------------------------------------------

e2e: ## End-to-end check against the RUNNING stack (run `make up` first)
	cd apps/sync && $(PNPM) run e2e

# Converts stored documents and versions to the denser storage format. Safe while serving; it proves every
# conversion and never overwrites a newer save. Preview first: make compact ARGS=--dry-run
# Roll back with: make compact ARGS="--target 1".   See docs/runbooks/storage-format.md
compact: ## Convert stored documents to the compact storage format (ARGS=--dry-run to preview)
	docker compose exec -T sync node dist/compact.js $(ARGS)

# ---- backups --------------------------------------------------------------------------------

# A logical dump of the whole database (accounts, documents, history) as one file. A quick safety copy, e.g.
# before an upgrade. It captures one moment; production also archives the write-ahead log so it can be
# restored to ANY moment (docs/runbooks/backup-and-restore.md). Restore with pg_restore (see the runbook).
backup: ## Dump the database to backups/collab-<time>.dump
	@mkdir -p backups
	@f=backups/collab-$$(date +%Y%m%d-%H%M%S).dump; \
	  docker compose exec -T postgres sh -c 'pg_dump -U "$$POSTGRES_USER" -d "$$POSTGRES_DB" -Fc' > $$f \
	  || { rm -f $$f; echo "backup failed"; exit 1; }; \
	  echo "wrote $$f ($$(wc -c < $$f | tr -d ' ') bytes)"

# Proves point-in-time recovery works: base backup, a disaster, restore to just before it. Uses a throwaway
# Postgres in Docker; touches nothing real.
restore-drill: ## Prove point-in-time recovery works (throwaway Postgres in Docker)
	scripts/pitr-drill.sh

# Registration and login are rate limited per address, so repeated end-to-end runs can hit the
# limit. This clears the counters. Development only: it empties the API's Redis cache database.
reset-limits: ## Clear rate-limit counters in the dev Redis (development only)
	docker compose exec -T redis redis-cli -n 1 flushdb

# ---- quality gates ----------------------------------------------------------

lint: packages ## Lint everything (ruff, eslint) and check formatting
	cd apps/api && uv run ruff check . && uv run ruff format --check .
	$(PNPM) -r run lint

format: ## Auto-format Python code
	cd apps/api && uv run ruff check --fix . && uv run ruff format .

typecheck: packages ## Type-check everything (mypy, tsc)
	cd apps/api && uv run mypy .
	$(PNPM) -r run typecheck

test-api: infra-up ## Run API tests (needs Postgres)
	cd apps/api && uv run pytest

test-packages: ## Run the shared-package tests (schema contract)
	cd packages/editor-schema && $(PNPM) run test

test-sync: infra-up packages ## Run sync-service tests (needs Postgres)
	cd apps/sync && $(PNPM) run test

test-web: packages ## Run web tests
	cd apps/web && $(PNPM) run test

test-scripts: ## Run the tests for scripts/ (stdlib only)
	python3 -m unittest discover -s scripts

test: test-packages test-api test-sync test-web test-scripts ## Run every test suite

check: lint typecheck test ## Everything CI runs: lint + typecheck + tests

clean: ## Remove build artifacts and caches (keeps dependencies and .env)
	rm -rf apps/sync/dist apps/web/dist packages/*/dist apps/api/staticfiles apps/api/.pytest_cache \
	       apps/api/.mypy_cache apps/api/.ruff_cache
