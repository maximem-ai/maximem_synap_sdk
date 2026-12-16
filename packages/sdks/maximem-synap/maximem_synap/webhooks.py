"""Verify a memory status webhook delivery.

``X-Synap-Timestamp`` is unix seconds. ``X-Synap-Signature`` holds one or more
comma-separated ``v1=<hex>`` values (two while a rotated secret still signs),
each the HMAC-SHA256 of ``timestamp + "." + body``, keyed with the whole signing
secret including its ``whsec_`` prefix.

Mirrored by the JS SDK's ``src/webhooks.ts``; both assert against
``CONTRACT/conformance/webhook_signature.json``.
"""

import hashlib
import hmac
import re
import time
from typing import Any, Mapping, Optional, Union

from .models.errors import InvalidInputError

_SIGNATURE_HEADER = "x-synap-signature"
_TIMESTAMP_HEADER = "x-synap-timestamp"
_UNIX_SECONDS = re.compile(r"[0-9]{1,15}")


def _header(headers: Optional[Mapping[str, Any]], name: str) -> Optional[str]:
    if headers is None:
        return None
    values = [str(v) for k, v in headers.items() if str(k).lower() == name]
    return ",".join(values) if values else None


def verify_webhook_signature(
    *,
    body: bytes,
    secret: str,
    headers: Optional[Mapping[str, Any]] = None,
    signature: Optional[str] = None,
    timestamp: Optional[Union[str, int]] = None,
    tolerance_seconds: float = 300,
) -> bool:
    """Whether a webhook request was signed by Synap with this secret, recently.

    Args:
        body: The request body exactly as received, before any JSON parsing.
        secret: The instance's signing secret (``whsec_...``).
        headers: The request headers. Names are matched ignoring case.
        signature: The ``X-Synap-Signature`` value, instead of ``headers``.
        timestamp: The ``X-Synap-Timestamp`` value, instead of ``headers``.
        tolerance_seconds: How far the timestamp may be from now.

    Returns:
        True when a signature matches and the timestamp is within tolerance.
        False otherwise, including when either value is missing.

    Raises:
        InvalidInputError: ``body`` is not bytes, ``secret`` is empty, or
            ``tolerance_seconds`` is negative.
    """
    if not isinstance(body, (bytes, bytearray, memoryview)):
        raise InvalidInputError("body must be the raw request body as bytes")
    if not isinstance(secret, str) or not secret:
        raise InvalidInputError("secret must be a non-empty string")
    if not tolerance_seconds >= 0:
        raise InvalidInputError("tolerance_seconds must be zero or greater")

    if signature is None:
        signature = _header(headers, _SIGNATURE_HEADER)
    if timestamp is None:
        timestamp = _header(headers, _TIMESTAMP_HEADER)
    if signature is None or timestamp is None:
        return False
    timestamp = str(timestamp)
    if not _UNIX_SECONDS.fullmatch(timestamp):
        return False
    if abs(time.time() - int(timestamp)) > tolerance_seconds:
        return False

    signed = timestamp.encode("ascii") + b"." + bytes(body)
    expected = (
        "v1=" + hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).hexdigest()
    ).encode("ascii")
    matched = False
    for value in signature.split(","):
        matched |= hmac.compare_digest(value.strip().encode("utf-8", "replace"), expected)
    return matched
