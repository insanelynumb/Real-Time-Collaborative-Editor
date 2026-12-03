import base64
import json
import uuid
from datetime import UTC, datetime, timedelta

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from django.utils import timezone

from documents import checks, tickets
from documents.models import Document, LinkAccess, Membership, MembershipRole
from documents.permissions import Role

from .helpers import ApiClient, make_user, signed_in

pytestmark = pytest.mark.django_db


def decode(token: str, client: ApiClient):
    """Verify a ticket EXACTLY as the sync service does: public key from JWKS, EdDSA only."""
    keys = client.json(client.get("/.well-known/jwks.json"))["keys"]
    header = jwt.get_unverified_header(token)
    jwk = next(k for k in keys if k["kid"] == header["kid"])
    return jwt.decode(
        token,
        jwt.PyJWK(jwk).key,
        algorithms=["EdDSA"],
        audience="collab-sync",
        issuer="collab-api",
    )


@pytest.fixture
def owner():
    return make_user("owner@example.com", "Olive Owner")


@pytest.fixture
def document(owner):
    return Document.objects.create(owner=owner, title="Plan")


def ticket_url(document):
    return f"/api/documents/{document.id}/ticket"


class TestIssuing:
    def test_owner_gets_a_verifiable_owner_ticket(self, document, owner):
        client = signed_in(owner)
        response = client.post(ticket_url(document))
        assert response.status_code == 200
        body = client.json(response)

        claims = decode(body["ticket"], client)
        assert claims["sub"] == str(owner.id)
        assert claims["name"] == "Olive Owner"
        assert claims["doc"] == str(document.id)
        assert claims["role"] == body["role"] == "owner"
        assert claims["exp"] - claims["iat"] == 60
        assert datetime.fromisoformat(body["expires_at"]).timestamp() == claims["exp"]

    def test_the_ticket_is_bound_to_one_document(self, document, owner):
        other_doc = Document.objects.create(owner=owner, title="Other")
        client = signed_in(owner)
        a = decode(client.json(client.post(ticket_url(document)))["ticket"], client)
        b = decode(client.json(client.post(ticket_url(other_doc)))["ticket"], client)
        assert a["doc"] != b["doc"]

    def test_every_ticket_is_unique(self, document, owner):
        client = signed_in(owner)
        jtis = {
            decode(client.json(client.post(ticket_url(document)))["ticket"], client)["jti"]
            for _ in range(3)
        }
        assert len(jtis) == 3

    @pytest.mark.parametrize(
        ("member_role", "expected"),
        [
            (MembershipRole.VIEWER, "viewer"),
            (MembershipRole.COMMENTER, "commenter"),
            (MembershipRole.EDITOR, "editor"),
        ],
    )
    def test_members_get_their_role(self, document, member_role, expected):
        member = make_user("member@example.com", "Mel Member")
        Membership.objects.create(document=document, user=member, role=member_role)
        client = signed_in(member)
        claims = decode(client.json(client.post(ticket_url(document)))["ticket"], client)
        assert claims["role"] == expected

    def test_role_is_decided_by_the_server_not_the_request(self, document):
        """A client cannot ask for a better role: the request carries no role at all."""
        member = make_user("member@example.com", "Mel Member")
        Membership.objects.create(document=document, user=member, role=MembershipRole.VIEWER)
        client = signed_in(member)
        response = client.post(ticket_url(document), {"role": "owner"})
        assert client.json(response)["role"] == "viewer"

    def test_anonymous_visitors_get_a_ticket_only_if_the_link_allows_it(self, document):
        client = ApiClient()
        assert client.post(ticket_url(document)).status_code == 401

        document.link_access = LinkAccess.VIEW
        document.save()
        response = client.post(ticket_url(document))
        assert response.status_code == 200
        claims = decode(client.json(response)["ticket"], client)
        assert claims["role"] == "viewer"
        assert claims["sub"].startswith("anon:")
        assert claims["name"] == "Anonymous"

    def test_each_anonymous_ticket_is_a_distinct_identity(self, document):
        document.link_access = LinkAccess.EDIT
        document.save()
        client = ApiClient()
        subs = {
            decode(client.json(client.post(ticket_url(document)))["ticket"], client)["sub"]
            for _ in range(2)
        }
        assert len(subs) == 2

    def test_a_signed_in_stranger_is_refused(self, document):
        stranger = make_user("stranger@example.com", "Stan Stranger")
        assert signed_in(stranger).post(ticket_url(document)).status_code == 403

    def test_unknown_and_deleted_documents_are_404(self, document, owner):
        client = signed_in(owner)
        assert client.post(f"/api/documents/{uuid.uuid4()}/ticket").status_code == 404
        document.deleted_at = timezone.now()
        document.save()
        assert client.post(ticket_url(document)).status_code == 404

    def test_a_ticket_request_needs_a_csrf_token(self, document, owner):
        assert signed_in(owner).post(ticket_url(document), csrf=False).status_code == 403

    def test_tickets_are_never_cacheable(self, document, owner):
        assert signed_in(owner).post(ticket_url(document))["Cache-Control"] == "no-store"

    def test_requests_are_rate_limited(self, document, owner, monkeypatch):
        from core.ratelimit import RateLimit

        monkeypatch.setattr("documents.api.TICKETS_PER_CALLER", RateLimit("t", 3, 60))
        client = signed_in(owner)
        assert [client.post(ticket_url(document)).status_code for _ in range(4)] == [
            200,
            200,
            200,
            429,
        ]


class TestSignature:
    def test_a_ticket_signed_by_another_key_does_not_verify(self, document, owner):
        client = signed_in(owner)
        real = client.json(client.post(ticket_url(document)))["ticket"]
        forged = jwt.encode(
            jwt.decode(real, options={"verify_signature": False}),
            Ed25519PrivateKey.generate(),
            algorithm="EdDSA",
            headers={"kid": jwt.get_unverified_header(real)["kid"]},
        )
        with pytest.raises(jwt.InvalidSignatureError):
            decode(forged, client)

    def test_a_tampered_payload_does_not_verify(self, document, owner):
        client = signed_in(owner)
        header, payload, signature = client.json(client.post(ticket_url(document)))["ticket"].split(
            "."
        )
        claims = json.loads(base64.urlsafe_b64decode(payload + "=="))
        claims["role"] = "owner"
        claims["doc"] = str(uuid.uuid4())
        tampered = base64.urlsafe_b64encode(json.dumps(claims).encode()).rstrip(b"=").decode()
        with pytest.raises(jwt.InvalidSignatureError):
            decode(f"{header}.{tampered}.{signature}", client)

    def test_expired_tickets_are_rejected(self, document):
        old = tickets.mint_ticket(
            subject="x",
            name="x",
            document_id=document.id,
            role=Role.VIEWER,
            now=datetime.now(UTC) - timedelta(minutes=5),
        )
        with pytest.raises(jwt.ExpiredSignatureError):
            decode(old.token, ApiClient())

    def test_only_eddsa_is_published_and_used(self, document, owner):
        client = signed_in(owner)
        token = client.json(client.post(ticket_url(document)))["ticket"]
        assert jwt.get_unverified_header(token)["alg"] == "EdDSA"


class TestJwks:
    def test_publishes_only_public_material(self):
        client = ApiClient()
        response = client.get("/.well-known/jwks.json")
        assert response.status_code == 200
        assert response["Cache-Control"] == "public, max-age=300"
        keys = client.json(response)["keys"]
        assert len(keys) == 1
        key = keys[0]
        assert (key["kty"], key["crv"], key["alg"], key["use"]) == (
            "OKP",
            "Ed25519",
            "EdDSA",
            "sig",
        )
        assert "d" not in key  # never the private part

    def test_retired_keys_stay_published_during_a_rotation(self, settings):
        old_seed = tickets.b64url_encode(b"\x01" * 32)
        retired_public = tickets._key_for_seed(old_seed).public_x
        settings.TICKET_RETIRED_PUBLIC_KEYS = [retired_public]

        keys = ApiClient().json(ApiClient().get("/.well-known/jwks.json"))["keys"]

        assert len(keys) == 2
        assert tickets.current_signing_key().kid == keys[0]["kid"]
        assert retired_public in {k["x"] for k in keys}

    def test_a_ticket_minted_before_a_rotation_still_verifies_after_it(self, settings, document):
        old_seed = tickets.b64url_encode(b"\x02" * 32)
        settings.TICKET_SIGNING_SEED = old_seed
        old_ticket = tickets.mint_ticket(
            subject="x", name="x", document_id=document.id, role=Role.VIEWER
        )
        retired_public = tickets.current_signing_key().public_x

        settings.TICKET_SIGNING_SEED = tickets.b64url_encode(b"\x03" * 32)
        settings.TICKET_RETIRED_PUBLIC_KEYS = [retired_public]

        assert decode(old_ticket.token, ApiClient())["doc"] == str(document.id)


class TestSystemChecks:
    def test_a_good_configuration_passes(self):
        assert checks.check_ticket_settings(None) == []

    def test_a_short_seed_is_an_error(self, settings):
        settings.TICKET_SIGNING_SEED = tickets.b64url_encode(b"too short")
        assert [e.id for e in checks.check_ticket_settings(None)] == ["documents.E001"]

    def test_garbage_seed_is_an_error(self, settings):
        settings.TICKET_SIGNING_SEED = "!!!not base64!!!"
        assert [e.id for e in checks.check_ticket_settings(None)] == ["documents.E001"]

    def test_a_bad_retired_key_is_an_error(self, settings):
        settings.TICKET_RETIRED_PUBLIC_KEYS = ["AAAA"]
        assert [e.id for e in checks.check_ticket_settings(None)] == ["documents.E002"]

    @pytest.mark.parametrize("ttl", [5, 3600])
    def test_an_unreasonable_ttl_is_an_error(self, settings, ttl):
        settings.TICKET_TTL_SECONDS = ttl
        assert [e.id for e in checks.check_ticket_settings(None)] == ["documents.E003"]
