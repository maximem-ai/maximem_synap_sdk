"""Mapping a Hermes person and chat onto Synap's user id and customer id.

Rules (identity contract):

* User: ``user_id_template`` (default ``{platform}:{user_id}``, e.g. ``telegram:12345``).
  ``SYNAP_USER_ID`` overrides it for CLI or single-user setups. No user means no
  memory for that turn; there is never a shared default user.
* Customer, only on company (``strict``) accounts, from ``customer_id_source``:
  ``static`` (``SYNAP_CUSTOMER_ID`` / ``customer_id``), ``chat`` (``{platform}:{chat_id}``,
  so a group or workspace is the customer) or ``none`` (refused on strict accounts).
* Individual-user (``equals_customer``) accounts never send a customer id; a
  configured one is dropped with one warning.
"""

from __future__ import annotations

import string
from dataclasses import dataclass
from typing import Any, Mapping, Optional

STRICT = "strict"
EQUALS_CUSTOMER = "equals_customer"


class IdentityConfigError(RuntimeError):
    """The configuration cannot produce the ids this account needs (raised at startup)."""


class _Fields(dict):
    def __missing__(self, key: str) -> str:  # unknown placeholder -> empty, caught below
        return ""


def _clean(value: Any) -> str:
    return "" if value is None else str(value).strip()


def format_user_id(template: str, *, platform: Any, user_id: Any, chat_id: Any = None) -> Optional[str]:
    """Apply ``template``; ``None`` when the host gave no user (or the template needs a missing field)."""
    uid = _clean(user_id)
    if not uid:
        return None
    fields = _Fields(platform=_clean(platform) or "hermes", user_id=uid, chat_id=_clean(chat_id))
    try:
        used = {name for _, name, _, _ in string.Formatter().parse(template) if name}
    except ValueError:
        return None
    if any(not fields.get(name) for name in used):
        return None
    try:
        out = template.format_map(fields).strip()
    except (ValueError, KeyError, IndexError):
        return None
    return out or None


@dataclass(frozen=True)
class CustomerPlan:
    """What the customer id is for this session, decided once per process."""

    customer_id: Optional[str]
    dropped_reason: str = ""  # set when a configured customer id was dropped (B2C)


def resolve_customer(
    *, mode: Optional[str], source: str, static_id: str, platform: Any, chat_id: Any,
) -> CustomerPlan:
    """The customer id to send, or raise ``IdentityConfigError`` for a strict account
    whose configuration cannot give one (naming the config key)."""
    source = (source or "none").lower()
    configured: Optional[str] = None
    if source == "static":
        configured = _clean(static_id) or None
    elif source == "chat":
        cid = _clean(chat_id)
        configured = f"{_clean(platform) or 'hermes'}:{cid}" if cid else None

    if mode == EQUALS_CUSTOMER:
        if configured or _clean(static_id):
            return CustomerPlan(None, "this Synap account is an individual-user account "
                                      "(user_context_isolation=equals_customer), so the configured "
                                      "customer id is not sent")
        return CustomerPlan(None)

    if mode == STRICT:
        if source == "none":
            raise IdentityConfigError(
                "this Synap account is a company account (user_context_isolation=strict) and needs a "
                "customer id: set customer_id_source to 'static' (with SYNAP_CUSTOMER_ID) or 'chat'")
        if source == "static" and not configured:
            raise IdentityConfigError(
                "customer_id_source is 'static' but SYNAP_CUSTOMER_ID (or customer_id) is not set")
        if source == "chat" and not configured:
            raise IdentityConfigError(
                "customer_id_source is 'chat' but this session has no chat_id (CLI sessions have none); "
                "use customer_id_source 'static' with SYNAP_CUSTOMER_ID here")
        return CustomerPlan(configured)

    # Mode unknown (account did not report it): send what is configured; the server decides.
    return CustomerPlan(configured)


def session_fields(kwargs: Mapping[str, Any]) -> dict:
    """The identity fields Hermes passes to ``initialize``."""
    return {
        "platform": _clean(kwargs.get("platform")),
        "user_id": _clean(kwargs.get("user_id")),
        "chat_id": _clean(kwargs.get("chat_id")),
        "gateway_session_key": _clean(kwargs.get("gateway_session_key")),
        "agent_context": _clean(kwargs.get("agent_context")) or "primary",
    }


__all__ = [
    "EQUALS_CUSTOMER", "STRICT", "CustomerPlan", "IdentityConfigError",
    "format_user_id", "resolve_customer", "session_fields",
]
