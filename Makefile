.DEFAULT_GOAL := help

# Load .env so ports and settings are shared by every target (no-op if the file is absent).
ifneq (,$(wildcard .env))
include .env
export
endif

API_PORT ?= 8010
PNPM := corepack pnpm

.PHONY: help env install infra-up infra-down up down logs migrate api sync web \
        lint format typecheck test test-api test-sync test-web check clean

help: ## Show this help
	@grep -hE '^[a-zA-Z_-]+:.*## ' $(firstword $(MAKEFILE_LIST)) | awk 'BEGIN {FS = ":.*## "} {printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2}'

# ---- setup ------------------------------------------------------------------

env: ## Create .env (with a fresh DJANGO_SECRET_KEY) if it does not exist
	python3 scripts/init_env.py

install: env ## Install all dependencies (Python via uv, Node via pnpm)
	cd apps/api && uv sync
	$(PNPM) install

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

migrate: infra-up ## Apply database migrations
	cd apps/api && uv run python manage.py migrate

api: migrate ## Run the Django API with auto-reload
	cd apps/api && uv run uvicorn config.asgi:application --reload --host 127.0.0.1 --port $(API_PORT)

sync: ## Run the sync service with auto-reload
	cd apps/sync && $(PNPM) run dev

web: ## Run the Vite dev server
	cd apps/web && $(PNPM) run dev

# ---- quality gates ----------------------------------------------------------

lint: ## Lint everything (ruff, eslint) and check formatting
	cd apps/api && uv run ruff check . && uv run ruff format --check .
	$(PNPM) -r run lint

format: ## Auto-format Python code
	cd apps/api && uv run ruff check --fix . && uv run ruff format .

typecheck: ## Type-check everything (mypy, tsc)
	cd apps/api && uv run mypy .
	$(PNPM) -r run typecheck

test-api: infra-up ## Run API tests (needs Postgres)
	cd apps/api && uv run pytest

test-sync: ## Run sync-service tests
	cd apps/sync && $(PNPM) run test

test-web: ## Run web tests
	cd apps/web && $(PNPM) run test

test: test-api test-sync test-web ## Run every test suite

check: lint typecheck test ## Everything CI runs: lint + typecheck + tests

clean: ## Remove build artifacts and caches (keeps dependencies and .env)
	rm -rf apps/sync/dist apps/web/dist apps/api/staticfiles apps/api/.pytest_cache \
	       apps/api/.mypy_cache apps/api/.ruff_cache
