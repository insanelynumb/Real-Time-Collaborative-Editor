"""Tests for init_env.py. Standard library only: run with `python3 -m unittest discover -s scripts`."""

import base64
import stat
import tempfile
import unittest
from pathlib import Path

import init_env

EXAMPLE = """\
# --- Group ---
PORT=1234

# Explains the secret.
DJANGO_SECRET_KEY=change-me

# Signs tickets.
TICKET_SIGNING_SEED=change-me

# Explains the new mode.
# Second comment line.
NEW_SETTING=on
"""


def value_of(text: str, key: str) -> str:
    return next(line for line in text.splitlines() if line.startswith(f"{key}=")).split("=", 1)[1]


class SyncEnvTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.example = Path(self._tmp.name) / ".env.example"
        self.target = Path(self._tmp.name) / ".env"
        self.example.write_text(EXAMPLE)

    def test_creates_env_with_a_generated_secret_and_private_permissions(self) -> None:
        init_env.sync_env(self.example, self.target)

        text = self.target.read_text()
        self.assertNotIn("change-me", text)
        self.assertGreaterEqual(len(value_of(text, "DJANGO_SECRET_KEY")), 64)
        self.assertEqual(stat.S_IMODE(self.target.stat().st_mode), 0o600)

    def test_generates_a_32_byte_ticket_signing_seed(self) -> None:
        init_env.sync_env(self.example, self.target)

        seed = value_of(self.target.read_text(), "TICKET_SIGNING_SEED")
        self.assertEqual(len(base64.urlsafe_b64decode(seed + "=" * (-len(seed) % 4))), 32)
        self.assertNotIn("=", seed)  # unpadded, so it is safe in .env and Docker Compose

    def test_every_new_env_gets_a_different_secret(self) -> None:
        init_env.sync_env(self.example, self.target)
        first = self.target.read_text()
        self.target.unlink()
        init_env.sync_env(self.example, self.target)

        second = self.target.read_text()
        self.assertNotEqual(value_of(first, "DJANGO_SECRET_KEY"), value_of(second, "DJANGO_SECRET_KEY"))
        self.assertNotEqual(value_of(first, "TICKET_SIGNING_SEED"), value_of(second, "TICKET_SIGNING_SEED"))

    def test_appends_only_missing_variables_with_their_comments(self) -> None:
        self.target.write_text("PORT=9999\nDJANGO_SECRET_KEY=my-real-secret\nTICKET_SIGNING_SEED=mine\n")

        added = init_env.sync_env(self.example, self.target)

        self.assertEqual(added, ["NEW_SETTING"])
        text = self.target.read_text()
        self.assertIn("# Explains the new mode.\n# Second comment line.\nNEW_SETTING=on", text)

    def test_never_changes_existing_values(self) -> None:
        self.target.write_text("PORT=9999\nDJANGO_SECRET_KEY=my-real-secret\nTICKET_SIGNING_SEED=mine\n")

        init_env.sync_env(self.example, self.target)

        text = self.target.read_text()
        self.assertIn("PORT=9999", text)
        self.assertNotIn("PORT=1234", text)
        self.assertIn("DJANGO_SECRET_KEY=my-real-secret", text)
        self.assertIn("TICKET_SIGNING_SEED=mine", text)

    def test_is_idempotent(self) -> None:
        self.target.write_text("PORT=9999\n")
        init_env.sync_env(self.example, self.target)
        after_first = self.target.read_text()

        added = init_env.sync_env(self.example, self.target)

        self.assertEqual(added, [])
        self.assertEqual(self.target.read_text(), after_first)

    def test_generates_secrets_if_an_old_env_lacks_them(self) -> None:
        self.target.write_text("PORT=9999\nNEW_SETTING=off\n")

        init_env.sync_env(self.example, self.target)

        text = self.target.read_text()
        self.assertNotIn("change-me", text)
        self.assertGreaterEqual(len(value_of(text, "DJANGO_SECRET_KEY")), 64)
        self.assertEqual(len(base64.urlsafe_b64decode(value_of(text, "TICKET_SIGNING_SEED") + "=")), 32)

    def test_handles_a_file_without_a_trailing_newline(self) -> None:
        self.target.write_text("PORT=9999")  # no \n at the end

        init_env.sync_env(self.example, self.target)

        self.assertIn("PORT=9999\n", self.target.read_text())


if __name__ == "__main__":
    unittest.main()
