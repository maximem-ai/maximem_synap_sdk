"""FastMCP application — the uvicorn entrypoint (`synap_mcp_server.server:app`).

Builds a stateless Streamable HTTP MCP server mounted at /mcp, wraps it with middleware
that lifts the Bearer token off each request into a ContextVar, and exposes /health.
Stateless mode keeps the server safe for many concurrent no-code clients.
"""

import logging

from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.middleware.cors import CORSMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, PlainTextResponse

from . import __version__, oauth, tools
from .config import settings
from .context import CUSTOMER_ID_HEADER, USER_ID_HEADER, set_pinned_identity, set_token

logging.basicConfig(level=settings.log_level.upper())
logger = logging.getLogger("synap-mcp")

mcp = FastMCP(
    "synap",
    instructions=(
        "Synap memory tools. Forward every user message to log_exchange so it can be "
        "remembered, and call recall_context before replying to use what is already "
        "known. Identifiers: pass the end-user's stable id as user_id on both tools. "
        "customer_id is B2B ONLY: it is required on an instance with "
        "user_context_isolation=strict, and refused with HTTP 400 on one with "
        "user_context_isolation=equals_customer (B2C), where user_id is the whole "
        "identity and no customer scope exists. If the mode is unknown, send user_id "
        "alone; GET /api/v1/auth/whoami reports it."
    ),
    stateless_http=True,
    # DNS-rebinding protection restricts which Host/Origin headers the transport will
    # answer, blocking a malicious page from rebinding a victim's browser onto this
    # public endpoint. It's enabled with an explicit allowlist (settings.allowed_hosts
    # = the public proxied Host; allowed_origins = the dashboard CORS list). Because the
    # endpoint sits behind Cloudflare -> nginx, the proxy must forward a Host that is on
    # the allowlist; if that can't be arranged, MCP_DNS_REBINDING_PROTECTION=false
    # restores the prior permissive behavior without a code change.
    transport_security=TransportSecuritySettings(
        enable_dns_rebinding_protection=settings.dns_rebinding_protection,
        allowed_hosts=list(settings.allowed_hosts),
        allowed_origins=list(settings.cors_allow_origins),
    ),
)
# FastMCP builds the low-level server without a version, and that server falls back to
# reporting the installed `mcp` library's version in the initialize handshake — which
# contradicts the version published for this server to the MCP registry. FastMCP takes no
# `version` argument, so set it on the wrapped server directly.
mcp._mcp_server.version = __version__
tools.register(mcp)
if settings.knowledge_query:
    tools.register_knowledge(mcp)
if settings.docs_navigation:
    tools.register_navigation(mcp)


# Sign-in (SYNAP_MCP_OAUTH_ENABLED, see oauth.py): tools/list leaves out the tools a
# signed-in token's scopes don't cover. A synap_ key, or the flag off, sees them all.
_list_all_tools = mcp.list_tools


async def _list_tools_for_token():
    tools_ = await _list_all_tools()
    try:
        auth = mcp.get_context().request_context.request.headers.get("authorization")
    except Exception:  # no HTTP request in scope (direct calls, tests)
        return tools_
    allowed = await oauth.scopes_for_authorization(auth)
    if allowed is None:
        return tools_
    return [t for t in tools_ if oauth.scope_for_tool(t.name) in allowed]


mcp._mcp_server.list_tools()(_list_tools_for_token)

# Streamable HTTP Starlette app; the MCP endpoint is mounted at /mcp.
app = mcp.streamable_http_app()

# Innermost of the three middlewares: it runs after CORS (so a browser preflight is
# answered first) and, for a request it lets through, before the token is captured.
# A no-op while SYNAP_MCP_OAUTH_ENABLED is off.
app.add_middleware(oauth.OAuthGate)


class BearerCaptureMiddleware(BaseHTTPMiddleware):
    """Capture `Authorization: Bearer <token>` into the per-request ContextVar.

    The token is never stored beyond the request scope; downstream the REST client
    forwards it verbatim to synap-cloud, which owns validation.
    """

    async def dispatch(self, request: Request, call_next):
        auth = request.headers.get("authorization", "")
        token = auth[7:].strip() if auth[:7].lower() == "bearer " else None
        set_token(token)
        # An absent header stays None; a present but empty one stays "" so the tool
        # can refuse it instead of letting the model's id win.
        user_header = request.headers.get(USER_ID_HEADER)
        customer_header = request.headers.get(CUSTOMER_ID_HEADER)
        set_pinned_identity(
            None if user_header is None else user_header.strip(),
            None if customer_header is None else customer_header.strip(),
        )
        return await call_next(request)


app.add_middleware(BearerCaptureMiddleware)

# Allow the dashboard's in-app "Test my memory" (a browser → MCP call) cross-origin.
# Added last so it's the outermost layer and answers CORS preflight first.
# Server-to-server callers (Gumloop/n8n) don't send Origin and are unaffected.
app.add_middleware(
    CORSMiddleware,
    allow_origins=list(settings.cors_allow_origins),
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
    allow_credentials=False,
)


async def _health(_request: Request) -> JSONResponse:
    return JSONResponse(
        {"status": "ok", "service": "synap-mcp", "environment": settings.environment}
    )


app.add_route("/health", _health, methods=["GET"])


async def _protected_resource_metadata(_request: Request):
    """RFC 9728 metadata, at the path-inserted and root locations clients try.

    Plain Starlette routes, outside the /mcp transport, so the DNS-rebinding check
    (which guards only the MCP endpoint) and the OAuth gate never apply: discovery
    must work before a client holds any token. 404 while sign-in is off, exactly as
    before the route existed.
    """
    if not oauth.enabled():
        return PlainTextResponse("Not Found", status_code=404)
    return JSONResponse(
        oauth.protected_resource_metadata(),
        headers={"Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300"},
    )


app.add_route("/.well-known/oauth-protected-resource/mcp", _protected_resource_metadata, methods=["GET"])
app.add_route("/.well-known/oauth-protected-resource", _protected_resource_metadata, methods=["GET"])


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=settings.port, timeout_keep_alive=75)
