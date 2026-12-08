import json
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from django.db import IntegrityError, connection, transaction
from django.utils import timezone

from accounts.models import User
from comments import api as comments_api
from comments.models import MAX_BODY_CHARS, Comment, CommentThread
from comments.validation import clean_body, clean_quote
from core.errors import ApiError
from core.ratelimit import RateLimit
from documents import events
from documents.models import Document, LinkAccess, Membership, MembershipRole

from .helpers import ApiClient, make_user, signed_in

pytestmark = pytest.mark.django_db


def anchor(**overrides):
    value = {
        "start": {"item": {"client": 123456, "clock": 4}, "assoc": 0},
        "end": {"item": {"client": 123456, "clock": 9}, "assoc": -1},
    }
    value.update(overrides)
    return value


def without_nulls(value):
    """The API spells out unused position fields as null; Yjs reads null as absent."""
    if isinstance(value, dict):
        return {k: without_nulls(v) for k, v in value.items() if v is not None}
    return value


def thread_payload(**overrides):
    payload = {"anchor": anchor(), "quote": "the quarterly plan", "body": "Is this still right?"}
    payload.update(overrides)
    return payload


def url(document, suffix=""):
    return f"/api/documents/{document.id}/threads{suffix}"


@pytest.fixture
def changes(monkeypatch):
    """The 'comments changed' events the API publishes (instead of touching Redis)."""
    published: list[uuid.UUID] = []
    monkeypatch.setattr(comments_api, "publish_comments_changed", published.append)
    return published


@pytest.fixture
def owner():
    return make_user("owner@example.com", "Olive Owner")


@pytest.fixture
def document(owner):
    return Document.objects.create(owner=owner, title="Plan")


def person(document, role, name):
    user = make_user(f"{name.split()[0].lower()}@example.com", name)
    Membership.objects.create(document=document, user=user, role=role)
    return user


@pytest.fixture
def editor(document):
    return person(document, MembershipRole.EDITOR, "Edna Editor")


@pytest.fixture
def commenter(document):
    return person(document, MembershipRole.COMMENTER, "Cora Commenter")


@pytest.fixture
def viewer(document):
    return person(document, MembershipRole.VIEWER, "Vera Viewer")


@pytest.fixture
def stranger():
    return make_user("stranger@example.com", "Sam Stranger")


@pytest.fixture
def thread(document, commenter):
    """One thread, started by the commenter, with one comment."""
    started = CommentThread.objects.create(
        document=document, anchor=anchor(), quote="the quarterly plan", created_by=commenter
    )
    Comment.objects.create(thread=started, author=commenter, body="First!")
    return started


def create(client, document, **overrides):
    return client.post(url(document), thread_payload(**overrides))


# --- who may use comments ---------------------------------------------------------------------


class TestAccess:
    @pytest.mark.parametrize("role", ["owner", "editor", "commenter"])
    def test_people_who_can_comment_can_list_create_reply_and_resolve(
        self, role, owner, editor, commenter, document, changes
    ):
        user = {"owner": owner, "editor": editor, "commenter": commenter}[role]
        client = signed_in(user)

        created = create(client, document)
        assert created.status_code == 201, created.content
        thread_id = client.json(created)["id"]
        assert client.get(url(document)).status_code == 200
        reply = client.post(url(document, f"/{thread_id}/comments"), {"body": "Agreed."})
        assert reply.status_code == 201
        resolved = client.patch(url(document, f"/{thread_id}"), {"resolved": True})
        assert resolved.status_code == 200

    def test_a_viewer_cannot_do_anything_with_comments_and_changes_nothing(
        self, document, viewer, thread, changes
    ):
        client = signed_in(viewer)
        thread_url = url(document, f"/{thread.id}")
        comment = thread.comments.get()

        answers = [
            client.get(url(document)),
            create(client, document),
            client.post(url(document, f"/{thread.id}/comments"), {"body": "x"}),
            client.patch(thread_url, {"resolved": True}),
            client.patch(url(document, f"/{thread.id}/comments/{comment.id}"), {"body": "x"}),
            client.delete(url(document, f"/{thread.id}/comments/{comment.id}")),
            client.delete(thread_url),
        ]

        for answer in answers:
            assert answer.status_code == 403
            assert client.json(answer)["code"] == "comments_forbidden"
        assert CommentThread.objects.count() == 1
        assert Comment.objects.get().body == "First!"
        assert changes == []

    def test_a_stranger_with_no_access_is_refused(self, document, stranger):
        answer = signed_in(stranger).get(url(document))
        assert answer.status_code == 403
        assert ApiClient().json(answer)["code"] == "no_access"

    def test_signed_out_is_told_to_sign_in(self, document):
        assert ApiClient().get(url(document)).status_code == 401
        assert ApiClient().post(url(document), thread_payload()).status_code == 401

    def test_a_visitor_with_a_view_link_has_no_account_and_no_comments(self, document):
        document.link_access = LinkAccess.VIEW
        document.save()
        assert ApiClient().get(url(document)).status_code == 401

    def test_a_signed_in_stranger_with_an_edit_link_may_comment(self, document, stranger, changes):
        # The link makes them an editor, and editors may comment. (A signed-out visitor still
        # cannot: a comment needs an author.)
        document.link_access = LinkAccess.EDIT
        document.save()
        assert create(signed_in(stranger), document).status_code == 201

    def test_a_view_link_does_not_let_a_signed_in_stranger_comment(self, document, stranger):
        document.link_access = LinkAccess.VIEW
        document.save()
        answer = signed_in(stranger).get(url(document))
        assert answer.status_code == 403
        assert signed_in(stranger).json(answer)["code"] == "comments_forbidden"

    def test_a_missing_or_deleted_document_is_not_found(self, owner, document):
        client = signed_in(owner)
        assert client.get(f"/api/documents/{uuid.uuid4()}/threads").status_code == 404
        document.deleted_at = timezone.now()
        document.save()
        assert client.get(url(document)).status_code == 404

    def test_demotion_takes_effect_on_the_very_next_request(self, document, commenter):
        client = signed_in(commenter)
        assert client.get(url(document)).status_code == 200

        Membership.objects.filter(document=document, user=commenter).update(role="viewer")

        assert client.get(url(document)).status_code == 403

    def test_every_write_needs_the_csrf_token(self, document, thread, commenter):
        client = signed_in(commenter)
        assert client.post(url(document), thread_payload(), csrf=False).status_code == 403
        assert client.delete(url(document, f"/{thread.id}"), csrf=False).status_code == 403
        assert CommentThread.objects.count() == 1


# --- creating ---------------------------------------------------------------------------------


class TestCreate:
    def test_makes_a_thread_with_its_first_comment_and_says_who_wrote_it(
        self, document, commenter, changes
    ):
        client = signed_in(commenter)

        answer = create(client, document)

        assert answer.status_code == 201
        body = client.json(answer)
        assert body["quote"] == "the quarterly plan"
        assert body["mine"] is True
        assert body["resolved"] is False
        assert without_nulls(body["anchor"]) == anchor()
        [comment] = body["comments"]
        assert comment["body"] == "Is this still right?"
        assert comment["author_name"] == "Cora Commenter"
        assert comment["mine"] is True
        assert comment["edited_at"] is None
        assert CommentThread.objects.get().created_by == commenter

    def test_announces_the_change_once(self, document, commenter, changes):
        create(signed_in(commenter), document)
        assert changes == [document.id]

    def test_nothing_is_announced_if_the_request_fails(self, document, commenter, changes):
        create(signed_in(commenter), document, body="   ")
        assert changes == []

    def test_cleans_what_was_typed(self, document, commenter, changes):
        client = signed_in(commenter)
        answer = create(
            client,
            document,
            quote="  the \n\n quarterly   plan  ",
            body="line one \r\n\r\n\r\n\r\nline two\u202e\u200b!  ",
        )
        body = client.json(answer)
        assert body["quote"] == "the quarterly plan"
        assert body["comments"][0]["body"] == "line one\n\nline two!"

    def test_a_long_quote_is_cut_not_refused(self, document, commenter, changes):
        client = signed_in(commenter)
        answer = create(client, document, quote="word " * 400)
        assert answer.status_code == 201
        assert len(client.json(answer)["quote"]) == 300

    @pytest.mark.parametrize(
        ("field", "value", "message"),
        [
            ("body", "", "cannot be empty"),
            ("body", " \n\t ", "cannot be empty"),
            ("body", "\u200b\u202e", "cannot be empty"),
            ("body", "x" * (MAX_BODY_CHARS + 1), "at most"),
            ("quote", "", "Select some text"),
            ("quote", " \n ", "Select some text"),
        ],
    )
    def test_refuses_a_bad_body_or_quote_with_a_message_for_the_field(
        self, document, commenter, changes, field, value, message
    ):
        client = signed_in(commenter)
        answer = create(client, document, **{field: value})
        assert answer.status_code == 422
        assert message in client.json(answer)["fields"][field][0]
        assert CommentThread.objects.count() == 0

    def test_a_comment_of_exactly_the_maximum_length_is_fine(self, document, commenter, changes):
        assert create(signed_in(commenter), document, body="x" * MAX_BODY_CHARS).status_code == 201

    def test_counts_characters_not_bytes(self, document, commenter, changes):
        assert create(signed_in(commenter), document, body="é" * MAX_BODY_CHARS).status_code == 201
        assert create(signed_in(commenter), document, body="😀" * MAX_BODY_CHARS).status_code == 201

    BAD_ANCHORS: tuple[tuple[str, object], ...] = (
        ("nothing at all", {}),
        ("a start but no end", {"start": anchor()["start"]}),
        ("an extra key on the anchor", {**anchor(), "extra": 1}),
        ("an extra key on a position", {**anchor(), "start": {**anchor()["start"], "x": 1}}),
        (
            "an extra key on an id",
            {**anchor(), "start": {"item": {"client": 1, "clock": 1, "z": 2}}},
        ),
        ("a position that names nothing", {**anchor(), "start": {"assoc": 0}}),
        (
            "a position inside both a nested type and a top-level name",
            {**anchor(), "start": {"type": {"client": 1, "clock": 1}, "tname": "default"}},
        ),
        (
            "an item with both a type and a top-level name",
            {
                **anchor(),
                "start": {
                    "item": {"client": 1, "clock": 1},
                    "type": {"client": 1, "clock": 1},
                    "tname": "default",
                },
            },
        ),
        ("a negative clock", {**anchor(), "start": {"item": {"client": 1, "clock": -1}}}),
        ("a clock past 2**53", {**anchor(), "start": {"item": {"client": 1, "clock": 2**53}}}),
        (
            "a clock written as a string",
            {**anchor(), "start": {"item": {"client": 1, "clock": "5"}}},
        ),
        (
            "a clock written as a float",
            {**anchor(), "start": {"item": {"client": 1, "clock": 5.5}}},
        ),
        ("a boolean for a client", {**anchor(), "start": {"item": {"client": True, "clock": 5}}}),
        ("an assoc of 1", {**anchor(), "start": {"item": {"client": 1, "clock": 1}, "assoc": 1}}),
        (
            "a boolean assoc",
            {**anchor(), "start": {"item": {"client": 1, "clock": 1}, "assoc": False}},
        ),
        ("a tname with markup", {**anchor(), "start": {"tname": "<script>"}}),
        ("an empty tname", {**anchor(), "start": {"tname": ""}}),
        ("a huge tname", {**anchor(), "start": {"tname": "a" * 101}}),
        ("a string instead of a position", {**anchor(), "start": "default"}),
        ("a list instead of an anchor", [anchor()]),
        ("null", None),
    )

    @pytest.mark.parametrize(
        "bad", [case[1] for case in BAD_ANCHORS], ids=[case[0] for case in BAD_ANCHORS]
    )
    def test_refuses_an_anchor_that_is_not_what_yjs_produces(
        self, document, commenter, changes, bad
    ):
        client = signed_in(commenter)
        answer = create(client, document, anchor=bad)
        assert answer.status_code == 422, answer.content
        assert CommentThread.objects.count() == 0

    @pytest.mark.parametrize(
        "good",
        [
            {"start": {"tname": "default", "assoc": 0}, "end": {"item": {"client": 1, "clock": 0}}},
            {
                "start": {"type": {"client": 9, "clock": 2}},
                "end": {"type": {"client": 9, "clock": 2}, "assoc": -1},
            },
            {
                "start": {"item": {"client": 0, "clock": 0}},
                "end": {"item": {"client": 2**53 - 1, "clock": 2**53 - 1}},
            },
            # What Yjs writes for a spot inside text (copied from a real
            # `Y.relativePositionToJSON`): the character AND the element holding it.
            # The browser's editor produces exactly this.
            {
                "start": {
                    "type": {"client": 2456556300, "clock": 1},
                    "item": {"client": 2456556300, "clock": 8},
                    "assoc": 0,
                },
                "end": {
                    "type": {"client": 2456556300, "clock": 1},
                    "item": {"client": 2456556300, "clock": 16},
                    "assoc": -1,
                },
            },
            # ...and the same inside a top-level field, which is named rather than identified.
            {
                "start": {"tname": "default", "item": {"client": 5, "clock": 3}, "assoc": 0},
                "end": {"tname": "default", "item": {"client": 5, "clock": 9}, "assoc": -1},
            },
        ],
    )
    def test_accepts_every_shape_yjs_can_produce(self, document, commenter, changes, good):
        assert create(signed_in(commenter), document, anchor=good).status_code == 201

    def test_stores_only_what_was_validated(self, document, commenter, changes):
        create(signed_in(commenter), document)
        assert CommentThread.objects.get().anchor == anchor()

    def test_does_not_leak_account_ids_or_emails(self, document, commenter, editor, changes):
        client = signed_in(commenter)
        created = client.json(create(client, document))
        client.post(url(document, f"/{created['id']}/comments"), {"body": "reply"})
        listed = json.dumps(client.json(client.get(url(document))))
        for user in (commenter, editor):
            assert str(user.id) not in listed
            assert user.email not in listed


# --- reading, replying, resolving --------------------------------------------------------------


class TestThreads:
    def test_lists_threads_oldest_first_with_their_comments_in_order(
        self, document, commenter, editor, changes
    ):
        first = signed_in(commenter)
        second = signed_in(editor)
        one = first.json(create(first, document, quote="one"))
        two = second.json(create(second, document, quote="two"))
        second.post(url(document, f"/{one['id']}/comments"), {"body": "reply A"})
        first.post(url(document, f"/{one['id']}/comments"), {"body": "reply B"})

        listed = first.json(first.get(url(document)))

        assert [t["id"] for t in listed] == [one["id"], two["id"]]
        assert [c["body"] for c in listed[0]["comments"]] == [
            "Is this still right?",
            "reply A",
            "reply B",
        ]
        assert [c["mine"] for c in listed[0]["comments"]] == [True, False, True]
        assert listed[0]["mine"] is True
        assert listed[1]["mine"] is False

    def test_an_empty_document_has_no_threads(self, document, commenter):
        client = signed_in(commenter)
        assert client.json(client.get(url(document))) == []

    def test_a_reply_is_added_to_the_thread_and_announced(
        self, document, commenter, editor, thread, changes
    ):
        client = signed_in(editor)
        answer = client.post(url(document, f"/{thread.id}/comments"), {"body": "  Yes, it is. "})
        assert answer.status_code == 201
        assert [c["body"] for c in client.json(answer)["comments"]] == ["First!", "Yes, it is."]
        assert changes == [document.id]

    def test_replying_to_a_resolved_thread_is_allowed_and_does_not_reopen_it(
        self, document, commenter, thread, changes
    ):
        client = signed_in(commenter)
        client.patch(url(document, f"/{thread.id}"), {"resolved": True})
        answer = client.post(url(document, f"/{thread.id}/comments"), {"body": "one more thing"})
        assert answer.status_code == 201
        assert client.json(answer)["resolved"] is True

    def test_resolve_and_reopen_record_who_and_when(
        self, document, commenter, editor, thread, changes
    ):
        client = signed_in(editor)

        resolved = client.json(client.patch(url(document, f"/{thread.id}"), {"resolved": True}))
        assert resolved["resolved"] is True
        assert resolved["resolved_by_name"] == "Edna Editor"
        assert resolved["resolved_at"] is not None

        reopened = client.json(client.patch(url(document, f"/{thread.id}"), {"resolved": False}))
        assert reopened["resolved"] is False
        assert reopened["resolved_by_name"] is None
        assert reopened["resolved_at"] is None

    def test_resolving_what_is_already_resolved_changes_nothing_and_announces_nothing(
        self, document, commenter, thread, changes
    ):
        client = signed_in(commenter)
        client.patch(url(document, f"/{thread.id}"), {"resolved": True})
        before = list(changes)
        client.patch(url(document, f"/{thread.id}"), {"resolved": True})
        client.patch(url(document, f"/{uuid.uuid4()}"), {"resolved": True})
        assert changes == before

    def test_a_deleted_account_leaves_its_comments_attributed_to_nobody(
        self, document, commenter, editor, thread
    ):
        User.objects.filter(pk=commenter.pk).delete()
        client = signed_in(editor)
        listed = client.json(client.get(url(document)))
        assert listed[0]["comments"][0]["author_name"] is None
        assert listed[0]["comments"][0]["mine"] is False
        assert listed[0]["mine"] is False


# --- editing and deleting ----------------------------------------------------------------------


class TestEditing:
    def test_the_author_can_edit_and_it_is_marked_edited(
        self, document, commenter, thread, changes
    ):
        client = signed_in(commenter)
        comment = thread.comments.get()

        answer = client.patch(
            url(document, f"/{thread.id}/comments/{comment.id}"), {"body": " Better. "}
        )

        assert answer.status_code == 200
        edited = client.json(answer)["comments"][0]
        assert edited["body"] == "Better."
        assert edited["edited_at"] is not None
        assert changes == [document.id]

    def test_saving_the_same_words_is_not_an_edit(self, document, commenter, thread, changes):
        client = signed_in(commenter)
        comment = thread.comments.get()
        answer = client.patch(
            url(document, f"/{thread.id}/comments/{comment.id}"), {"body": "First!"}
        )
        assert client.json(answer)["comments"][0]["edited_at"] is None
        assert changes == []

    @pytest.mark.parametrize("who", ["owner", "editor"])
    def test_nobody_else_can_edit_it_not_even_the_owner(
        self, who, owner, editor, document, thread, changes
    ):
        client = signed_in({"owner": owner, "editor": editor}[who])
        comment = thread.comments.get()
        answer = client.patch(
            url(document, f"/{thread.id}/comments/{comment.id}"), {"body": "hijacked"}
        )
        assert answer.status_code == 403
        assert client.json(answer)["code"] == "not_author"
        assert Comment.objects.get().body == "First!"

    def test_an_edit_cannot_be_emptied(self, document, commenter, thread, changes):
        client = signed_in(commenter)
        comment = thread.comments.get()
        answer = client.patch(url(document, f"/{thread.id}/comments/{comment.id}"), {"body": "  "})
        assert answer.status_code == 422
        assert Comment.objects.get().body == "First!"


class TestDeleting:
    def reply_from(self, user, document, thread):
        client = signed_in(user)
        body = client.json(
            client.post(url(document, f"/{thread.id}/comments"), {"body": "a reply"})
        )
        return body["comments"][-1]["id"]

    def test_the_author_can_delete_their_own_reply(
        self, document, commenter, editor, thread, changes
    ):
        reply_id = self.reply_from(editor, document, thread)
        answer = signed_in(editor).delete(url(document, f"/{thread.id}/comments/{reply_id}"))
        assert answer.status_code == 204
        assert thread.comments.count() == 1

    def test_the_owner_can_delete_anyones_comment(
        self, owner, document, commenter, editor, thread, changes
    ):
        reply_id = self.reply_from(editor, document, thread)
        answer = signed_in(owner).delete(url(document, f"/{thread.id}/comments/{reply_id}"))
        assert answer.status_code == 204
        assert changes[-1] == document.id

    def test_an_editor_cannot_delete_someone_elses_comment(
        self, document, commenter, editor, thread, changes
    ):
        answer = signed_in(editor).delete(
            url(document, f"/{thread.id}/comments/{thread.comments.get().id}")
        )
        assert answer.status_code == 403
        assert signed_in(editor).json(answer)["code"] == "not_allowed"
        assert thread.comments.count() == 1

    def test_deleting_the_last_comment_deletes_the_thread(
        self, document, commenter, thread, changes
    ):
        answer = signed_in(commenter).delete(
            url(document, f"/{thread.id}/comments/{thread.comments.get().id}")
        )
        assert answer.status_code == 204
        assert not CommentThread.objects.filter(pk=thread.pk).exists()

    def test_the_person_who_started_a_thread_can_delete_it_with_all_its_replies(
        self, document, commenter, editor, thread, changes
    ):
        self.reply_from(editor, document, thread)
        assert signed_in(commenter).delete(url(document, f"/{thread.id}")).status_code == 204
        assert Comment.objects.count() == 0
        assert CommentThread.objects.count() == 0

    def test_the_owner_can_delete_any_thread(self, owner, document, thread, changes):
        assert signed_in(owner).delete(url(document, f"/{thread.id}")).status_code == 204

    def test_someone_else_cannot_delete_a_thread(self, document, editor, thread, changes):
        answer = signed_in(editor).delete(url(document, f"/{thread.id}"))
        assert answer.status_code == 403
        assert CommentThread.objects.count() == 1
        assert changes == []


# --- isolation between documents and threads -------------------------------------------------


class TestIsolation:
    @pytest.fixture
    def other_document(self, owner):
        return Document.objects.create(owner=owner, title="Other")

    def test_a_thread_id_from_another_document_finds_nothing(
        self, owner, document, other_document, thread, commenter, changes
    ):
        Membership.objects.create(document=other_document, user=commenter, role="commenter")
        client = signed_in(commenter)
        comment_id = thread.comments.get().id

        # `thread` belongs to `document`; every attempt goes through `other_document`.
        attempts = [
            client.post(url(other_document, f"/{thread.id}/comments"), {"body": "x"}),
            client.patch(url(other_document, f"/{thread.id}"), {"resolved": True}),
            client.patch(url(other_document, f"/{thread.id}/comments/{comment_id}"), {"body": "x"}),
            client.delete(url(other_document, f"/{thread.id}/comments/{comment_id}")),
            client.delete(url(other_document, f"/{thread.id}")),
        ]

        for attempt in attempts:
            assert attempt.status_code == 404
        assert client.json(client.get(url(other_document))) == []
        assert CommentThread.objects.get().resolved_at is None
        assert Comment.objects.get().body == "First!"

    def test_commenting_on_one_document_gives_no_access_to_another(
        self, document, commenter, other_document
    ):
        assert signed_in(commenter).get(url(other_document)).status_code == 403

    def test_a_comment_id_from_another_thread_in_the_same_document_finds_nothing(
        self, document, commenter, thread
    ):
        second = CommentThread.objects.create(
            document=document, anchor=anchor(), quote="other", created_by=commenter
        )
        Comment.objects.create(thread=second, author=commenter, body="in the second thread")
        client = signed_in(commenter)

        answer = client.patch(
            url(document, f"/{thread.id}/comments/{second.comments.get().id}"), {"body": "x"}
        )

        assert answer.status_code == 404
        assert second.comments.get().body == "in the second thread"


# --- limits ----------------------------------------------------------------------------------


class TestLimits:
    def test_the_thread_limit(self, document, commenter, changes, monkeypatch):
        monkeypatch.setattr(comments_api, "MAX_THREADS_PER_DOCUMENT", 2)
        client = signed_in(commenter)
        assert create(client, document).status_code == 201
        assert create(client, document).status_code == 201

        answer = create(client, document)

        assert answer.status_code == 409
        assert client.json(answer)["code"] == "thread_limit"
        assert CommentThread.objects.count() == 2

    def test_the_per_thread_limit(self, document, commenter, thread, changes, monkeypatch):
        monkeypatch.setattr(comments_api, "MAX_COMMENTS_PER_THREAD", 2)
        client = signed_in(commenter)
        assert (
            client.post(url(document, f"/{thread.id}/comments"), {"body": "two"}).status_code == 201
        )

        answer = client.post(url(document, f"/{thread.id}/comments"), {"body": "three"})

        assert answer.status_code == 409
        assert client.json(answer)["code"] == "comment_limit"

    def test_the_per_document_limit(self, document, commenter, thread, changes, monkeypatch):
        monkeypatch.setattr(comments_api, "MAX_COMMENTS_PER_DOCUMENT", 2)
        client = signed_in(commenter)
        assert (
            client.post(url(document, f"/{thread.id}/comments"), {"body": "two"}).status_code == 201
        )

        assert (
            client.post(url(document, f"/{thread.id}/comments"), {"body": "three"}).status_code
            == 409
        )
        assert create(client, document).status_code == 409

    def test_writes_are_rate_limited_per_person(
        self, document, commenter, editor, changes, monkeypatch
    ):
        monkeypatch.setattr(
            comments_api,
            "COMMENT_WRITES_PER_USER",
            RateLimit("comment-write-test", limit=3, window_seconds=3600),
        )
        client = signed_in(commenter)
        for _ in range(3):
            assert create(client, document).status_code == 201

        answer = create(client, document)

        assert answer.status_code == 429
        assert client.json(answer)["code"] == "rate_limited"
        assert int(answer["Retry-After"]) >= 1
        # Someone else is unaffected.
        assert create(signed_in(editor), document).status_code == 201

    def test_reading_is_not_rate_limited(self, document, commenter, monkeypatch):
        monkeypatch.setattr(
            comments_api,
            "COMMENT_WRITES_PER_USER",
            RateLimit("comment-write-test", limit=1, window_seconds=3600),
        )
        client = signed_in(commenter)
        for _ in range(10):
            assert client.get(url(document)).status_code == 200


@pytest.mark.django_db(transaction=True)
class TestConcurrency:
    def test_ten_requests_at_once_cannot_jump_past_the_limit(self, monkeypatch):
        """Each request sees only the rows that are committed. Without the lock on the document row,
        all of them would count 0 threads and all be let in."""
        monkeypatch.setattr(comments_api, "MAX_THREADS_PER_DOCUMENT", 3)
        monkeypatch.setattr(comments_api, "publish_comments_changed", lambda _id: None)
        owner = make_user("owner@example.com", "Olive Owner")
        document = Document.objects.create(owner=owner, title="Busy")
        clients = [signed_in(owner) for _ in range(10)]
        start = threading.Barrier(len(clients))

        def attempt(client):
            start.wait()
            try:
                return client.post(url(document), thread_payload()).status_code
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=len(clients)) as pool:
            statuses = list(pool.map(attempt, clients))

        assert sorted(statuses).count(201) == 3, statuses
        assert statuses.count(409) == 7, statuses
        assert CommentThread.objects.filter(document=document).count() == 3


# --- the database is the last line of defence --------------------------------------------------


class TestDatabaseConstraints:
    @pytest.mark.parametrize("body", ["", "x" * (MAX_BODY_CHARS + 1)])
    def test_a_comment_body_must_be_1_to_the_maximum_characters(self, thread, body):
        with pytest.raises(IntegrityError), transaction.atomic():
            Comment.objects.create(thread=thread, body=body)

    def test_a_quote_cannot_be_empty(self, document):
        with pytest.raises(IntegrityError), transaction.atomic():
            CommentThread.objects.create(document=document, anchor=anchor(), quote="")


# --- the cleaning rules on their own ----------------------------------------------------------


class TestCleaning:
    @pytest.mark.parametrize(
        ("raw", "clean"),
        [
            ("hello", "hello"),
            ("  hello  ", "hello"),
            ("a\r\nb\rc", "a\nb\nc"),
            ("a\n\n\n\n\nb", "a\n\nb"),
            ("a   \nb", "a\nb"),
            ("tab\there", "tab\there"),
            ("bell\x07 here", "bell here"),
            ("nul\x00here", "nulhere"),
            ("override\u202egnp.exe", "overridegnp.exe"),
            ("isolate\u2066x\u2069", "isolatex"),
            ("zero\u200bwidth\u2060joiner\ufeff", "zerowidthjoiner"),
            ("family 👨\u200d👩\u200d👧 stays", "family 👨\u200d👩\u200d👧 stays"),
            ("e\u0301", "\u00e9"),
        ],
    )
    def test_clean_body(self, raw, clean):
        assert clean_body(raw) == clean

    @pytest.mark.parametrize("raw", ["", " ", "\n\n", "\u200b", "\x00"])
    def test_clean_body_refuses_nothing(self, raw):
        with pytest.raises(ApiError) as caught:
            clean_body(raw)
        assert caught.value.status == 422

    def test_clean_quote_puts_it_on_one_line(self):
        assert clean_quote("a \n b\t\tc") == "a b c"
        assert clean_quote("x" * 1000) == "x" * 300
        with pytest.raises(ApiError):
            clean_quote("   ")


# --- telling the sync service -----------------------------------------------------------------


class TestPublishing:
    @pytest.fixture
    def published(self, monkeypatch):
        sent: list[tuple[str, str | None]] = []
        monkeypatch.setattr(
            events, "_publish", lambda message, channel=None: sent.append((message, channel))
        )
        return sent

    def test_only_the_document_id_is_sent_and_only_after_the_commit(
        self, published, settings, django_capture_on_commit_callbacks
    ):
        document_id = uuid.uuid4()
        with django_capture_on_commit_callbacks(execute=False) as callbacks:
            events.publish_comments_changed(document_id)
        assert published == []  # nothing yet: the transaction has not committed
        callbacks[0]()
        assert published == [
            (json.dumps({"documentId": str(document_id)}), settings.COMMENT_EVENTS_CHANNEL)
        ]

    def test_it_uses_its_own_channel_not_the_permission_channel(self, settings):
        assert settings.COMMENT_EVENTS_CHANNEL != settings.PERMISSION_EVENTS_CHANNEL

    def test_a_redis_outage_never_fails_the_request(self, monkeypatch, caplog):
        import redis

        class Down:
            def publish(self, *args):
                raise redis.ConnectionError("down")

        monkeypatch.setattr(events, "_client", lambda: Down())
        events._publish("{}", "collab:comments-changed")  # must not raise
        assert "could not publish" in caplog.text

    def test_a_real_request_announces_through_the_real_function(
        self, document, commenter, published, django_capture_on_commit_callbacks
    ):
        with django_capture_on_commit_callbacks(execute=True):
            create(signed_in(commenter), document)
        assert len(published) == 1
        assert json.loads(published[0][0]) == {"documentId": str(document.id)}
