"""Create or update `.env` from `.env.example`.

  * No `.env` yet: copy `.env.example`, generating a fresh random DJANGO_SECRET_KEY.
  * `.env` exists: APPEND any variable that `.env.example` has but `.env` lacks, together with its
    explanatory comment. Existing values are NEVER changed or removed.

The second behaviour matters because every phase adds settings, and a developer's old `.env`
would otherwise silently fall behind (the services then run on safe-but-unhelpful defaults).

Safe to run repeatedly.
"""

import base64
import re
import secrets
from collections.abc import Callable
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXAMPLE = ROOT / ".env.example"
TARGET = ROOT / ".env"
PLACEHOLDER = "change-me"
ASSIGNMENT = re.compile(r"^([A-Z][A-Z0-9_]*)=")


def new_secret() -> str:
    # token_urlsafe only emits [A-Za-z0-9_-], so the value is safe in .env files and cannot be
    # mangled by Docker Compose's `$` interpolation.
    return secrets.token_urlsafe(64)


def new_signing_seed() -> str:
    """32 random bytes, base64url without padding: the seed of the Ed25519 ticket-signing key.

    Done by hand so this script keeps needing nothing but the standard library. Django derives
    the actual key pair from the seed.
    """
    return base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode("ascii")


# Variables whose `change-me` placeholder is replaced by a freshly generated value.
GENERATED: dict[str, Callable[[], str]] = {
    "DJANGO_SECRET_KEY": new_secret,
    "TICKET_SIGNING_SEED": new_signing_seed,
}


def parse_entries(text: str) -> list[tuple[str, list[str]]]:
    """Return (KEY, lines) per variable, where lines = the contiguous comment block directly above
    the assignment, then the assignment itself. A blank line ends a comment block."""
    entries: list[tuple[str, list[str]]] = []
    comments: list[str] = []
    for line in text.splitlines():
        match = ASSIGNMENT.match(line)
        if match:
            entries.append((match.group(1), [*comments, line]))
            comments = []
        elif line.startswith("#"):
            comments.append(line)
        else:
            comments = []
    return entries


def sync_env(example: Path = EXAMPLE, target: Path = TARGET) -> list[str]:
    """Create `target` or append what it lacks. Returns the names of the variables added."""
    example_text = example.read_text()

    if not target.exists():
        text = example_text
        for key, generate in GENERATED.items():
            text = text.replace(f"{key}={PLACEHOLDER}", f"{key}={generate()}")
        target.write_text(text)
        target.chmod(0o600)
        return [key for key, _ in parse_entries(example_text)]

    existing = target.read_text()
    present = {m.group(1) for line in existing.splitlines() if (m := ASSIGNMENT.match(line))}
    additions: list[str] = []
    added: list[str] = []
    for key, lines in parse_entries(example_text):
        if key in present:
            continue
        if key in GENERATED:
            value = GENERATED[key]()
            lines = [line.replace(f"{key}={PLACEHOLDER}", f"{key}={value}") for line in lines]
        additions.extend(["", *lines])
        added.append(key)

    if added:
        separator = "" if existing.endswith("\n") else "\n"
        target.write_text(f"{existing}{separator}\n# --- Added automatically from .env.example ---{chr(10).join(additions)}\n")
    return added


def main() -> int:
    existed = TARGET.exists()
    added = sync_env()
    if not existed:
        print("Created .env with a new DJANGO_SECRET_KEY and TICKET_SIGNING_SEED (file mode 600).")
    elif added:
        print(f".env already existed. Added {len(added)} missing variable(s): {', '.join(added)}")
        print("Existing values were not changed. Review the additions.")
    else:
        print(".env is up to date; nothing to add.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
