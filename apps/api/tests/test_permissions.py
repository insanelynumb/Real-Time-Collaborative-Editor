import pytest
from django.contrib.auth.models import AnonymousUser

from documents.models import Document, LinkAccess, Membership, MembershipRole
from documents.permissions import Role, can_manage, can_rename, can_write_content, effective_role

from .helpers import make_user

pytestmark = pytest.mark.django_db


@pytest.fixture
def owner():
    return make_user("owner@example.com", "Owner")


@pytest.fixture
def other():
    return make_user("other@example.com", "Other")


@pytest.fixture
def document(owner):
    return Document.objects.create(owner=owner, title="Plan")


def role_of(user, document):
    return effective_role(user, document)


def test_owner_is_owner(document, owner):
    assert role_of(owner, document) is Role.OWNER


def test_a_stranger_has_no_role_by_default(document, other):
    assert role_of(other, document) is None
    assert role_of(AnonymousUser(), document) is None


@pytest.mark.parametrize(
    ("member_role", "expected"),
    [
        (MembershipRole.VIEWER, Role.VIEWER),
        (MembershipRole.COMMENTER, Role.COMMENTER),
        (MembershipRole.EDITOR, Role.EDITOR),
    ],
)
def test_membership_grants_its_role(document, other, member_role, expected):
    Membership.objects.create(document=document, user=other, role=member_role)
    assert role_of(other, document) is expected


def test_link_access_applies_to_anonymous_visitors(document):
    document.link_access = LinkAccess.VIEW
    assert role_of(AnonymousUser(), document) is Role.VIEWER
    document.link_access = LinkAccess.EDIT
    assert role_of(AnonymousUser(), document) is Role.EDITOR


def test_link_access_applies_to_signed_in_strangers(document, other):
    document.link_access = LinkAccess.EDIT
    assert role_of(other, document) is Role.EDITOR


def test_the_most_permissive_source_wins(document, other):
    """A viewer on a link-editable document can edit: the link grants it to everyone."""
    Membership.objects.create(document=document, user=other, role=MembershipRole.VIEWER)
    document.link_access = LinkAccess.EDIT
    assert role_of(other, document) is Role.EDITOR


def test_link_access_never_lowers_an_explicit_role(document, other):
    Membership.objects.create(document=document, user=other, role=MembershipRole.EDITOR)
    document.link_access = LinkAccess.VIEW
    assert role_of(other, document) is Role.EDITOR


def test_owner_stays_owner_whatever_the_link_says(document, owner):
    document.link_access = LinkAccess.VIEW
    assert role_of(owner, document) is Role.OWNER


def test_a_deleted_document_has_no_role_for_anyone(document, owner, other):
    from django.utils import timezone

    Membership.objects.create(document=document, user=other, role=MembershipRole.EDITOR)
    document.link_access = LinkAccess.EDIT
    document.deleted_at = timezone.now()
    assert role_of(owner, document) is None
    assert role_of(other, document) is None
    assert role_of(AnonymousUser(), document) is None


def test_capabilities_by_role():
    assert [can_write_content(r) for r in Role] == [False, False, True, True]  # viewer..owner
    assert [can_rename(r) for r in Role] == [False, False, True, True]
    assert [can_manage(r) for r in Role] == [False, False, False, True]
