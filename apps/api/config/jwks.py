from django.http import HttpRequest, JsonResponse
from django.views.decorators.http import require_safe

from documents.tickets import jwks


@require_safe
def jwks_view(request: HttpRequest) -> JsonResponse:
    """The public keys that verify tickets. Public by design; safe to cache briefly.

    The sync service caches this too and re-fetches when it meets an unknown key id, so a key
    rotation needs no coordination beyond publishing the new key here.
    """
    response = JsonResponse(jwks())
    response["Cache-Control"] = "public, max-age=300"
    return response
