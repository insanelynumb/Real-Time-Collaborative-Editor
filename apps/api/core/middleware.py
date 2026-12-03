from collections.abc import Callable

from django.http import HttpRequest, HttpResponseBase


class NoStoreApiMiddleware:
    """Mark every /api/ response uncacheable.

    API answers are personal (who you are, which documents you can open, a signed ticket). No
    browser cache or shared proxy should ever keep one and serve it to someone else.
    """

    def __init__(self, get_response: Callable[[HttpRequest], HttpResponseBase]) -> None:
        self.get_response = get_response

    def __call__(self, request: HttpRequest) -> HttpResponseBase:
        response = self.get_response(request)
        if request.path.startswith("/api/"):
            response["Cache-Control"] = "no-store"
        return response
