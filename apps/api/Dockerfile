# syntax=docker/dockerfile:1

# ---- base: Python + uv ------------------------------------------------------
FROM python:3.13-slim AS base
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never
COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /usr/local/bin/uv
WORKDIR /app

# ---- deps: install locked runtime dependencies only --------------------------
FROM base AS deps
COPY pyproject.toml uv.lock .python-version ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-install-project

# ---- runtime ---------------------------------------------------------------
FROM base AS runtime
RUN groupadd --system app && useradd --system --gid app --no-create-home app
COPY --from=deps /app/.venv /app/.venv
COPY . .
ENV PATH="/app/.venv/bin:$PATH"

# Collect static files at build time. The placeholder values only satisfy settings
# validation; nothing is connected to during collectstatic, and the (all-zero) signing seed is never
# used to sign anything and never ends up in the image's environment.
RUN DJANGO_SECRET_KEY=build-only \
    DATABASE_URL=postgres://build:build@localhost/build \
    REDIS_URL=redis://localhost:6379 \
    TICKET_SIGNING_SEED=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA \
    python manage.py collectstatic --noinput

USER app
EXPOSE 8000
# Plain WSGI under gunicorn: the real-time traffic is served by the Node sync service, not Django.
# WEB_CONCURRENCY (read by gunicorn itself) sets the number of worker processes.
ENV WEB_CONCURRENCY=2
CMD ["gunicorn", "config.wsgi:application", "--bind", "0.0.0.0:8000", "--access-logfile", "-", "--worker-tmp-dir", "/dev/shm"]
