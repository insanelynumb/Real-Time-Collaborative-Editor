"""Django system checks for the ticket configuration, so a bad key fails `manage.py check`
(and therefore CI and the deploy checklist) instead of failing at the first login."""

from typing import Any

from django.conf import settings
from django.core.checks import Error, register

from . import tickets


@register()
def check_ticket_settings(app_configs: Any, **kwargs: Any) -> list[Error]:
    errors: list[Error] = []

    try:
        tickets.current_signing_key()
    except Exception as exc:
        errors.append(
            Error(
                f"TICKET_SIGNING_SEED is not usable: {exc}",
                hint='Generate one with: python3 -c "import base64,secrets;'
                "print(base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b'=').decode())\"",
                id="documents.E001",
            )
        )

    for retired in settings.TICKET_RETIRED_PUBLIC_KEYS:
        try:
            tickets.validate_public_x(retired)
        except Exception as exc:
            errors.append(
                Error(
                    f"TICKET_RETIRED_PUBLIC_KEYS contains an invalid key: {exc}",
                    id="documents.E002",
                )
            )

    if not 10 <= settings.TICKET_TTL_SECONDS <= 300:
        errors.append(
            Error(
                "TICKET_TTL_SECONDS must be between 10 and 300 seconds.",
                hint="A ticket is only used to open a connection; keep it short-lived.",
                id="documents.E003",
            )
        )

    return errors
