"""Fixed-window rate limiting on the Django cache (Redis in production).

Counters are atomic (`cache.incr`), shared by every gunicorn worker and container, and expire by
themselves. Keys are hashed so an email address never ends up in Redis in clear text.
"""

import hashlib
import time
from dataclasses import dataclass

from django.core.cache import cache

from .errors import ApiError


@dataclass(frozen=True)
class RateLimit:
    name: str
    limit: int
    window_seconds: int

    def _bucket(self, now: float) -> int:
        return int(now // self.window_seconds)

    def _key(self, subject: str, now: float) -> str:
        digest = hashlib.sha256(subject.encode()).hexdigest()[:32]
        return f"rl:{self.name}:{digest}:{self._bucket(now)}"

    def _retry_after(self, now: float) -> int:
        return max(1, int(self.window_seconds - (now % self.window_seconds)))

    def _count(self, subject: str, now: float) -> int:
        return int(cache.get(self._key(subject, now), 0))

    def check(self, subject: str) -> None:
        """Refuse if `subject` has already used up its allowance (does not count this call)."""
        now = time.time()
        if self._count(subject, now) >= self.limit:
            raise self._error(now)

    def record(self, subject: str) -> None:
        now = time.time()
        key = self._key(subject, now)
        cache.add(key, 0, timeout=self.window_seconds + 1)
        cache.incr(key)

    def reset(self, subject: str) -> None:
        cache.delete(self._key(subject, time.time()))

    def consume(self, subject: str) -> None:
        """Count this call, and refuse it if it is over the allowance."""
        now = time.time()
        key = self._key(subject, now)
        cache.add(key, 0, timeout=self.window_seconds + 1)
        if cache.incr(key) > self.limit:
            raise self._error(now)

    def _error(self, now: float) -> ApiError:
        retry_after = self._retry_after(now)
        return ApiError(
            429,
            "rate_limited",
            "Too many attempts. Please wait a little and try again.",
            headers={"Retry-After": str(retry_after)},
        )
