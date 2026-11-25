"""Create `.env` from `.env.example` with a freshly generated Django secret key.

Safe to run repeatedly: an existing `.env` is never overwritten.
"""

import secrets
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXAMPLE = ROOT / ".env.example"
TARGET = ROOT / ".env"
PLACEHOLDER = "DJANGO_SECRET_KEY=change-me"


def main() -> int:
    if TARGET.exists():
        print(".env already exists; leaving it untouched.")
        return 0

    # token_urlsafe only emits [A-Za-z0-9_-], so the value is safe in .env files
    # and cannot be mangled by Docker Compose's `$` interpolation.
    secret = secrets.token_urlsafe(64)
    TARGET.write_text(EXAMPLE.read_text().replace(PLACEHOLDER, f"DJANGO_SECRET_KEY={secret}"))
    TARGET.chmod(0o600)
    print("Created .env with a new DJANGO_SECRET_KEY (file mode 600).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
