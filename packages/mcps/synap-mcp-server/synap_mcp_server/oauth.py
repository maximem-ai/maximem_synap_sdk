"""Sign-in (OAuth) on the MCP server: the resource-server half. Off unless
SYNAP_MCP_OAUTH_ENABLED=true; with it off, nothing here changes behaviour.

The authorization server is synap-cloud (issuer SYNAP_OAUTH_ISSUER). Here we only:

* answer an unauthenticated /mcp request with 401 + ``WWW-Authenticate``, which is
  what starts sign-in in Claude, ChatGPT, Cursor, n8n and Vercel Connect;
* publish RFC 9728 protected-resource metadata, as plain strings (pydantic's
  AnyHttpUrl adds a trailing slash, which breaks clients' exact-match check on
  ``resource``);
* check access-token JWTs: RS256 signature against the issuer's JWKS, ``iss``,
  ``aud`` (this server's URL) and ``exp``;
* hide the tools a token's scopes don't cover, and answer an out-of-scope call with
  403 ``insufficient_scope``.

A pasted ``synap_`` key passes through untouched, as before. In every case the
Authorization header is forwarded to synap-cloud unchanged, and the backend checks
the token again and maps it to a credential: this layer is not the only check, so
it never needs to look up a credential itself.

Settings are read from the environment on each call (not frozen in config.Settings)
so the flag can be flipped in tests without reloading every module.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from typing import Any, Optional
from urllib.parse import urlsplit

import httpx
import jwt

logger = logging.getLogger("synap-mcp.oauth")

READ = "memory:read"
WRITE = "memory:write"
SCOPES_SUPPORTED = [READ, WRITE]

# The scope each tool needs. Only log_exchange writes; there are no delete tools.
# A tool missing here (one added later and not listed) needs memory:read, so a new
# tool is never reachable with fewer rights than the read tools.
TOOL_SCOPES = {"log_exchange": WRITE}
DEFAULT_TOOL_SCOPE = READ

DEFAULT_ISSUER = "https://api.maximem.ai"
DEFAULT_RESOURCE = "https://synap-mcp.maximem.ai/mcp"

_TRUE = ("1", "true", "yes", "on")


def enabled() -> bool:
    return os.getenv("SYNAP_MCP_OAUTH_ENABLED", "false").strip().lower() in _TRUE


def issuer() -> str:
    return (os.getenv("SYNAP_OAUTH_ISSUER") or DEFAULT_ISSUER).strip().rstrip("/")


def resource() -> str:
    return (os.getenv("SYNAP_MCP_RESOURCE") or DEFAULT_RESOURCE).strip().rstrip("/")


def jwks_url() -> str:
    return os.getenv("SYNAP_OAUTH_JWKS_URL") or f"{issuer()}/.well-known/jwks.json"


def resource_metadata_url() -> str:
    """RFC 9728 path-inserted location: https://host/.well-known/oauth-protected-resource/mcp."""
    u = urlsplit(resource())
    return f"{u.scheme}://{u.netloc}/.well-known/oauth-protected-resource{u.path}"


def protected_resource_metadata() -> dict:
    return {
        "resource": resource(),
        "authorization_servers": [issuer()],
        "scopes_supported": SCOPES_SUPPORTED,
        "bearer_methods_supported": ["header"],
        "resource_name": "Maximem Synap",
        "resource_documentation": "https://docs.maximem.ai/integrations/mcp",
    }


def scope_for_tool(name: str) -> str:
    return TOOL_SCOPES.get(name, DEFAULT_TOOL_SCOPE)


def is_api_key(token: str) -> bool:
    return token.startswith("synap_")


# ── JWKS + verification ──────────────────────────────────────────────────────

_JWKS_TTL_S = 600.0       # refetch at least this often
_REFETCH_MIN_S = 60.0     # an unknown kid refetches, but not more than once a minute
_JWKS_TIMEOUT_S = 3.0     # a slow issuer must not stall every /mcp request

_jwks_lock = asyncio.Lock()
_jwks: Optional[dict] = None
_jwks_at = 0.0
# token -> (claims, exp). Saves a signature check per request for the token's life.
_verified: dict[str, tuple[dict, float]] = {}
_VERIFIED_MAX = 5000


def reset_cache() -> None:
    global _jwks, _jwks_at
    _jwks, _jwks_at = None, 0.0
    _verified.clear()


def set_jwks_for_tests(jwks: dict) -> None:
    global _jwks, _jwks_at
    _jwks, _jwks_at = jwks, time.time() + 10**9
    _verified.clear()


async def _fetch_jwks() -> dict:
    async with httpx.AsyncClient(timeout=_JWKS_TIMEOUT_S) as client:
        resp = await client.get(jwks_url())
        resp.raise_for_status()
        return resp.json()


async def _get_jwks(force: bool = False) -> dict:
    global _jwks, _jwks_at
    async with _jwks_lock:
        now = time.time()
        fresh = _jwks is not None and now - _jwks_at < _JWKS_TTL_S
        if fresh and not (force and now - _jwks_at > _REFETCH_MIN_S):
            return _jwks  # type: ignore[return-value]
        try:
            _jwks, _jwks_at = await _fetch_jwks(), now
        except Exception as exc:  # keep serving the last good set if we have one
            logger.warning("jwks fetch failed: %s", type(exc).__name__)
            if _jwks is None:
                raise
        return _jwks


async def _key_for(kid: str) -> Any:
    for refetch in (False, True):  # an unknown kid may mean the issuer rotated its key
        for k in (await _get_jwks(force=refetch)).get("keys") or []:
            if k.get("kid") == kid:
                return jwt.algorithms.RSAAlgorithm.from_jwk(json.dumps(k))
    return None


async def verify(token: str) -> Optional[dict]:
    """Claims of a valid access token for this server, else None. Never raises."""
    hit = _verified.get(token)
    if hit and hit[1] > time.time():
        return hit[0]
    try:
        header = jwt.get_unverified_header(token)
        if header.get("alg") != "RS256" or not header.get("kid"):
            logger.info("oauth reject: alg=%s kid=%s", header.get("alg"), bool(header.get("kid")))
            return None
        key = await _key_for(str(header["kid"]))
        if key is None:
            logger.info("oauth reject: unknown kid")
            return None
        claims = jwt.decode(
            token, key, algorithms=["RS256"], audience=resource(), issuer=issuer(),
            options={"require": ["exp", "iat", "iss", "aud", "sub"]}, leeway=30,
        )
    except Exception as exc:  # log the reason only, never the token
        logger.info("oauth reject: %s", type(exc).__name__)
        return None
    if len(_verified) >= _VERIFIED_MAX:
        _verified.clear()
    _verified[token] = (claims, float(claims["exp"]))
    return claims


def token_scopes(claims: dict) -> set[str]:
    return set(str(claims.get("scope") or "").split())


async def scopes_for_authorization(authorization: Optional[str]) -> Optional[set[str]]:
    """Scopes a request may use. None = unrestricted (flag off, or a synap_ key)."""
    if not enabled() or not authorization or authorization[:7].lower() != "bearer ":
        return None
    token = authorization[7:].strip()
    if is_api_key(token):
        return None
    claims = await verify(token)
    return token_scopes(claims) if claims else set()


# ── ASGI gate in front of /mcp ───────────────────────────────────────────────


def _challenge_headers(error: Optional[str] = None) -> list[tuple[bytes, bytes]]:
    parts = []
    if error:
        parts.append(f'error="{error}"')
    parts.append(f'scope="{" ".join(SCOPES_SUPPORTED)}"')
    parts.append(f'resource_metadata="{resource_metadata_url()}"')
    return [
        (b"www-authenticate", ("Bearer " + ", ".join(parts)).encode()),
        (b"content-type", b"application/json"),
        (b"cache-control", b"no-store"),
        # Browser clients (MCP Inspector) must be able to read the challenge.
        (b"access-control-allow-origin", b"*"),
        (b"access-control-expose-headers", b"WWW-Authenticate"),
    ]


async def _respond(send, status: int, headers: list, body: dict) -> None:
    data = json.dumps(body).encode()
    await send({
        "type": "http.response.start",
        "status": status,
        "headers": headers + [(b"content-length", str(len(data)).encode())],
    })
    await send({"type": "http.response.body", "body": data})


def _needed_scopes(payload: Any) -> set[str]:
    msgs = payload if isinstance(payload, list) else [payload]
    needed: set[str] = set()
    for m in msgs:
        if isinstance(m, dict) and m.get("method") == "tools/call":
            name = (m.get("params") or {}).get("name")
            if isinstance(name, str):
                needed.add(scope_for_tool(name))
    return needed


class OAuthGate:
    """ASGI middleware guarding /mcp. A no-op unless SYNAP_MCP_OAUTH_ENABLED is on."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (
            scope["type"] != "http"
            or not enabled()
            or not (scope["path"] == "/mcp" or scope["path"].startswith("/mcp/"))
            or scope["method"] == "OPTIONS"
        ):
            return await self.app(scope, receive, send)

        auth = ""
        for k, v in scope.get("headers") or []:
            if k == b"authorization":
                auth = v.decode("latin-1")
                break
        token = auth[7:].strip() if auth[:7].lower() == "bearer " else ""
        if not token:
            logger.info("oauth challenge: no bearer token (%s %s)", scope["method"], scope["path"])
            return await _respond(send, 401, _challenge_headers(), {
                "error": "unauthorized",
                "error_description": "Sign in to Maximem Synap, or send Authorization: Bearer <Synap API key>.",
            })
        if is_api_key(token):
            return await self.app(scope, receive, send)  # synap_ key: today's path
        claims = await verify(token)
        if claims is None:
            return await _respond(send, 401, _challenge_headers("invalid_token"), {
                "error": "invalid_token",
                "error_description": "The access token is invalid or expired.",
            })

        if scope["method"] != "POST":
            return await self.app(scope, receive, send)

        # Read the JSON-RPC body to see which tools it calls, then replay it downstream.
        body, more = b"", True
        while more:
            msg = await receive()
            if msg["type"] == "http.disconnect":
                return
            body += msg.get("body", b"")
            more = msg.get("more_body", False)
        try:
            needed = _needed_scopes(json.loads(body or b"null"))
        except ValueError:
            needed = set()  # malformed JSON: let the MCP transport answer it
        missing = needed - token_scopes(claims)
        if missing:
            return await _respond(send, 403, _challenge_headers("insufficient_scope"), {
                "error": "insufficient_scope",
                "error_description": f"This sign-in lacks: {' '.join(sorted(missing))}. Sign in again and approve it.",
            })

        replayed = False

        async def replay():
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        return await self.app(scope, replay, send)
