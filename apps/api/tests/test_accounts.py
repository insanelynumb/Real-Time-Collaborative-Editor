import pytest
from django.contrib.auth.hashers import identify_hasher

from accounts.models import User

from .helpers import PASSWORD, ApiClient, make_user, signed_in

pytestmark = pytest.mark.django_db


def register(client: ApiClient, **overrides):
    payload = {"email": "ada@example.com", "password": PASSWORD, "display_name": "Ada"}
    return client.post("/api/auth/register", {**payload, **overrides})


def test_csrf_endpoint_sets_the_cookie():
    client = ApiClient()
    response = client.get("/api/auth/csrf")
    assert response.status_code == 204
    assert "csrftoken" in client.http.cookies


class TestRegister:
    def test_creates_an_account_signs_in_and_hashes_with_argon2(self):
        client = ApiClient()
        response = register(client, email="Ada@Example.COM")

        assert response.status_code == 201
        assert client.json(response)["email"] == "ada@example.com"
        user = User.objects.get(email="ada@example.com")
        assert identify_hasher(user.password).algorithm == "argon2"
        assert user.password != PASSWORD
        # The new account is signed in straight away.
        assert client.json(client.get("/api/auth/me"))["user"]["email"] == "ada@example.com"

    def test_duplicate_email_is_refused_case_insensitively(self):
        make_user("ada@example.com")
        response = register(ApiClient(), email="ADA@example.com")
        assert response.status_code == 409
        assert ApiClient().json(response)["code"] == "email_taken"

    def test_weak_password_is_refused_with_a_reason(self):
        response = register(ApiClient(), password="password123")
        assert response.status_code == 422
        body = ApiClient().json(response)
        assert body["code"] == "weak_password"
        assert body["fields"]["password"]

    def test_password_may_not_be_the_email(self):
        response = register(ApiClient(), email="longaddress@example.com", password="longaddress")
        assert response.status_code == 422

    @pytest.mark.parametrize("email", ["not-an-email", "a@b", "@example.com"])
    def test_invalid_email_is_refused(self, email):
        response = register(ApiClient(), email=email)
        assert response.status_code == 422
        assert "email" in ApiClient().json(response)["fields"]

    def test_blank_name_is_refused(self):
        response = register(ApiClient(), display_name="   ")
        assert response.status_code == 422

    def test_a_write_without_a_csrf_token_is_refused(self):
        client = ApiClient()
        response = client.post(
            "/api/auth/register",
            {"email": "a@example.com", "password": PASSWORD, "display_name": "A"},
            csrf=False,
        )
        assert response.status_code == 403
        assert client.json(response)["code"] == "csrf_failed"
        assert not User.objects.exists()

    def test_can_be_closed(self, settings):
        settings.REGISTRATION_OPEN = False
        response = register(ApiClient())
        assert response.status_code == 403
        assert not User.objects.exists()

    def test_is_rate_limited_per_address(self):
        client = ApiClient()
        for i in range(10):
            assert register(client, email=f"u{i}@example.com").status_code == 201
        response = register(client, email="one-too-many@example.com")
        assert response.status_code == 429
        assert int(response["Retry-After"]) >= 1


class TestLogin:
    def test_succeeds_and_me_reports_the_user(self):
        user = make_user()
        client = ApiClient()
        response = client.login(user.email)
        assert response.status_code == 200
        assert client.json(client.get("/api/auth/me"))["user"]["id"] == str(user.id)

    def test_email_is_case_insensitive(self):
        make_user("owner@example.com")
        assert ApiClient().login("OWNER@Example.com").status_code == 200

    def test_wrong_password_and_unknown_email_look_identical(self):
        make_user()
        client = ApiClient()
        wrong = client.login("owner@example.com", "not the password")
        unknown = client.login("nobody@example.com", "not the password")
        assert wrong.status_code == unknown.status_code == 401
        assert client.json(wrong) == client.json(unknown)

    def test_inactive_accounts_cannot_sign_in(self):
        make_user(is_active=False)
        assert ApiClient().login("owner@example.com").status_code == 401

    def test_session_key_changes_on_login(self):
        """Session fixation: an id planted before login must not survive it."""
        user = make_user()
        client = ApiClient()
        client.get("/api/auth/me")
        client.csrf_token()
        client.http.cookies.load({"sessionid": "attacker-chosen-value"})
        client.login(user.email)
        assert client.http.cookies["sessionid"].value != "attacker-chosen-value"

    def test_repeated_failures_lock_the_email_for_a_while(self):
        user = make_user()
        client = ApiClient()
        for _ in range(10):
            assert client.login(user.email, "wrong").status_code == 401
        # Even the right password is refused now.
        locked = client.login(user.email)
        assert locked.status_code == 429
        assert "Retry-After" in locked

    def test_success_resets_the_failure_count(self):
        user = make_user()
        client = ApiClient()
        for _ in range(5):
            client.login(user.email, "wrong")
        assert client.login(user.email).status_code == 200
        for _ in range(9):
            assert client.login(user.email, "wrong").status_code == 401

    def test_a_write_without_a_csrf_token_is_refused(self):
        user = make_user()
        response = ApiClient().post(
            "/api/auth/login", {"email": user.email, "password": PASSWORD}, csrf=False
        )
        assert response.status_code == 403


class TestLogout:
    def test_ends_the_session(self):
        client = signed_in(make_user())
        assert client.post("/api/auth/logout").status_code == 204
        assert client.json(client.get("/api/auth/me"))["user"] is None

    def test_requires_a_csrf_token(self):
        client = signed_in(make_user())
        assert client.post("/api/auth/logout", csrf=False).status_code == 403
        assert client.json(client.get("/api/auth/me"))["user"] is not None


def test_me_is_anonymous_by_default():
    client = ApiClient()
    assert client.json(client.get("/api/auth/me")) == {"user": None}


def test_api_responses_are_never_cacheable():
    response = ApiClient().get("/api/auth/me")
    assert response["Cache-Control"] == "no-store"
