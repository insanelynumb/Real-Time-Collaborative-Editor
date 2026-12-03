from django.conf import settings
from django.contrib.auth import authenticate, login, logout
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError as DjangoValidationError
from django.core.validators import validate_email
from django.db import IntegrityError
from django.http import HttpRequest
from django.middleware.csrf import get_token
from ninja import Router, Status

from core.auth import optional_user
from core.errors import ApiError
from core.network import client_ip
from core.ratelimit import RateLimit

from .models import User, normalize_email
from .schemas import LoginIn, MeOut, RegisterIn, UserOut

router = Router(tags=["auth"])

# Brute-force protection, in two layers:
#  - per IP: slows anyone hammering from one place, whichever accounts they try;
#  - per email, counting only FAILURES: slows a distributed guess at one account. The price is
#    that someone can lock an account for 15 minutes by failing on purpose; that is far cheaper
#    than letting passwords be guessed.
LOGIN_PER_IP = RateLimit("login-ip", limit=30, window_seconds=600)
LOGIN_FAILURES_PER_EMAIL = RateLimit("login-fail-email", limit=10, window_seconds=900)
REGISTER_PER_IP = RateLimit("register-ip", limit=10, window_seconds=3600)


@router.get("/csrf", response={204: None})
def csrf(request: HttpRequest) -> Status[None]:
    """Hands the browser a CSRF cookie. Call once before the first write."""
    get_token(request)
    return Status(204, None)


@router.get("/me", response=MeOut)
def me(request: HttpRequest) -> dict[str, User | None]:
    return {"user": optional_user(request)}


@router.post("/register", response={201: UserOut})
def register(request: HttpRequest, payload: RegisterIn) -> Status[User]:
    if not settings.REGISTRATION_OPEN:
        raise ApiError(403, "registration_closed", "Registration is closed.")
    REGISTER_PER_IP.consume(client_ip(request))

    email = normalize_email(payload.email)
    display_name = payload.display_name.strip()

    fields: dict[str, list[str]] = {}
    try:
        validate_email(email)
    except DjangoValidationError:
        fields["email"] = ["Enter a valid email address."]
    if not display_name:
        fields["display_name"] = ["Enter a name."]
    if fields:
        raise ApiError(422, "validation_error", "Please fix the highlighted fields.", fields=fields)

    if User.objects.filter(email=email).exists():
        raise ApiError(409, "email_taken", "An account with that email already exists.")

    try:
        validate_password(payload.password, User(email=email, display_name=display_name))
    except DjangoValidationError as exc:
        raise ApiError(
            422,
            "weak_password",
            "Please choose a stronger password.",
            fields={"password": list(exc.messages)},
        ) from exc

    try:
        user = User.objects.create_user(email, payload.password, display_name=display_name)
    except IntegrityError as exc:  # two registrations for one email raced
        raise ApiError(409, "email_taken", "An account with that email already exists.") from exc

    login(request, user)  # also rotates the session key, so a pre-login session id is useless
    return Status(201, user)


@router.post("/login", response=UserOut)
def login_view(request: HttpRequest, payload: LoginIn) -> User:
    LOGIN_PER_IP.consume(client_ip(request))
    email = normalize_email(payload.email)
    LOGIN_FAILURES_PER_EMAIL.check(email)

    user = authenticate(request, email=email, password=payload.password)
    if not isinstance(user, User):
        LOGIN_FAILURES_PER_EMAIL.record(email)
        # One message for "no such account" and "wrong password": never reveal which.
        raise ApiError(401, "invalid_credentials", "That email and password do not match.")

    LOGIN_FAILURES_PER_EMAIL.reset(email)
    login(request, user)
    return user


@router.post("/logout", response={204: None})
def logout_view(request: HttpRequest) -> Status[None]:
    logout(request)
    return Status(204, None)
