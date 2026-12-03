import uuid

from django.db import transaction
from django.db.models import Q
from django.http import HttpRequest
from django.utils import timezone
from ninja import Router, Status

from accounts.models import User, normalize_email
from core.auth import optional_user, require_user
from core.errors import ApiError
from core.network import client_ip
from core.ratelimit import RateLimit

from .events import publish_permission_changed
from .models import Document, LinkAccess, Membership
from .permissions import (
    Role,
    can_manage,
    can_rename,
    effective_role,
    resolve_role,
)
from .schemas import (
    AddMemberIn,
    ChangeMemberIn,
    CreateDocumentIn,
    DocumentOut,
    MemberOut,
    TicketOut,
    UpdateDocumentIn,
)
from .tickets import mint_ticket

router = Router(tags=["documents"])

CREATE_PER_USER = RateLimit("doc-create", limit=60, window_seconds=3600)
# Looking people up by email tells the owner whether an account exists, so it is metered.
MEMBER_CHANGES_PER_USER = RateLimit("doc-members", limit=60, window_seconds=3600)
TICKETS_PER_CALLER = RateLimit("ticket", limit=120, window_seconds=60)

DEFAULT_TITLE = "Untitled document"


def _document_or_404(document_id: uuid.UUID) -> Document:
    document = (
        Document.objects.select_related("owner")
        .filter(pk=document_id, deleted_at__isnull=True)
        .first()
    )
    if document is None:
        raise ApiError(404, "not_found", "That document does not exist.")
    return document


def _role_or_error(request: HttpRequest, document: Document) -> Role:
    """The caller's role, or the right refusal.

    Anonymous caller with no access: 401 (signing in might help). Signed-in caller with no access:
    403. The 404 for a document that does not exist is not an enumeration risk because ids are
    random UUIDs (122 bits): nobody can guess one to probe it.
    """
    role = effective_role(request.user, document)
    if role is not None:
        return role
    if optional_user(request) is None:
        raise ApiError(401, "login_required", "Sign in to open this document.")
    raise ApiError(403, "no_access", "You do not have access to this document.")


def _out(document: Document, role: Role) -> DocumentOut:
    return DocumentOut(
        id=document.id,
        title=document.title,
        role=role,
        link_access=LinkAccess(document.link_access),
        owner_name=document.owner.display_name,
        created_at=document.created_at,
        updated_at=document.updated_at,
    )


def _owner_only(request: HttpRequest, document: Document) -> User:
    role = _role_or_error(request, document)
    if not can_manage(role):
        raise ApiError(403, "owner_only", "Only the owner can do that.")
    return require_user(request)


@router.get("", response=list[DocumentOut])
def list_documents(request: HttpRequest) -> list[DocumentOut]:
    """Documents the caller owns or was added to, newest first."""
    user = require_user(request)
    documents = list(
        Document.objects.select_related("owner")
        .filter(Q(owner=user) | Q(memberships__user=user), deleted_at__isnull=True)
        .distinct()
        .order_by("-updated_at")
    )
    membership_roles = dict(
        Membership.objects.filter(user=user, document__in=documents).values_list(
            "document_id", "role"
        )
    )
    result: list[DocumentOut] = []
    for document in documents:
        role = resolve_role(document, user, membership_roles.get(document.id))
        if role is not None:
            result.append(_out(document, role))
    return result


@router.post("", response={201: DocumentOut})
def create_document(request: HttpRequest, payload: CreateDocumentIn) -> Status[DocumentOut]:
    user = require_user(request)
    CREATE_PER_USER.consume(str(user.id))
    document = Document.objects.create(owner=user, title=payload.title.strip() or DEFAULT_TITLE)
    return Status(201, _out(document, Role.OWNER))


@router.get("/{document_id}", response=DocumentOut)
def get_document(request: HttpRequest, document_id: uuid.UUID) -> DocumentOut:
    document = _document_or_404(document_id)
    return _out(document, _role_or_error(request, document))


@router.patch("/{document_id}", response=DocumentOut)
def update_document(
    request: HttpRequest, document_id: uuid.UUID, payload: UpdateDocumentIn
) -> DocumentOut:
    document = _document_or_404(document_id)
    role = _role_or_error(request, document)
    changes = payload.model_dump(exclude_unset=True)

    link_changed = False
    with transaction.atomic():
        if changes.get("title") is not None:
            if not can_rename(role):
                raise ApiError(403, "read_only", "You can only view this document.")
            document.title = changes["title"].strip() or DEFAULT_TITLE
        if changes.get("link_access") is not None:
            if not can_manage(role):
                raise ApiError(403, "owner_only", "Only the owner can change link access.")
            link_changed = changes["link_access"] != document.link_access
            document.link_access = changes["link_access"]
        document.save()
        if link_changed:
            publish_permission_changed(document.id)
    return _out(document, role)


@router.delete("/{document_id}", response={204: None})
def delete_document(request: HttpRequest, document_id: uuid.UUID) -> Status[None]:
    document = _document_or_404(document_id)
    _owner_only(request, document)
    with transaction.atomic():
        document.deleted_at = timezone.now()
        document.save()
        publish_permission_changed(document.id)
    return Status(204, None)


# --- Sharing -------------------------------------------------------------------


def _member_out(membership: Membership) -> MemberOut:
    return MemberOut(
        user_id=membership.user_id,
        email=membership.user.email,
        display_name=membership.user.display_name,
        role=membership.role,  # type: ignore[arg-type]
    )


@router.get("/{document_id}/members", response=list[MemberOut])
def list_members(request: HttpRequest, document_id: uuid.UUID) -> list[MemberOut]:
    document = _document_or_404(document_id)
    _owner_only(request, document)
    memberships = Membership.objects.select_related("user").filter(document=document)
    return [_member_out(m) for m in memberships.order_by("user__display_name")]


@router.post("/{document_id}/members", response=MemberOut)
def add_member(request: HttpRequest, document_id: uuid.UUID, payload: AddMemberIn) -> MemberOut:
    document = _document_or_404(document_id)
    owner = _owner_only(request, document)
    MEMBER_CHANGES_PER_USER.consume(str(owner.id))

    # People are added by email and must already have an account. (Inviting someone who has none
    # would need verified email; until that exists, an invite could be claimed by whoever
    # registers that address first.)
    person = User.objects.filter(email=normalize_email(payload.email), is_active=True).first()
    if person is None:
        raise ApiError(404, "user_not_found", "No account uses that email address yet.")
    if person.id == owner.id:
        raise ApiError(422, "owner_is_member", "The owner already has full access.")

    with transaction.atomic():
        membership, _ = Membership.objects.update_or_create(
            document=document, user=person, defaults={"role": payload.role}
        )
        publish_permission_changed(document.id, person.id)
    membership.user = person
    return _member_out(membership)


@router.patch("/{document_id}/members/{user_id}", response=MemberOut)
def change_member(
    request: HttpRequest, document_id: uuid.UUID, user_id: uuid.UUID, payload: ChangeMemberIn
) -> MemberOut:
    document = _document_or_404(document_id)
    _owner_only(request, document)
    membership = (
        Membership.objects.select_related("user").filter(document=document, user_id=user_id).first()
    )
    if membership is None:
        raise ApiError(404, "not_found", "That person is not on this document.")
    with transaction.atomic():
        membership.role = payload.role
        membership.save(update_fields=["role"])
        publish_permission_changed(document.id, user_id)
    return _member_out(membership)


@router.delete("/{document_id}/members/{user_id}", response={204: None})
def remove_member(request: HttpRequest, document_id: uuid.UUID, user_id: uuid.UUID) -> Status[None]:
    """The owner can remove anyone; anyone can remove themselves (leave the document)."""
    document = _document_or_404(document_id)
    caller = require_user(request)
    if caller.id != user_id:
        _owner_only(request, document)
    with transaction.atomic():
        removed, _ = Membership.objects.filter(document=document, user_id=user_id).delete()
        if removed:
            publish_permission_changed(document.id, user_id)
    if not removed:
        raise ApiError(404, "not_found", "That person is not on this document.")
    return Status(204, None)


# --- Tickets -------------------------------------------------------------------


@router.post("/{document_id}/ticket", response=TicketOut)
def issue_ticket(request: HttpRequest, document_id: uuid.UUID) -> TicketOut:
    """Exchange "who I am" (the session, or just the link) for a 60-second ticket to ONE document.

    The sync service trusts the ticket's signature and nothing else the client says, so this is
    where the role is decided. The browser calls this on every (re)connect.
    """
    user = optional_user(request)
    TICKETS_PER_CALLER.consume(str(user.id) if user else client_ip(request))

    document = _document_or_404(document_id)
    role = _role_or_error(request, document)

    if user is not None:
        subject, name = str(user.id), user.display_name
    else:
        subject, name = f"anon:{uuid.uuid4().hex}", "Anonymous"

    ticket = mint_ticket(subject=subject, name=name, document_id=document.id, role=role)
    return TicketOut(ticket=ticket.token, expires_at=ticket.expires_at, role=role)
