import uuid

import pytest

from documents.models import Document, LinkAccess, Membership, MembershipRole

from .helpers import ApiClient, make_user, signed_in

pytestmark = pytest.mark.django_db


@pytest.fixture
def events(monkeypatch):
    """Record the permission-change events the API publishes (instead of touching Redis)."""
    published: list[tuple[uuid.UUID, uuid.UUID | None]] = []
    monkeypatch.setattr(
        "documents.api.publish_permission_changed",
        lambda document_id, user_id=None: published.append((document_id, user_id)),
    )
    return published


@pytest.fixture
def owner():
    return make_user("owner@example.com", "Olive Owner")


@pytest.fixture
def friend():
    return make_user("friend@example.com", "Fran Friend")


@pytest.fixture
def owner_client(owner):
    return signed_in(owner)


@pytest.fixture
def document(owner):
    return Document.objects.create(owner=owner, title="Plan")


def url(document, suffix=""):
    return f"/api/documents/{document.id}{suffix}"


class TestCreateAndList:
    def test_creating_requires_an_account(self):
        response = ApiClient().post("/api/documents", {"title": "x"})
        assert response.status_code == 401

    def test_create_makes_the_caller_the_owner(self, owner, owner_client):
        response = owner_client.post("/api/documents", {"title": "  Roadmap  "})
        assert response.status_code == 201
        body = owner_client.json(response)
        assert body["title"] == "Roadmap"
        assert body["role"] == "owner"
        assert body["link_access"] == "none"  # private by default
        assert Document.objects.get(pk=body["id"]).owner == owner

    def test_blank_title_falls_back_to_the_default(self, owner_client):
        response = owner_client.post("/api/documents", {"title": "   "})
        assert owner_client.json(response)["title"] == "Untitled document"

    def test_list_shows_owned_and_shared_but_nothing_else(self, owner, friend, owner_client):
        mine = Document.objects.create(owner=owner, title="Mine")
        shared = Document.objects.create(owner=friend, title="Shared with me")
        Membership.objects.create(document=shared, user=owner, role=MembershipRole.COMMENTER)
        Document.objects.create(owner=friend, title="Not mine")
        gone = Document.objects.create(owner=owner, title="Deleted")
        gone.deleted_at = gone.created_at
        gone.save()
        # Link-shared documents are reachable by link but are not "in my list".
        Document.objects.create(owner=friend, title="Link only", link_access=LinkAccess.EDIT)

        body = owner_client.json(owner_client.get("/api/documents"))

        roles = {d["title"]: d["role"] for d in body}
        assert roles == {"Mine": "owner", "Shared with me": "commenter"}
        assert body[0]["id"] in {str(mine.id), str(shared.id)}

    def test_list_requires_an_account(self):
        assert ApiClient().get("/api/documents").status_code == 401


class TestReading:
    def test_owner_can_read(self, document, owner_client):
        body = owner_client.json(owner_client.get(url(document)))
        assert body["role"] == "owner"
        assert body["owner_name"] == "Olive Owner"

    def test_anonymous_gets_401_not_a_leak(self, document):
        response = ApiClient().get(url(document))
        assert response.status_code == 401

    def test_signed_in_stranger_gets_403(self, document, friend):
        assert signed_in(friend).get(url(document)).status_code == 403

    def test_unknown_document_is_404(self, owner_client):
        assert owner_client.get(f"/api/documents/{uuid.uuid4()}").status_code == 404

    def test_a_malformed_id_is_rejected_before_any_lookup(self, owner_client):
        assert owner_client.get("/api/documents/not-a-uuid").status_code == 422

    def test_link_access_lets_an_anonymous_visitor_read(self, document):
        document.link_access = LinkAccess.VIEW
        document.save()
        client = ApiClient()
        body = client.json(client.get(url(document)))
        assert body["role"] == "viewer"

    def test_deleted_documents_are_404_even_for_the_owner(self, document, owner_client):
        owner_client.delete(url(document))
        assert owner_client.get(url(document)).status_code == 404


class TestUpdating:
    def test_owner_can_rename_and_change_link_access(self, document, owner_client, events):
        response = owner_client.patch(url(document), {"title": "New", "link_access": "edit"})
        assert response.status_code == 200
        document.refresh_from_db()
        assert (document.title, document.link_access) == ("New", "edit")
        assert events == [(document.id, None)]  # everyone on the document is re-checked

    def test_renaming_alone_does_not_kick_anyone_out(self, document, owner_client, events):
        owner_client.patch(url(document), {"title": "Renamed"})
        assert events == []

    def test_setting_the_same_link_access_publishes_nothing(self, document, owner_client, events):
        owner_client.patch(url(document), {"link_access": "none"})
        assert events == []

    def test_editor_can_rename_but_not_change_sharing(self, document, friend, events):
        Membership.objects.create(document=document, user=friend, role=MembershipRole.EDITOR)
        client = signed_in(friend)
        assert client.patch(url(document), {"title": "By editor"}).status_code == 200
        assert client.patch(url(document), {"link_access": "edit"}).status_code == 403
        document.refresh_from_db()
        assert (document.title, document.link_access) == ("By editor", "none")

    @pytest.mark.parametrize("role", [MembershipRole.VIEWER, MembershipRole.COMMENTER])
    def test_viewers_and_commenters_cannot_change_anything(self, document, friend, role):
        Membership.objects.create(document=document, user=friend, role=role)
        response = signed_in(friend).patch(url(document), {"title": "Hacked"})
        assert response.status_code == 403
        document.refresh_from_db()
        assert document.title == "Plan"

    def test_invalid_link_access_is_rejected(self, document, owner_client):
        assert owner_client.patch(url(document), {"link_access": "everyone"}).status_code == 422

    def test_overlong_title_is_rejected(self, document, owner_client):
        assert owner_client.patch(url(document), {"title": "x" * 201}).status_code == 422


class TestDeleting:
    def test_owner_soft_deletes_and_everyone_is_disconnected(self, document, owner_client, events):
        assert owner_client.delete(url(document)).status_code == 204
        document.refresh_from_db()
        assert document.deleted_at is not None
        assert events == [(document.id, None)]

    def test_only_the_owner_can_delete(self, document, friend):
        Membership.objects.create(document=document, user=friend, role=MembershipRole.EDITOR)
        assert signed_in(friend).delete(url(document)).status_code == 403
        document.refresh_from_db()
        assert document.deleted_at is None


class TestMembers:
    def test_owner_adds_a_person_by_email(self, document, friend, owner_client, events):
        response = owner_client.post(
            url(document, "/members"), {"email": "FRIEND@example.com", "role": "editor"}
        )
        assert response.status_code == 200
        assert owner_client.json(response)["role"] == "editor"
        assert Membership.objects.get(document=document, user=friend).role == "editor"
        assert events == [(document.id, friend.id)]  # only that person is re-checked

    def test_adding_again_changes_the_role(self, document, friend, owner_client):
        owner_client.post(url(document, "/members"), {"email": friend.email, "role": "viewer"})
        owner_client.post(url(document, "/members"), {"email": friend.email, "role": "editor"})
        assert Membership.objects.filter(document=document, user=friend).count() == 1
        assert Membership.objects.get(document=document, user=friend).role == "editor"

    def test_unknown_email_is_404_and_creates_nothing(self, document, owner_client):
        response = owner_client.post(
            url(document, "/members"), {"email": "ghost@example.com", "role": "viewer"}
        )
        assert response.status_code == 404
        assert owner_client.json(response)["code"] == "user_not_found"

    def test_the_owner_cannot_be_added_as_a_member(self, document, owner, owner_client):
        response = owner_client.post(
            url(document, "/members"), {"email": owner.email, "role": "viewer"}
        )
        assert response.status_code == 422

    def test_owner_is_not_a_valid_member_role(self, document, friend, owner_client):
        response = owner_client.post(
            url(document, "/members"), {"email": friend.email, "role": "owner"}
        )
        assert response.status_code == 422

    def test_listing_members_is_owner_only(self, document, friend, owner_client):
        Membership.objects.create(document=document, user=friend, role=MembershipRole.VIEWER)
        listed = owner_client.json(owner_client.get(url(document, "/members")))
        assert [m["email"] for m in listed] == ["friend@example.com"]
        assert signed_in(friend).get(url(document, "/members")).status_code == 403

    def test_only_the_owner_can_add_people(self, document, friend):
        Membership.objects.create(document=document, user=friend, role=MembershipRole.EDITOR)
        response = signed_in(friend).post(
            url(document, "/members"), {"email": friend.email, "role": "editor"}
        )
        assert response.status_code == 403

    def test_owner_changes_a_role(self, document, friend, owner_client, events):
        Membership.objects.create(document=document, user=friend, role=MembershipRole.EDITOR)
        response = owner_client.patch(url(document, f"/members/{friend.id}"), {"role": "viewer"})
        assert response.status_code == 200
        assert Membership.objects.get(document=document, user=friend).role == "viewer"
        assert events == [(document.id, friend.id)]

    def test_owner_removes_a_person(self, document, friend, owner_client, events):
        Membership.objects.create(document=document, user=friend, role=MembershipRole.EDITOR)
        assert owner_client.delete(url(document, f"/members/{friend.id}")).status_code == 204
        assert not Membership.objects.filter(document=document).exists()
        assert events == [(document.id, friend.id)]

    def test_a_person_can_leave_a_document(self, document, friend, events):
        Membership.objects.create(document=document, user=friend, role=MembershipRole.VIEWER)
        assert signed_in(friend).delete(url(document, f"/members/{friend.id}")).status_code == 204
        assert not Membership.objects.filter(document=document).exists()

    def test_a_person_cannot_remove_someone_else(self, document, friend, owner):
        third = make_user("third@example.com", "Third")
        Membership.objects.create(document=document, user=friend, role=MembershipRole.EDITOR)
        Membership.objects.create(document=document, user=third, role=MembershipRole.VIEWER)
        response = signed_in(friend).delete(url(document, f"/members/{third.id}"))
        assert response.status_code == 403
        assert Membership.objects.filter(document=document).count() == 2

    def test_removing_a_non_member_is_404(self, document, friend, owner_client, events):
        assert owner_client.delete(url(document, f"/members/{friend.id}")).status_code == 404
        assert events == []

    def test_email_lookups_are_rate_limited(self, document, owner_client, monkeypatch):
        from core.ratelimit import RateLimit

        monkeypatch.setattr("documents.api.MEMBER_CHANGES_PER_USER", RateLimit("m", 2, 3600))
        body = {"email": "ghost@example.com", "role": "viewer"}
        assert owner_client.post(url(document, "/members"), body).status_code == 404
        assert owner_client.post(url(document, "/members"), body).status_code == 404
        assert owner_client.post(url(document, "/members"), body).status_code == 429


def test_every_write_needs_a_csrf_token(document, owner_client):
    assert owner_client.post("/api/documents", {"title": "x"}, csrf=False).status_code == 403
    assert owner_client.patch(url(document), {"title": "x"}, csrf=False).status_code == 403
    assert owner_client.delete(url(document), csrf=False).status_code == 403
    document.refresh_from_db()
    assert document.title == "Plan"
    assert document.deleted_at is None
