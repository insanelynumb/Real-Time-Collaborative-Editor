from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from django.db import OperationalError

from config import health


def test_healthz_is_ok_and_never_cached(client):
    response = client.get("/healthz")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}
    assert "no-cache" in response["Cache-Control"]


def test_healthz_rejects_unsafe_methods(client):
    assert client.post("/healthz").status_code == 405


@pytest.mark.django_db
def test_readyz_is_ok_when_dependencies_are_up(client):
    response = client.get("/readyz")

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "checks": {"database": "ok", "cache": "ok"}}


def test_readyz_reports_unavailable_when_database_is_down(client, monkeypatch):
    def boom():
        raise OperationalError("connection refused")

    monkeypatch.setattr(health, "connection", SimpleNamespace(cursor=boom))

    response = client.get("/readyz")

    assert response.status_code == 503
    assert response.json()["checks"]["database"] == "fail"
    assert response.json()["checks"]["cache"] == "ok"


@pytest.mark.django_db
def test_readyz_reports_unavailable_when_cache_is_down(client, monkeypatch):
    monkeypatch.setattr(health, "cache", Mock(set=Mock(side_effect=ConnectionError("redis down"))))

    response = client.get("/readyz")

    assert response.status_code == 503
    assert response.json()["checks"] == {"database": "ok", "cache": "fail"}


def test_readyz_does_not_leak_error_details(client, monkeypatch):
    def boom():
        raise OperationalError("password authentication failed for user collab")

    monkeypatch.setattr(health, "connection", SimpleNamespace(cursor=boom))

    assert "password" not in client.get("/readyz").content.decode()
