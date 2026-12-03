"""Telling the sync service that someone's access to a document changed.

When an owner removes a person, changes a role, changes link access or deletes a document, the
people who currently have it open must lose (or change) their access NOW, not at the next
reconnect. Django publishes a small message on Redis; every sync node subscribes and drops the
affected connections. The clients reconnect, fetch a fresh ticket and get the new answer.

Publishing is best-effort: if Redis is down the request still succeeds, and the sync service's
maximum connection age is the backstop that bounds how stale a permission can be.
"""

import json
import logging
import uuid
from functools import lru_cache

import redis
from django.conf import settings
from django.db import transaction

logger = logging.getLogger(__name__)


@lru_cache(maxsize=1)
def _client() -> redis.Redis:
    return redis.Redis.from_url(
        settings.REDIS_URL,
        decode_responses=True,
        socket_connect_timeout=1,
        socket_timeout=1,
    )


def _publish(message: str) -> None:
    try:
        _client().publish(settings.PERMISSION_EVENTS_CHANNEL, message)
    except redis.RedisError:
        logger.warning(
            "could not publish a permission change; open connections keep their old access "
            "until the sync service's maximum connection age expires",
            exc_info=True,
        )


def publish_permission_changed(document_id: uuid.UUID, user_id: uuid.UUID | None = None) -> None:
    """`user_id=None` means "everyone on this document" (link access changed, document deleted)."""
    message = json.dumps(
        {
            "documentId": str(document_id),
            "userId": str(user_id) if user_id is not None else None,
        }
    )
    # Only announce a change once it is really committed; otherwise a rolled-back request
    # would kick people off for nothing.
    transaction.on_commit(lambda: _publish(message))
