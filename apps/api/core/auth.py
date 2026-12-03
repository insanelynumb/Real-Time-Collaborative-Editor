from django.contrib.auth.models import AbstractBaseUser, AnonymousUser
from django.http import HttpRequest
from ninja.utils import check_csrf

from accounts.models import User

from .errors import ApiError

_SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


def session_auth(request: HttpRequest) -> AbstractBaseUser | AnonymousUser:
    """The one authentication step for the whole API.

    It identifies the caller from the session cookie and, for every request that is not a plain
    read, requires a valid CSRF token EVEN IF THE CALLER IS ANONYMOUS. That covers login,
    registration and ticket requests too, so there is no mutation path an attacker's web page
    can trigger from a victim's browser.

    It never refuses an anonymous caller by itself; endpoints that need an account call
    `require_user`. (Some, like opening a link-shared document, are legitimately anonymous.)
    """
    if request.method not in _SAFE_METHODS and check_csrf(request) is not None:
        raise ApiError(403, "csrf_failed", "Your session could not be verified. Reload the page.")
    return request.user


def require_user(request: HttpRequest) -> User:
    user = request.user
    if not isinstance(user, User) or not user.is_authenticated:
        raise ApiError(401, "login_required", "You need to sign in.")
    return user


def optional_user(request: HttpRequest) -> User | None:
    user = request.user
    return user if isinstance(user, User) and user.is_authenticated else None
