"""Helpers for API tests: a client that behaves like the real browser app."""

import json
from typing import Any

from django.test import Client

from accounts.models import User

PASSWORD = "correct horse battery staple"

# Django's test client returns its own response subclass that the type stubs do not unify with
# HttpResponse; the tests only use the common surface, so keep the alias loose.
type Response = Any


class ApiClient:
    """A browser-like client: keeps cookies, and ENFORCES CSRF exactly as production does.

    Plain `django.test.Client` skips CSRF checks, which would let tests pass while the real
    app is broken, so checks are turned on and every write sends the token like our web app.
    """

    def __init__(self) -> None:
        self.http = Client(enforce_csrf_checks=True)

    def csrf_token(self) -> str:
        self.http.get("/api/auth/csrf")
        return self.http.cookies["csrftoken"].value

    def get(self, path: str) -> Response:
        return self.http.get(path)

    def send(
        self,
        method: str,
        path: str,
        data: dict[str, Any] | None = None,
        *,
        csrf: bool = True,
    ) -> Response:
        headers = {"X-CSRFToken": self.csrf_token()} if csrf else {}
        body = json.dumps(data) if data is not None else ""
        return self.http.generic(
            method, path, body, content_type="application/json", headers=headers
        )

    def post(self, path: str, data: dict[str, Any] | None = None, *, csrf: bool = True) -> Response:
        return self.send("POST", path, data if data is not None else {}, csrf=csrf)

    def patch(self, path: str, data: dict[str, Any], *, csrf: bool = True) -> Response:
        return self.send("PATCH", path, data, csrf=csrf)

    def delete(self, path: str, *, csrf: bool = True) -> Response:
        return self.send("DELETE", path, None, csrf=csrf)

    def login(self, email: str, password: str = PASSWORD) -> Response:
        return self.post("/api/auth/login", {"email": email, "password": password})

    def json(self, response: Response) -> Any:
        return json.loads(response.content)


def make_user(email: str = "owner@example.com", name: str = "Olive Owner", **extra: Any) -> User:
    return User.objects.create_user(email, PASSWORD, display_name=name, **extra)


def signed_in(user: User) -> ApiClient:
    client = ApiClient()
    response = client.login(user.email)
    assert response.status_code == 200, response.content
    return client
