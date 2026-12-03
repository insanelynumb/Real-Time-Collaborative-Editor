import uuid
from datetime import datetime

from ninja import Field, Schema

from .models import LinkAccess, MembershipRole
from .permissions import Role


class DocumentOut(Schema):
    id: uuid.UUID
    title: str
    role: Role
    link_access: LinkAccess
    owner_name: str
    created_at: datetime
    updated_at: datetime


class CreateDocumentIn(Schema):
    title: str = Field("Untitled document", max_length=200)


class UpdateDocumentIn(Schema):
    title: str | None = Field(None, min_length=1, max_length=200)
    link_access: LinkAccess | None = None


class MemberOut(Schema):
    user_id: uuid.UUID
    email: str
    display_name: str
    role: MembershipRole


class AddMemberIn(Schema):
    email: str = Field(max_length=254)
    role: MembershipRole


class ChangeMemberIn(Schema):
    role: MembershipRole


class TicketOut(Schema):
    ticket: str
    expires_at: datetime
    role: Role
