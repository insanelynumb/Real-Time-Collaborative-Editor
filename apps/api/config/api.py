"""The public HTTP API: one NinjaAPI mounted at /api/."""

from django.conf import settings
from ninja import NinjaAPI

from accounts.api import router as accounts_router
from core.auth import session_auth
from core.errors import install_error_handlers
from documents.api import router as documents_router

api = NinjaAPI(
    title="Collab API",
    version="1",
    auth=session_auth,
    docs_url="/docs" if settings.API_DOCS_ENABLED else None,
    openapi_url="/openapi.json" if settings.API_DOCS_ENABLED else None,
)
install_error_handlers(api)
api.add_router("/auth", accounts_router)
api.add_router("/documents", documents_router)
