"""Who may do what to a document.

This module is the ONLY place that decides a person's effective role. Every endpoint, and the
ticket the sync service trusts, goes through `effective_role`. Keep it small and obvious.
"""

import enum

from django.contrib.auth.models import AbstractBaseUser, AnonymousUser

from accounts.models import User

from .models import Document, LinkAccess, Membership


class Role(enum.StrEnum):
    VIEWER = "viewer"
    COMMENTER = "commenter"
    EDITOR = "editor"
    OWNER = "owner"

    @property
    def rank(self) -> int:
        return _RANK[self]


_RANK = {Role.VIEWER: 0, Role.COMMENTER: 1, Role.EDITOR: 2, Role.OWNER: 3}

_LINK_ROLE = {LinkAccess.VIEW: Role.VIEWER, LinkAccess.EDIT: Role.EDITOR}


def resolve_role(document: Document, user: User | None, membership_role: str | None) -> Role | None:
    """Pure role arithmetic, no database access (the caller supplies the membership).

    The most permissive of three sources wins:
      1. ownership,
      2. an explicit membership,
      3. the document's link access (which applies to everyone, signed in or not).
    A deleted document has no role for anybody.
    """
    if document.deleted_at is not None:
        return None
    if user is not None and document.owner_id == user.id:
        return Role.OWNER

    roles: list[Role] = []
    link_role = _LINK_ROLE.get(LinkAccess(document.link_access))
    if link_role is not None:
        roles.append(link_role)
    if membership_role is not None:
        roles.append(Role(membership_role))
    return max(roles, key=lambda role: role.rank, default=None)


def effective_role(user: AbstractBaseUser | AnonymousUser, document: Document) -> Role | None:
    """The role `user` has on `document`, or None if they may not open it at all."""
    if not isinstance(user, User) or not user.is_authenticated:
        return resolve_role(document, None, None)
    membership_role = (
        Membership.objects.filter(document=document, user=user)
        .values_list("role", flat=True)
        .first()
    )
    return resolve_role(document, user, membership_role)


def can_write_content(role: Role) -> bool:
    """May change the text. Commenters and viewers are read-only on the body."""
    return role in (Role.EDITOR, Role.OWNER)


def can_rename(role: Role) -> bool:
    return role in (Role.EDITOR, Role.OWNER)


def can_manage(role: Role) -> bool:
    """Sharing, link access and deletion."""
    return role is Role.OWNER


def can_comment(role: Role) -> bool:
    """May read and write comments.

    Viewers never see comments (a product decision, ADR 0014): reading someone's discussion of a
    document is a privilege above merely reading the document. Commenters, editors and owners may.
    """
    return role.rank >= Role.COMMENTER.rank
