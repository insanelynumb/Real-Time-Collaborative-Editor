from django.http import HttpRequest, JsonResponse
from ninja import NinjaAPI
from ninja.errors import AuthenticationError, HttpError, ValidationError


class ApiError(Exception):
    """An expected failure with a stable machine-readable `code`.

    The web app switches on `code` (never on the human text), so wording can change freely.
    """

    def __init__(
        self,
        status: int,
        code: str,
        detail: str,
        *,
        fields: dict[str, list[str]] | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(detail)
        self.status = status
        self.code = code
        self.detail = detail
        self.fields = fields
        self.headers = headers or {}


def _response(
    status: int,
    code: str,
    detail: str,
    fields: dict[str, list[str]] | None = None,
    headers: dict[str, str] | None = None,
) -> JsonResponse:
    body: dict[str, object] = {"code": code, "detail": detail}
    if fields:
        body["fields"] = fields
    response = JsonResponse(body, status=status)
    for name, value in (headers or {}).items():
        response[name] = value
    # Error bodies can name accounts and documents; never let a shared cache keep them.
    response["Cache-Control"] = "no-store"
    return response


_STATUS_CODES = {
    400: "bad_request",
    401: "login_required",
    403: "forbidden",
    404: "not_found",
    405: "method_not_allowed",
    409: "conflict",
    429: "rate_limited",
}


def install_error_handlers(api: NinjaAPI) -> None:
    @api.exception_handler(ApiError)
    def _api_error(request: HttpRequest, exc: ApiError) -> JsonResponse:
        return _response(exc.status, exc.code, exc.detail, exc.fields, exc.headers)

    @api.exception_handler(ValidationError)
    def _validation(request: HttpRequest, exc: ValidationError) -> JsonResponse:
        fields: dict[str, list[str]] = {}
        for error in exc.errors:
            location = [str(part) for part in error.get("loc", ())]
            name = location[-1] if location else "body"
            fields.setdefault(name, []).append(str(error.get("msg", "invalid")))
        return _response(422, "validation_error", "The request was not valid.", fields)

    @api.exception_handler(AuthenticationError)
    def _unauthenticated(request: HttpRequest, exc: AuthenticationError) -> JsonResponse:
        return _response(401, "login_required", "You need to sign in.")

    @api.exception_handler(HttpError)
    def _http_error(request: HttpRequest, exc: HttpError) -> JsonResponse:
        code = _STATUS_CODES.get(exc.status_code, "error")
        return _response(exc.status_code, code, str(exc.message))
