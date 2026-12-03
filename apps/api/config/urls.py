"""URL configuration for the collab-editor API."""

from django.contrib import admin
from django.urls import path

from . import health, jwks
from .api import api

urlpatterns = [
    path("healthz", health.healthz, name="healthz"),
    path("readyz", health.readyz, name="readyz"),
    path(".well-known/jwks.json", jwks.jwks_view, name="jwks"),
    path("api/", api.urls),
    path("admin/", admin.site.urls),
]
