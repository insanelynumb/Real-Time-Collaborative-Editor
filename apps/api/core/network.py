import ipaddress

from django.conf import settings
from django.http import HttpRequest


def client_ip(request: HttpRequest) -> str:
    """The address of the person who made this request.

    `X-Forwarded-For` is just a header: anyone can send one. It may only be believed for the
    hops our OWN proxies added. `TRUSTED_PROXY_COUNT` is how many of those there are (0 when
    clients connect directly), and we read that many entries from the RIGHT of the header: the
    right-most entry was appended by the proxy closest to us and cannot be forged by the client.
    Anything unparseable falls back to the socket address.
    """
    remote = str(request.META.get("REMOTE_ADDR", "")) or "unknown"
    hops = settings.TRUSTED_PROXY_COUNT
    if hops <= 0:
        return remote

    forwarded = request.META.get("HTTP_X_FORWARDED_FOR", "")
    parts = [part.strip() for part in str(forwarded).split(",") if part.strip()]
    index = len(parts) - hops
    if index < 0:
        return remote
    try:
        return str(ipaddress.ip_address(parts[index]))
    except ValueError:
        return remote
