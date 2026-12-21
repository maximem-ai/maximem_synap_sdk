"""Per-request Bearer token, carried via a ContextVar.

The token differs on every request and must never be stored on the server. The HTTP
middleware (server.py) stashes it here at the start of each request; the REST client
(client.py) reads it when building outbound calls. ContextVar keeps it isolated across
concurrent async tasks, so two simultaneous requests with different keys never collide.
"""

from contextvars import ContextVar
from typing import Optional

_current_token: ContextVar[Optional[str]] = ContextVar("synap_bearer_token", default=None)


def set_token(token: Optional[str]) -> None:
    _current_token.set(token)


def get_token() -> Optional[str]:
    return _current_token.get()


class MissingTokenError(Exception):
    """Raised when a tool runs without a forwarded Bearer token."""


# Identity pinned by the caller's platform, per request. A voice platform such as
# Vapi can send the caller's number in a header on every tool call; when it does,
# that value wins over whatever user_id the model put in the arguments, so a caller
# can't talk the agent into reading someone else's memory.
USER_ID_HEADER = "x-synap-user-id"
CUSTOMER_ID_HEADER = "x-synap-customer-id"

_pinned: ContextVar[tuple[Optional[str], Optional[str]]] = ContextVar(
    "synap_pinned_identity", default=(None, None)
)


def set_pinned_identity(user_id: Optional[str], customer_id: Optional[str]) -> None:
    # None means the header was absent. An empty string means it was present but
    # empty, which tools refuse rather than treat as absent.
    _pinned.set((user_id, customer_id))


def get_pinned_identity() -> tuple[Optional[str], Optional[str]]:
    return _pinned.get()


class UnfilledIdentityHeaderError(Exception):
    """An identity header arrived as a template, e.g. `{{customer.number}}`, or empty.

    Platforms send the variable text as written when the variable has no value for
    the call. Refusing is safer than falling back to the model's argument.
    """
