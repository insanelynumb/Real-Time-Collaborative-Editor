import json
import uuid

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import RequestFactory

from core.errors import ApiError
from core.network import client_ip
from core.ratelimit import RateLimit
from documents import events
from documents.models import Document

from .helpers import make_user


class TestClientIp:
    def request(self, remote="10.0.0.9", forwarded=None):
        extra = {"REMOTE_ADDR": remote}
        if forwarded is not None:
            extra["HTTP_X_FORWARDED_FOR"] = forwarded
        return RequestFactory().get("/", **extra)

    def test_with_no_trusted_proxy_the_header_is_ignored(self, settings):
        settings.TRUSTED_PROXY_COUNT = 0
        assert client_ip(self.request(forwarded="1.2.3.4")) == "10.0.0.9"

    def test_one_trusted_proxy_means_the_last_entry_is_the_client(self, settings):
        settings.TRUSTED_PROXY_COUNT = 1
        assert client_ip(self.request(forwarded="203.0.113.7")) == "203.0.113.7"

    def test_a_forged_leftmost_entry_is_ignored(self, settings):
        settings.TRUSTED_PROXY_COUNT = 1
        # The client sent "6.6.6.6"; our proxy appended the real address.
        assert client_ip(self.request(forwarded="6.6.6.6, 203.0.113.7")) == "203.0.113.7"

    def test_two_trusted_proxies_skip_the_nearest_one(self, settings):
        settings.TRUSTED_PROXY_COUNT = 2
        assert client_ip(self.request(forwarded="203.0.113.7, 10.1.1.1")) == "203.0.113.7"

    def test_too_few_entries_falls_back_to_the_socket(self, settings):
        settings.TRUSTED_PROXY_COUNT = 2
        assert client_ip(self.request(forwarded="203.0.113.7")) == "10.0.0.9"

    @pytest.mark.parametrize("garbage", ["not-an-ip", "", "999.1.1.1", "<script>"])
    def test_unparseable_values_fall_back_to_the_socket(self, settings, garbage):
        settings.TRUSTED_PROXY_COUNT = 1
        assert client_ip(self.request(forwarded=garbage)) == "10.0.0.9"

    def test_ipv6_is_normalised(self, settings):
        settings.TRUSTED_PROXY_COUNT = 1
        assert client_ip(self.request(forwarded="2001:DB8::1")) == "2001:db8::1"


class TestRateLimit:
    @pytest.fixture(autouse=True)
    def frozen_clock(self, monkeypatch):
        self.now = 1_000_000.0
        monkeypatch.setattr("core.ratelimit.time.time", lambda: self.now)

    def test_allows_up_to_the_limit_then_refuses(self):
        limit = RateLimit("t", limit=3, window_seconds=60)
        for _ in range(3):
            limit.consume("a")
        with pytest.raises(ApiError, match="Too many") as info:
            limit.consume("a")
        assert info.value.status == 429
        assert info.value.headers["Retry-After"].isdigit()

    def test_subjects_are_independent(self):
        limit = RateLimit("t", limit=1, window_seconds=60)
        limit.consume("a")
        limit.consume("b")

    def test_the_allowance_returns_in_the_next_window(self):
        limit = RateLimit("t", limit=1, window_seconds=60)
        limit.consume("a")
        self.now += 60
        limit.consume("a")

    def test_retry_after_counts_down_to_the_next_window(self):
        limit = RateLimit("t", limit=1, window_seconds=60)
        self.now = 1_000_020.0  # 1_000_020 % 60 == 0 -> a fresh window starts here
        limit.consume("a")
        self.now += 15
        with pytest.raises(ApiError, match="Too many") as info:
            limit.consume("a")
        assert info.value.headers["Retry-After"] == "45"

    def test_check_does_not_count_but_record_does(self):
        limit = RateLimit("t", limit=2, window_seconds=60)
        for _ in range(5):
            limit.check("a")  # peeking never uses up the allowance
        limit.record("a")
        limit.record("a")
        with pytest.raises(ApiError, match="Too many"):
            limit.check("a")

    def test_reset_clears_the_count(self):
        limit = RateLimit("t", limit=1, window_seconds=60)
        limit.record("a")
        limit.reset("a")
        limit.check("a")

    def test_subjects_are_hashed_in_the_cache_key(self):
        key = RateLimit("t", 1, 60)._key("secret@example.com", self.now)
        assert "secret" not in key


@pytest.mark.django_db
class TestPermissionEvents:
    @pytest.fixture
    def published(self, monkeypatch):
        messages: list[dict[str, object]] = []
        monkeypatch.setattr(
            events, "_publish", lambda message: messages.append(json.loads(message))
        )
        return messages

    def test_is_published_only_after_the_transaction_commits(
        self, published, django_capture_on_commit_callbacks
    ):
        document_id, user_id = uuid.uuid4(), uuid.uuid4()
        with django_capture_on_commit_callbacks(execute=False) as callbacks:
            events.publish_permission_changed(document_id, user_id)
        assert published == []  # nothing yet: the transaction has not committed
        callbacks[0]()
        assert published == [{"documentId": str(document_id), "userId": str(user_id)}]

    def test_no_user_means_everyone(self, published, django_capture_on_commit_callbacks):
        document_id = uuid.uuid4()
        with django_capture_on_commit_callbacks(execute=True):
            events.publish_permission_changed(document_id)
        assert published == [{"documentId": str(document_id), "userId": None}]

    def test_a_redis_outage_never_breaks_the_request(self, monkeypatch, caplog):
        import redis

        class Down:
            def publish(self, *args):
                raise redis.ConnectionError("down")

        monkeypatch.setattr(events, "_client", lambda: Down())
        events._publish("{}")  # must not raise
        assert "could not publish" in caplog.text


@pytest.mark.django_db
class TestAdoptDocument:
    def test_gives_an_owner_to_an_existing_document_id(self):
        owner = make_user("owner@example.com")
        document_id = str(uuid.uuid4())
        call_command("adopt_document", document_id, "OWNER@example.com", "--title", "Old room")
        document = Document.objects.get(pk=document_id)
        assert (document.owner, document.title) == (owner, "Old room")

    def test_refuses_an_unknown_owner(self):
        with pytest.raises(CommandError, match="No account"):
            call_command("adopt_document", str(uuid.uuid4()), "nobody@example.com")

    def test_refuses_a_document_that_already_has_an_owner(self):
        owner = make_user("owner@example.com")
        existing = Document.objects.create(owner=owner)
        with pytest.raises(CommandError, match="already has an owner"):
            call_command("adopt_document", str(existing.id), owner.email)

    @pytest.mark.parametrize("bad", ["not-a-uuid", str(uuid.uuid4()).upper()])
    def test_refuses_anything_but_a_canonical_uuid(self, bad):
        make_user("owner@example.com")
        with pytest.raises(CommandError):
            call_command("adopt_document", bad, "owner@example.com")
