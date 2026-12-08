"""
Django settings for the collab-editor API.

Every environment-specific value comes from environment variables (12-factor).
In local development they are read from the repository's `.env` file; real
environment variables always win over the file. Nothing secret lives in this file.

Reference: https://docs.djangoproject.com/en/5.2/ref/settings/
"""

import warnings
from pathlib import Path

import environ

BASE_DIR = Path(__file__).resolve().parent.parent  # apps/api
REPO_ROOT = BASE_DIR.parent.parent

env = environ.Env()
_env_file = REPO_ROOT / ".env"
if _env_file.is_file():
    environ.Env.read_env(_env_file)  # does not override variables already in the environment

# --- Core -------------------------------------------------------------------

# Required: no default, so the app refuses to start without a real secret.
SECRET_KEY: str = env("DJANGO_SECRET_KEY")

DEBUG: bool = env.bool("DJANGO_DEBUG", default=False)

ALLOWED_HOSTS: list[str] = env.list("DJANGO_ALLOWED_HOSTS", default=[])
CSRF_TRUSTED_ORIGINS: list[str] = env.list("DJANGO_CSRF_TRUSTED_ORIGINS", default=[])

INSTALLED_APPS = [
    "django.contrib.admin",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "accounts",
    "documents",
    "comments",
]

MIDDLEWARE = [
    "django.middleware.security.SecurityMiddleware",
    "whitenoise.middleware.WhiteNoiseMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
    "core.middleware.NoStoreApiMiddleware",
]

ROOT_URLCONF = "config.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.debug",
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
            ],
        },
    },
]

WSGI_APPLICATION = "config.wsgi.application"

# --- Database ---------------------------------------------------------------
# PostgreSQL only (dev, CI and prod all use it, so behaviour matches everywhere).

DATABASES = {"default": env.db("DATABASE_URL")}
DATABASES["default"].setdefault("OPTIONS", {})["connect_timeout"] = 5
# Reuse connections for up to a minute instead of opening one per request, and check a reused
# connection is still alive before handing it to a request. (Not possible under ASGI, which the
# retired WebSocket code needed; gunicorn's WSGI workers are fine.)
DATABASES["default"]["CONN_MAX_AGE"] = env.int("DJANGO_DB_CONN_MAX_AGE", default=60)
DATABASES["default"]["CONN_HEALTH_CHECKS"] = True

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

# --- Redis: cache (rate limits) and permission events -------------------------

# Base URL without a database suffix, e.g. redis://localhost:6379
REDIS_URL: str = env("REDIS_URL")

CACHES = {
    "default": {
        "BACKEND": "django.core.cache.backends.redis.RedisCache",
        "LOCATION": f"{REDIS_URL}/1",
    }
}

# Django -> sync service: "someone's access to a document changed". Must match the sync
# service's SYNC_PERMISSION_CHANNEL.
PERMISSION_EVENTS_CHANNEL: str = env.str("PERMISSION_EVENTS_CHANNEL", default="collab:perm-changed")

# Django -> sync service: "the comments on a document changed" (no content, only the document id).
# Must match the sync service's SYNC_COMMENT_CHANNEL.
COMMENT_EVENTS_CHANNEL: str = env.str("COMMENT_EVENTS_CHANNEL", default="collab:comments-changed")

# --- Accounts and sessions ----------------------------------------------------

AUTH_USER_MODEL = "accounts.User"

# Argon2id first: memory-hard, so stolen hashes are expensive to crack on GPUs. PBKDF2 stays
# listed only so any hash made by an older configuration still verifies (and is upgraded on login).
PASSWORD_HASHERS = [
    "django.contrib.auth.hashers.Argon2PasswordHasher",
    "django.contrib.auth.hashers.PBKDF2PasswordHasher",
]

AUTH_PASSWORD_VALIDATORS = [
    {"NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator"},
    {
        "NAME": "django.contrib.auth.password_validation.MinimumLengthValidator",
        "OPTIONS": {"min_length": 10},
    },
    {"NAME": "django.contrib.auth.password_validation.CommonPasswordValidator"},
    {"NAME": "django.contrib.auth.password_validation.NumericPasswordValidator"},
]

# The browser talks to /api through the web app's own origin (a reverse proxy), so these are
# first-party cookies: SameSite=Lax is enough and no cross-origin (CORS) access is configured.
SESSION_COOKIE_HTTPONLY = True  # JavaScript can never read the session
SESSION_COOKIE_SAMESITE = "Lax"
SESSION_COOKIE_AGE = env.int("DJANGO_SESSION_COOKIE_AGE", default=14 * 24 * 3600)
# The CSRF cookie must be readable by our own JavaScript (it echoes it in a header).
CSRF_COOKIE_HTTPONLY = False
CSRF_COOKIE_SAMESITE = "Lax"

REGISTRATION_OPEN: bool = env.bool("REGISTRATION_OPEN", default=True)

# How many reverse proxies sit in front of Django and append to X-Forwarded-For. 0 means
# clients connect directly. Getting this wrong lets clients forge their IP for rate limiting.
TRUSTED_PROXY_COUNT: int = env.int("DJANGO_TRUSTED_PROXY_COUNT", default=0)

# --- WebSocket tickets --------------------------------------------------------

# Required: 32 random bytes, base64url without padding. Signs tickets (Ed25519). Only Django has
# it; the sync service only ever sees the public key (via /.well-known/jwks.json).
TICKET_SIGNING_SEED: str = env("TICKET_SIGNING_SEED")
# Public keys (base64url `x`) of previous signing keys, kept published during a rotation.
TICKET_RETIRED_PUBLIC_KEYS: list[str] = env.list("TICKET_RETIRED_PUBLIC_KEYS", default=[])
TICKET_ISSUER: str = env.str("TICKET_ISSUER", default="collab-api")
TICKET_AUDIENCE: str = env.str("TICKET_AUDIENCE", default="collab-sync")
TICKET_TTL_SECONDS: int = env.int("TICKET_TTL_SECONDS", default=60)

# --- Internationalisation ---------------------------------------------------

LANGUAGE_CODE = "en-us"
TIME_ZONE = "UTC"
USE_I18N = True
USE_TZ = True

# --- Static files (served by WhiteNoise) ------------------------------------

STATIC_URL = "/static/"
STATIC_ROOT = BASE_DIR / "staticfiles"
# In dev, serve straight from each app's static/ folder (no collectstatic step needed).
WHITENOISE_USE_FINDERS = DEBUG
WHITENOISE_AUTOREFRESH = DEBUG
if DEBUG:
    # STATIC_ROOT legitimately doesn't exist in dev. In production a missing one is a deploy bug.
    warnings.filterwarnings("ignore", message=r"No directory at: .*staticfiles")
STORAGES = {
    "default": {"BACKEND": "django.core.files.storage.FileSystemStorage"},
    "staticfiles": {
        "BACKEND": (
            "django.contrib.staticfiles.storage.StaticFilesStorage"
            if DEBUG
            else "whitenoise.storage.CompressedManifestStaticFilesStorage"
        )
    },
}

# --- HTTPS & cookie hardening (production only) ------------------------------

if not DEBUG:
    SECURE_SSL_REDIRECT = env.bool("DJANGO_SECURE_SSL_REDIRECT", default=True)
    # Orchestrator probes use plain HTTP inside the cluster.
    SECURE_REDIRECT_EXEMPT = [r"^healthz$", r"^readyz$"]
    SESSION_COOKIE_SECURE = True
    CSRF_COOKIE_SECURE = True
    # Start at one hour; raise to 31536000 (1 year) once HTTPS is confirmed everywhere.
    SECURE_HSTS_SECONDS = env.int("DJANGO_SECURE_HSTS_SECONDS", default=3600)
    SECURE_HSTS_INCLUDE_SUBDOMAINS = env.bool(
        "DJANGO_SECURE_HSTS_INCLUDE_SUBDOMAINS", default=False
    )
    # Preloading is effectively irreversible for a domain; opt in deliberately.
    SECURE_HSTS_PRELOAD = env.bool("DJANGO_SECURE_HSTS_PRELOAD", default=False)
    if env.bool("DJANGO_TRUST_X_FORWARDED_PROTO", default=False):
        # Only enable behind a proxy that strips/sets this header itself.
        SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")

# Docs and the OpenAPI schema list every endpoint; only expose them while developing.
API_DOCS_ENABLED = DEBUG

# --- Logging ----------------------------------------------------------------

LOGGING = {
    "version": 1,
    "disable_existing_loggers": False,
    "formatters": {
        "plain": {"format": "%(asctime)s %(levelname)s %(name)s %(message)s"},
    },
    "handlers": {
        "console": {"class": "logging.StreamHandler", "formatter": "plain"},
    },
    "root": {"handlers": ["console"], "level": env.str("LOG_LEVEL", default="INFO")},
}
