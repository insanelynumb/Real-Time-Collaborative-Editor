import uuid

from django.conf import settings
from django.db import models
from django.utils import timezone


class LinkAccess(models.TextChoices):
    """What a person who is NOT a member can do just by having the link."""

    NONE = "none", "Only people added to the document"
    VIEW = "view", "Anyone with the link can view"
    EDIT = "edit", "Anyone with the link can edit"


class MembershipRole(models.TextChoices):
    """Roles that can be granted to a specific person. `owner` is not here: see Document.owner."""

    VIEWER = "viewer", "Viewer"
    COMMENTER = "commenter", "Commenter"
    EDITOR = "editor", "Editor"


class Document(models.Model):
    """Everything ABOUT a document except its content.

    The content (the Yjs state) lives in the sync service's own table, keyed by this same id.
    Django never reads or writes it (architecture invariant 1).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    title = models.CharField(max_length=200, default="Untitled document")
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="owned_documents"
    )
    link_access = models.CharField(
        max_length=8, choices=LinkAccess.choices, default=LinkAccess.NONE
    )
    created_at = models.DateTimeField(default=timezone.now)
    updated_at = models.DateTimeField(auto_now=True)
    # Soft delete: the row (and the sync service's state) stays recoverable. A deleted
    # document is invisible to everyone, including its owner.
    deleted_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        indexes = [models.Index(fields=["owner", "-updated_at"], name="doc_owner_updated_idx")]

    def __str__(self) -> str:
        return f"{self.title} ({self.id})"


class Membership(models.Model):
    """A specific person's role on a document (the owner is NOT stored here)."""

    document = models.ForeignKey(Document, on_delete=models.CASCADE, related_name="memberships")
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="memberships"
    )
    role = models.CharField(max_length=10, choices=MembershipRole.choices)
    created_at = models.DateTimeField(default=timezone.now)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["document", "user"], name="one_membership_per_user"),
        ]
        indexes = [models.Index(fields=["user"], name="membership_user_idx")]

    def __str__(self) -> str:
        return f"{self.user_id} is {self.role} on {self.document_id}"
