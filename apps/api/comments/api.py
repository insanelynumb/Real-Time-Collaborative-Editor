import uuid

from django.db import transaction
from django.db.models import Prefetch
from django.http import HttpRequest
from django.utils import timezone
from ninja import Router, Status

from accounts.models import User
from core.auth import require_user
from core.errors import ApiError
from core.ratelimit import RateLimit
from documents.events import publish_comments_changed
from documents.models import Document
from documents.permissions import Role, can_comment, can_manage, effective_role

from .models import (
    MAX_COMMENTS_PER_DOCUMENT,
    MAX_COMMENTS_PER_THREAD,
    MAX_THREADS_PER_DOCUMENT,
    Comment,
    CommentThread,
)
from .schemas import (
    CommentOut,
    CreateThreadIn,
    EditCommentIn,
    ReplyIn,
    ResolveIn,
    ThreadOut,
)
from .validation import clean_body, clean_quote

router = Router(tags=["comments"])

# Every write counts, whatever it is. Generous for a person, small for a script.
COMMENT_WRITES_PER_USER = RateLimit("comment-write", limit=240, window_seconds=3600)


def _open(
    request: HttpRequest, document_id: uuid.UUID, *, lock: bool = False
) -> tuple[User, Document, Role]:
    """The caller, the document and the caller's role, or the right refusal.

    Comments are for people with an account who may comment: 401 when not signed in, 404 for a
    document that does not exist (or was deleted), 403 when the caller has no access at all, and 403
    again, with its own code, for a viewer (who may read the document but not its discussion).

    `lock=True` takes a row lock on the document, so two writes to one document run one after the
    other. That is what makes the size limits real: without it, ten requests arriving together would
    each see "199 threads" and all be let in. It must be called inside `transaction.atomic()`.
    """
    user = require_user(request)
    query = Document.objects.select_related("owner").filter(pk=document_id, deleted_at__isnull=True)
    if lock:
        query = query.select_for_update(of=("self",))
    document = query.first()
    if document is None:
        raise ApiError(404, "not_found", "That document does not exist.")
    role = effective_role(user, document)
    if role is None:
        raise ApiError(403, "no_access", "You do not have access to this document.")
    if not can_comment(role):
        raise ApiError(
            403, "comments_forbidden", "You do not have access to this document's comments."
        )
    return user, document, role


def _threads(document: Document) -> "list[CommentThread]":
    return list(
        CommentThread.objects.filter(document=document)
        .select_related("created_by", "resolved_by")
        .prefetch_related(
            Prefetch(
                "comments",
                queryset=Comment.objects.select_related("author").order_by("created_at", "id"),
            )
        )
        .order_by("created_at", "id")
    )


def _thread_or_404(document: Document, thread_id: uuid.UUID) -> CommentThread:
    """Looked up WITHIN this document: a thread id from another document finds nothing."""
    thread = (
        CommentThread.objects.filter(pk=thread_id, document=document)
        .select_related("created_by", "resolved_by")
        .prefetch_related(
            Prefetch(
                "comments",
                queryset=Comment.objects.select_related("author").order_by("created_at", "id"),
            )
        )
        .first()
    )
    if thread is None:
        raise ApiError(404, "not_found", "That comment thread no longer exists.")
    return thread


def _comment_out(comment: Comment, user: User) -> CommentOut:
    return CommentOut(
        id=comment.id,
        author_name=comment.author.display_name if comment.author is not None else None,
        mine=comment.author_id == user.id,
        body=comment.body,
        created_at=comment.created_at,
        edited_at=comment.edited_at,
    )


def _thread_out(thread: CommentThread, user: User) -> ThreadOut:
    return ThreadOut.model_validate(
        {
            "id": thread.id,
            "anchor": thread.anchor,
            "quote": thread.quote,
            "mine": thread.created_by_id == user.id,
            "created_at": thread.created_at,
            "resolved": thread.resolved_at is not None,
            "resolved_at": thread.resolved_at,
            "resolved_by_name": thread.resolved_by.display_name if thread.resolved_by else None,
            "comments": [_comment_out(comment, user) for comment in thread.comments.all()],
        }
    )


def _count_room(
    document: Document, *, new_thread: bool, thread: CommentThread | None = None
) -> None:
    """Refuse a write that would take the document past its limits (see models.py)."""
    if (
        new_thread
        and CommentThread.objects.filter(document=document).count() >= MAX_THREADS_PER_DOCUMENT
    ):
        raise ApiError(
            409,
            "thread_limit",
            f"This document has reached its limit of {MAX_THREADS_PER_DOCUMENT} comment threads. "
            "Delete some to make room (resolved threads count too).",
        )
    if thread is not None and thread.comments.count() >= MAX_COMMENTS_PER_THREAD:
        raise ApiError(
            409,
            "comment_limit",
            f"This thread has reached its limit of {MAX_COMMENTS_PER_THREAD} comments.",
        )
    if Comment.objects.filter(thread__document=document).count() >= MAX_COMMENTS_PER_DOCUMENT:
        raise ApiError(
            409,
            "comment_limit",
            f"This document has reached its limit of {MAX_COMMENTS_PER_DOCUMENT} comments.",
        )


# --- Reading -------------------------------------------------------------------------------------


@router.get("/{document_id}/threads", response=list[ThreadOut])
def list_threads(request: HttpRequest, document_id: uuid.UUID) -> list[ThreadOut]:
    """Every thread on the document, oldest first, each with its comments. Open and resolved alike:
    the browser decides what to show. Bounded by the limits in models.py."""
    user, document, _ = _open(request, document_id)
    return [_thread_out(thread, user) for thread in _threads(document)]


# --- Writing -------------------------------------------------------------------------------------


@router.post("/{document_id}/threads", response={201: ThreadOut})
def create_thread(
    request: HttpRequest, document_id: uuid.UUID, payload: CreateThreadIn
) -> Status[ThreadOut]:
    COMMENT_WRITES_PER_USER.consume(str(require_user(request).id))
    body = clean_body(payload.body)
    quote = clean_quote(payload.quote)

    with transaction.atomic():
        user, document, _ = _open(request, document_id, lock=True)
        _count_room(document, new_thread=True)
        thread = CommentThread.objects.create(
            document=document,
            anchor=payload.anchor.model_dump(exclude_none=True),
            quote=quote,
            created_by=user,
        )
        Comment.objects.create(thread=thread, author=user, body=body)
        publish_comments_changed(document.id)
    return Status(201, _thread_out(_thread_or_404(document, thread.id), user))


@router.post("/{document_id}/threads/{thread_id}/comments", response={201: ThreadOut})
def reply(
    request: HttpRequest, document_id: uuid.UUID, thread_id: uuid.UUID, payload: ReplyIn
) -> Status[ThreadOut]:
    COMMENT_WRITES_PER_USER.consume(str(require_user(request).id))
    body = clean_body(payload.body)

    with transaction.atomic():
        user, document, _ = _open(request, document_id, lock=True)
        thread = _thread_or_404(document, thread_id)
        _count_room(document, new_thread=False, thread=thread)
        Comment.objects.create(thread=thread, author=user, body=body)
        publish_comments_changed(document.id)
    return Status(201, _thread_out(_thread_or_404(document, thread_id), user))


@router.patch("/{document_id}/threads/{thread_id}", response=ThreadOut)
def resolve_thread(
    request: HttpRequest, document_id: uuid.UUID, thread_id: uuid.UUID, payload: ResolveIn
) -> ThreadOut:
    """Mark a thread resolved, or open it again. Anyone who may comment may do either."""
    COMMENT_WRITES_PER_USER.consume(str(require_user(request).id))
    with transaction.atomic():
        user, document, _ = _open(request, document_id, lock=True)
        thread = _thread_or_404(document, thread_id)
        if payload.resolved != (thread.resolved_at is not None):
            thread.resolved_at = timezone.now() if payload.resolved else None
            thread.resolved_by = user if payload.resolved else None
            thread.save(update_fields=["resolved_at", "resolved_by"])
            publish_comments_changed(document.id)
    return _thread_out(_thread_or_404(document, thread_id), user)


@router.patch("/{document_id}/threads/{thread_id}/comments/{comment_id}", response=ThreadOut)
def edit_comment(
    request: HttpRequest,
    document_id: uuid.UUID,
    thread_id: uuid.UUID,
    comment_id: uuid.UUID,
    payload: EditCommentIn,
) -> ThreadOut:
    """Only the author can change what a comment says (the owner's tool is deleting)."""
    COMMENT_WRITES_PER_USER.consume(str(require_user(request).id))
    body = clean_body(payload.body)
    with transaction.atomic():
        user, document, _ = _open(request, document_id, lock=True)
        thread = _thread_or_404(document, thread_id)
        comment = next((c for c in thread.comments.all() if c.id == comment_id), None)
        if comment is None:
            raise ApiError(404, "not_found", "That comment no longer exists.")
        if comment.author_id != user.id:
            raise ApiError(403, "not_author", "You can only edit your own comments.")
        if body != comment.body:
            comment.body = body
            comment.edited_at = timezone.now()
            comment.save(update_fields=["body", "edited_at"])
            publish_comments_changed(document.id)
    return _thread_out(_thread_or_404(document, thread_id), user)


@router.delete("/{document_id}/threads/{thread_id}/comments/{comment_id}", response={204: None})
def delete_comment(
    request: HttpRequest, document_id: uuid.UUID, thread_id: uuid.UUID, comment_id: uuid.UUID
) -> Status[None]:
    """The author, or the document's owner, can delete a comment. Deleting the last comment of a
    thread deletes the thread, since a thread with nothing in it has nothing to show."""
    COMMENT_WRITES_PER_USER.consume(str(require_user(request).id))
    with transaction.atomic():
        user, document, role = _open(request, document_id, lock=True)
        thread = _thread_or_404(document, thread_id)
        comments = list(thread.comments.all())
        comment = next((c for c in comments if c.id == comment_id), None)
        if comment is None:
            raise ApiError(404, "not_found", "That comment no longer exists.")
        if comment.author_id != user.id and not can_manage(role):
            raise ApiError(403, "not_allowed", "You can only delete your own comments.")
        if len(comments) == 1:
            thread.delete()
        else:
            comment.delete()
        publish_comments_changed(document.id)
    return Status(204, None)


@router.delete("/{document_id}/threads/{thread_id}", response={204: None})
def delete_thread(
    request: HttpRequest, document_id: uuid.UUID, thread_id: uuid.UUID
) -> Status[None]:
    """The person who started a thread, or the document's owner, can delete the whole thread."""
    COMMENT_WRITES_PER_USER.consume(str(require_user(request).id))
    with transaction.atomic():
        user, document, role = _open(request, document_id, lock=True)
        thread = _thread_or_404(document, thread_id)
        if thread.created_by_id != user.id and not can_manage(role):
            raise ApiError(403, "not_allowed", "You can only delete threads you started.")
        thread.delete()
        publish_comments_changed(document.id)
    return Status(204, None)
