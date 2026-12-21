"""X-Synap-User-Id / X-Synap-Customer-Id pin identity over the model's arguments.

Voice platforms (Vapi, ElevenLabs) can put the caller's number in a header on every
tool call. When they do, a caller can't talk the agent into another user's memory.
"""

import json

import httpx
import pytest
import respx
from starlette.requests import Request
from starlette.responses import PlainTextResponse

from synap_mcp_server.context import get_pinned_identity, set_pinned_identity
from synap_mcp_server.server import BearerCaptureMiddleware, mcp
from tests.conftest import API_BASE, B2B, mock_whoami
from tests.test_navigation_tools import KEY, build
from tests.test_protocol import _text

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def _reset_pins():
    set_pinned_identity(None, None)
    yield
    set_pinned_identity(None, None)


@respx.mock
async def test_header_user_id_wins_over_the_model_argument(with_token):
    route = respx.post(f"{API_BASE}/v1/context/user/fetch").mock(
        return_value=httpx.Response(200, json={"context": {}})
    )
    set_pinned_identity("+14155550123", None)
    await mcp.call_tool("recall_context", {"query": "x", "user_id": "someone-else"})
    assert json.loads(route.calls.last.request.read())["user_id"] == "+14155550123"


@respx.mock
async def test_header_applies_when_the_model_sends_no_id(with_token):
    route = respx.post(f"{API_BASE}/api/v1/memories/create").mock(
        return_value=httpx.Response(200, json={"ingestion_id": "ing_1", "status": "completed"})
    )
    respx.post(f"{API_BASE}/v1/events/batch").mock(return_value=httpx.Response(200, json={}))
    set_pinned_identity("+14155550123", None)
    await mcp.call_tool("log_exchange", {"user_message": "hi"})
    assert json.loads(route.calls.last.request.read())["user_id"] == "+14155550123"


@respx.mock
async def test_both_headers_pin_b2b_identity(with_token):
    mock_whoami(B2B)
    route = respx.post(f"{API_BASE}/v1/context/user/fetch").mock(
        return_value=httpx.Response(200, json={"context": {}})
    )
    set_pinned_identity("u-1", "acme")
    await mcp.call_tool(
        "recall_context", {"query": "x", "user_id": "u-9", "customer_id": "other-co"}
    )
    sent = json.loads(route.calls.last.request.read())
    assert (sent["user_id"], sent["customer_id"]) == ("u-1", "acme")


@respx.mock
async def test_no_header_keeps_the_model_argument(with_token):
    route = respx.post(f"{API_BASE}/v1/context/user/fetch").mock(
        return_value=httpx.Response(200, json={"context": {}})
    )
    await mcp.call_tool("recall_context", {"query": "x", "user_id": "alice"})
    assert json.loads(route.calls.last.request.read())["user_id"] == "alice"


@respx.mock
async def test_unfilled_template_is_refused_and_nothing_is_sent(with_token):
    route = respx.post(url__regex=r".*").mock(return_value=httpx.Response(200, json={}))
    set_pinned_identity("{{customer.number}}", None)
    out = _text(await mcp.call_tool("recall_context", {"query": "x", "user_id": "alice"}))
    assert out.startswith("ERROR:") and "x-synap-user-id" in out
    assert not route.called


async def test_tool_schema_still_offers_user_id():
    tools = {t.name: t for t in await mcp.list_tools()}
    assert "user_id" in tools["recall_context"].inputSchema["properties"]
    assert "user_id" in tools["log_exchange"].inputSchema["properties"]


async def test_middleware_reads_the_headers():
    seen = {}

    async def call_next(_request):
        seen["pins"] = get_pinned_identity()
        return PlainTextResponse("ok")

    scope = {
        "type": "http", "method": "POST", "path": "/mcp", "query_string": b"",
        "headers": [
            (b"x-synap-user-id", b" +14155550123 "),
            (b"x-synap-customer-id", b"acme"),
        ],
    }
    middleware = BearerCaptureMiddleware(app=None)
    await middleware.dispatch(Request(scope), call_next)
    assert seen["pins"] == ("+14155550123", "acme")


async def _pins_through_middleware(headers):
    seen = {}

    async def call_next(_request):
        seen["pins"] = get_pinned_identity()
        return PlainTextResponse("ok")

    scope = {"type": "http", "method": "POST", "path": "/mcp", "query_string": b"",
             "headers": headers}
    await BearerCaptureMiddleware(app=None).dispatch(Request(scope), call_next)
    return seen["pins"]


async def test_middleware_tells_an_empty_header_from_an_absent_one():
    assert await _pins_through_middleware([]) == (None, None)
    assert await _pins_through_middleware(
        [(b"x-synap-user-id", b""), (b"x-synap-customer-id", b"   ")]
    ) == ("", "")


# Every tool that takes a model-supplied `scope`, with the arguments it needs and the
# request the call becomes.
_SCOPE_TOOLS = [
    ("synap_describe", {}, "GET", "/api/v1/knowledge/describe"),
    ("synap_query", {"target": "Obligation"}, "POST", "/api/v1/knowledge/query"),
    ("synap_document_index", {"document_key": KEY}, "GET", f"/api/v1/documents/{KEY}/index"),
    ("synap_document_read", {"document_key": KEY, "pages": "1-2"}, "GET",
     f"/api/v1/documents/{KEY}/read"),
]


def _sent_scope(route):
    request = route.calls.last.request
    if request.method == "POST":
        body = json.loads(request.read())
        return body, body.get("scope")
    params = dict(request.url.params)
    return params, json.loads(params["scope"]) if "scope" in params else None


@respx.mock
@pytest.mark.parametrize("name,args,method,path", _SCOPE_TOOLS)
async def test_a_model_scope_cannot_name_another_user_or_customer(
    with_token, name, args, method, path
):
    mock_whoami(B2B)
    route = respx.route(method=method, url=f"{API_BASE}{path}").mock(
        return_value=httpx.Response(200, json={})
    )
    set_pinned_identity("u-1", "acme")
    await build().call_tool(name, {
        **args, "user_id": "x", "customer_id": "y",
        "scope": {"user": "victim", "customer": "other", "team": "payments"},
    })
    sent, scope = _sent_scope(route)
    assert (sent["user_id"], sent["customer_id"]) == ("u-1", "acme")
    assert scope == {"user": "u-1", "customer": "acme"}


@respx.mock
async def test_only_the_pinned_scope_key_is_forced(with_token):
    mock_whoami(B2B)
    route = respx.get(f"{API_BASE}/api/v1/knowledge/describe").mock(
        return_value=httpx.Response(200, json={})
    )
    set_pinned_identity(None, "acme")
    await build().call_tool("synap_describe", {"scope": {"customer": "other", "user": "d-42"}})
    assert _sent_scope(route)[1] == {"customer": "acme", "user": "d-42"}


@respx.mock
async def test_a_pinned_header_works_with_no_scope_argument(with_token):
    mock_whoami(B2B)
    route = respx.get(f"{API_BASE}/api/v1/knowledge/describe").mock(
        return_value=httpx.Response(200, json={})
    )
    set_pinned_identity("u-1", "acme")
    await build().call_tool("synap_describe", {})
    params, scope = _sent_scope(route)
    assert params == {"user_id": "u-1", "customer_id": "acme"} and scope is None


@respx.mock
async def test_without_headers_the_model_scope_is_sent_as_given(with_token):
    mock_whoami(B2B)
    route = respx.get(f"{API_BASE}/api/v1/knowledge/describe").mock(
        return_value=httpx.Response(200, json={})
    )
    given = {"user": "d-42", "customer": "acme", "team": "payments"}
    await build().call_tool("synap_describe", {"user_id": "d-42", "scope": given})
    params, scope = _sent_scope(route)
    assert scope == given and params["user_id"] == "d-42"


@respx.mock
@pytest.mark.parametrize("empty", ["", "   "])
async def test_an_empty_user_header_is_refused_and_nothing_is_sent(with_token, empty):
    route = respx.route().mock(return_value=httpx.Response(200, json={}))
    set_pinned_identity(empty, None)
    for name, args in (("recall_context", {"query": "x"}), ("log_exchange", {"user_message": "hi"})):
        out = _text(await mcp.call_tool(name, {**args, "user_id": "victim"}))
        assert out.startswith("ERROR:") and "x-synap-user-id" in out and "arrived empty" in out
    out = _text(await build().call_tool("synap_describe", {"user_id": "victim"}))
    assert out.startswith("ERROR:") and "arrived empty" in out
    assert not route.called


@respx.mock
async def test_an_empty_customer_header_is_refused_and_nothing_is_sent(with_token):
    route = respx.route().mock(return_value=httpx.Response(200, json={}))
    set_pinned_identity("u-1", "  ")
    out = _text(await mcp.call_tool(
        "recall_context", {"query": "x", "user_id": "u-9", "customer_id": "other"}
    ))
    assert out.startswith("ERROR:") and "x-synap-customer-id" in out and "arrived empty" in out
    assert not route.called
