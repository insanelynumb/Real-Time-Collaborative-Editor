"""
URL configuration for the collab-editor API.

Order matters: the legacy `documents` app registers a catch-all `<str:group_name>/`
route, so every specific route must be declared before it.
"""

from django.contrib import admin
from django.urls import include, path

from . import health

urlpatterns = [
    path("healthz", health.healthz, name="healthz"),
    path("readyz", health.readyz, name="readyz"),
    path("admin/", admin.site.urls),
    path("", include("documents.urls")),
]
