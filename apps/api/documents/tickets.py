"""Signed WebSocket tickets.

A ticket is a short-lived JWT that says "this person may open THIS document with THIS role".
Django mints it; the sync service verifies it with the public key from `/.well-known/jwks.json`.
The sync service therefore can verify tickets but can never forge one (ADR 0003, ADR 0008).

Algorithm: EdDSA (Ed25519). Small keys and signatures, fast, and no parameters to get wrong.
The sync service accepts ONLY this algorithm, so "alg: none" and HMAC-confusion attacks
do not apply.
"""

import base64
import hashlib
import json
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from typing import Any

import jwt
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from django.conf import settings

from .permissions import Role

ALGORITHM = "EdDSA"
SEED_BYTES = 32


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def jwk_thumbprint(public_x: str) -> str:
    """RFC 7638 thumbprint: a stable id for a public key, used as the JWT `kid`."""
    canonical = json.dumps(
        {"crv": "Ed25519", "kty": "OKP", "x": public_x}, separators=(",", ":"), sort_keys=True
    )
    return b64url_encode(hashlib.sha256(canonical.encode("ascii")).digest())


def public_jwk(public_x: str) -> dict[str, str]:
    return {
        "kty": "OKP",
        "crv": "Ed25519",
        "x": public_x,
        "kid": jwk_thumbprint(public_x),
        "use": "sig",
        "alg": ALGORITHM,
    }


@dataclass(frozen=True)
class SigningKey:
    private_key: Ed25519PrivateKey
    public_x: str

    @property
    def kid(self) -> str:
        return jwk_thumbprint(self.public_x)


def validate_public_x(public_x: str) -> None:
    if len(b64url_decode(public_x)) != SEED_BYTES:
        raise ValueError("an Ed25519 public key is exactly 32 bytes")


@lru_cache(maxsize=4)
def _key_for_seed(seed: str) -> SigningKey:
    raw = b64url_decode(seed)
    if len(raw) != SEED_BYTES:
        raise ValueError(f"TICKET_SIGNING_SEED must decode to exactly {SEED_BYTES} bytes")
    private_key = Ed25519PrivateKey.from_private_bytes(raw)
    public_bytes = private_key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    return SigningKey(private_key=private_key, public_x=b64url_encode(public_bytes))


def current_signing_key() -> SigningKey:
    return _key_for_seed(settings.TICKET_SIGNING_SEED)


def jwks() -> dict[str, Any]:
    """The public keys the sync service may use: the current one, plus recently retired ones.

    Retired keys stay published for a while after a rotation so tickets minted just before it
    (they live 60 seconds) still verify.
    """
    keys = [public_jwk(current_signing_key().public_x)]
    for retired in settings.TICKET_RETIRED_PUBLIC_KEYS:
        if retired != current_signing_key().public_x:
            keys.append(public_jwk(retired))
    return {"keys": keys}


@dataclass(frozen=True)
class Ticket:
    token: str
    expires_at: datetime


def mint_ticket(
    *,
    subject: str,
    name: str,
    document_id: uuid.UUID,
    role: Role,
    now: datetime | None = None,
) -> Ticket:
    issued_at = (now or datetime.now(UTC)).replace(microsecond=0)
    expires_at = issued_at + timedelta(seconds=settings.TICKET_TTL_SECONDS)
    claims = {
        "iss": settings.TICKET_ISSUER,
        "aud": settings.TICKET_AUDIENCE,
        "sub": subject,
        "name": name,
        "doc": str(document_id),
        "role": role.value,
        "iat": int(issued_at.timestamp()),
        "exp": int(expires_at.timestamp()),
        "jti": uuid.uuid4().hex,
    }
    key = current_signing_key()
    token = jwt.encode(claims, key.private_key, algorithm=ALGORITHM, headers={"kid": key.kid})
    return Ticket(token=token, expires_at=expires_at)
