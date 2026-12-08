import uuid

from django.conf import settings
from django.db import models
from django.db.models.functions import Length
from django.utils import timezone

# Limits that keep one document's comments bounded. They are enforced in the API (under a lock on
# the document row, so concurrent requests cannot jump past them) and the text sizes again by the
# database.
MAX_BODY_CHARS = 2_000
MAX_QUOTE_CHARS = 300
MAX_THREADS_PER_DOCUMENT = 200
MAX_COMMENTS_PER_THREAD = 50
MAX_COMMENTS_PER_DOCUMENT = 1_000


class CommentThread(models.Model):
    """A conversation attached to a stretch of text in one document.

    The text is identified by `anchor`: two Yjs *relative positions* (a start and an end) that keep
    pointing at the same characters while other people type around them. Django never interprets
    them (architecture invariant 1: only the sync service understands document bytes); it stores a
    validated, bounded JSON shape and hands it back, and the browser turns it into a highlight.

    `quote` is the words that were selected, kept so the thread still makes sense after the text it
    was about has been rewritten or deleted.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    document = models.ForeignKey(
        "documents.Document", on_delete=models.CASCADE, related_name="comment_threads"
    )
    anchor = models.JSONField()
    quote = models.CharField(max_length=MAX_QUOTE_CHARS)
    # SET_NULL, not CASCADE: removing an account must not silently delete other people's threads.
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL, related_name="+"
    )
    created_at = models.DateTimeField(default=timezone.now)
    resolved_at = models.DateTimeField(null=True, blank=True)
    resolved_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )

    class Meta:
        indexes = [models.Index(fields=["document", "created_at"], name="thread_doc_created_idx")]
        constraints = [
            models.CheckConstraint(
                condition=models.Q(models.lookups.GreaterThanOrEqual(Length("quote"), 1)),
                name="thread_quote_not_empty",
            ),
        ]

    def __str__(self) -> str:
        return f"thread {self.id} on {self.document_id}"


class Comment(models.Model):
    """One message in a thread. Plain text only: it is shown as text, never as markup."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    thread = models.ForeignKey(CommentThread, on_delete=models.CASCADE, related_name="comments")
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL, related_name="+"
    )
    body = models.TextField()
    created_at = models.DateTimeField(default=timezone.now)
    edited_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        indexes = [models.Index(fields=["thread", "created_at"], name="comment_thread_created_idx")]
        constraints = [
            models.CheckConstraint(
                condition=models.Q(models.lookups.GreaterThanOrEqual(Length("body"), 1)),
                name="comment_body_not_empty",
            ),
            models.CheckConstraint(
                condition=models.Q(models.lookups.LessThanOrEqual(Length("body"), MAX_BODY_CHARS)),
                name="comment_body_max_length",
            ),
        ]

    def __str__(self) -> str:
        return f"comment {self.id} in {self.thread_id}"
