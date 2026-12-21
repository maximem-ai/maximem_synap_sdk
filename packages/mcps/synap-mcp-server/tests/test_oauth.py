"""Sign-in (OAuth) on the MCP server (SYNAP_MCP_OAUTH_ENABLED): the 401 challenge,
protected-resource metadata, JWT checks, scope-filtered tools and the 403 step-up,
while synap_ keys, and everything with the flag off, behave exactly as before."""

from __future__ import annotations

import importlib
import json
import time

import httpx
import jwt
import pytest
import respx
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from starlette.testclient import TestClient

from synap_mcp_server import config, oauth, server
from tests.conftest import API_BASE, B2C, mock_whoami

ISS = "https://api.maximem.ai"
RES = "https://synap-mcp.maximem.ai/mcp"
META_URL = "https://synap-mcp.maximem.ai/.well-known/oauth-protected-resource/mcp"
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
SYNAP_KEY = "Bearer synap_" + "a" * 32
INIT = {
    "jsonrpc": "2.0", "id": 1, "method": "initialize",
    "params": {"protocolVersion": "2025-06-18", "capabilities": {},
               "clientInfo": {"name": "t", "version": "0"}},
}
LIST = {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}
HDRS = {"accept": "application/json, text/event-stream", "content-type": "application/json"}
OAUTH_ENV = ("SYNAP_MCP_OAUTH_ENABLED", "SYNAP_OAUTH_ISSUER", "SYNAP_MCP_RESOURCE",
             "SYNAP_OAUTH_JWKS_URL")


def _jwk(key, kid="k1"):
    pub = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key()))
    return {**pub, "kid": kid, "alg": "RS256", "use": "sig"}


def token(scopes="memory:read memory:write", aud=RES, iss=ISS, exp_in=600, key=KEY, kid="k1"):
    pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                            serialization.NoEncryption())
    now = int(time.time())
    claims = {
        "iss": iss, "aud": aud, "sub": "auth0|user-1", "iat": now, "exp": now + exp_in,
        "jti": "j1", "scope": scopes, "grant_id": "g1", "client_id": "oc_1",
        "synap_client_id": "cli_1", "instance_id": "inst_1", "cred": "cred_1",
    }
    return jwt.encode(claims, pem, algorithm="RS256", headers={"kid": kid})


def _fresh_app():
    """A new app per test: the stateless session manager runs once per instance."""
    importlib.reload(config)
    return importlib.reload(server)


@pytest.fixture
def oauth_on(monkeypatch):
    monkeypatch.setenv("SYNAP_MCP_OAUTH_ENABLED", "true")
    monkeypatch.setenv("SYNAP_OAUTH_ISSUER", ISS)
    monkeypatch.setenv("SYNAP_MCP_RESOURCE", RES)
    mod = _fresh_app()
    oauth.set_jwks_for_tests({"keys": [_jwk(KEY)]})
    with TestClient(mod.app, base_url="https://synap-mcp.maximem.ai") as client:
        yield client
    oauth.reset_cache()


@pytest.fixture
def oauth_off(monkeypatch):
    for v in OAUTH_ENV:
        monkeypatch.delenv(v, raising=False)
    mod = _fresh_app()
    with TestClient(mod.app, base_url="https://synap-mcp.maximem.ai") as client:
        yield client


def rpc(client, body, auth=None):
    h = dict(HDRS)
    if auth:
        h["authorization"] = auth
    return client.post("/mcp", content=json.dumps(body), headers=h)


def _payload(resp):
    text = resp.text
    if "data:" in text:
        return json.loads(text[text.index("{"):text.rindex("}") + 1])
    return resp.json()


def _tool_names(client, auth):
    r = rpc(client, LIST, auth)
    assert r.status_code == 200, r.text
    return {t["name"] for t in _payload(r)["result"]["tools"]}


# ---------------------------------------------------------------------------
# Flag off: nothing changes
# ---------------------------------------------------------------------------


def test_flag_off_keeps_todays_behaviour(oauth_off):
    client = oauth_off
    r = rpc(client, INIT)  # handshake works without a key, as today
    assert r.status_code == 200
    assert "www-authenticate" not in r.headers
    assert client.get("/.well-known/oauth-protected-resource/mcp").status_code == 404
    assert client.get("/.well-known/oauth-protected-resource").status_code == 404
    # A non-synap_ bearer is not checked here; the backend owns it, as before.
    assert rpc(client, INIT, "Bearer not-a-jwt").status_code == 200
    assert "log_exchange" in _tool_names(client, f"Bearer {token('memory:read')}")


# ---------------------------------------------------------------------------
# Discovery
# ---------------------------------------------------------------------------


def test_protected_resource_metadata_at_path_and_root(oauth_on):
    for path in ("/.well-known/oauth-protected-resource/mcp",
                 "/.well-known/oauth-protected-resource"):
        r = oauth_on.get(path)  # no Authorization header
        assert r.status_code == 200, path
        body = r.json()
        assert body["resource"] == RES  # exact string, no trailing slash
        assert body["authorization_servers"] == [ISS]
        assert body["scopes_supported"] == ["memory:read", "memory:write"]
        assert body["bearer_methods_supported"] == ["header"]
        assert body["resource_name"] == "Maximem Synap"
        assert r.headers["access-control-allow-origin"] == "*"


def test_metadata_follows_the_resource_env(monkeypatch):
    monkeypatch.setenv("SYNAP_MCP_OAUTH_ENABLED", "1")
    monkeypatch.setenv("SYNAP_MCP_RESOURCE", "https://staging-mcp.example.com/mcp/")
    assert oauth.resource() == "https://staging-mcp.example.com/mcp"
    assert oauth.resource_metadata_url() == (
        "https://staging-mcp.example.com/.well-known/oauth-protected-resource/mcp"
    )
    assert oauth.issuer() == "https://api.maximem.ai"  # default issuer


def test_metadata_is_served_on_a_host_outside_the_rebinding_allowlist(oauth_on):
    r = oauth_on.get("/.well-known/oauth-protected-resource/mcp",
                     headers={"host": "evil.example"})
    assert r.status_code == 200


# ---------------------------------------------------------------------------
# The gate
# ---------------------------------------------------------------------------


def test_no_token_gets_the_401_challenge(oauth_on):
    r = rpc(oauth_on, INIT)
    assert r.status_code == 401
    www = r.headers["www-authenticate"]
    assert www.startswith("Bearer ")
    assert f'resource_metadata="{META_URL}"' in www
    assert 'scope="memory:read memory:write"' in www
    assert "error=" not in www


def test_get_and_delete_on_mcp_are_also_challenged(oauth_on):
    assert oauth_on.get("/mcp", headers={"accept": "text/event-stream"}).status_code == 401
    assert oauth_on.delete("/mcp").status_code == 401


def test_options_preflight_is_not_challenged(oauth_on):
    r = oauth_on.options("/mcp", headers={
        "origin": "http://localhost:3000", "access-control-request-method": "POST",
    })
    assert r.status_code != 401


def test_synap_key_passes_unchanged(oauth_on):
    assert rpc(oauth_on, INIT, SYNAP_KEY).status_code == 200
    assert "log_exchange" in _tool_names(oauth_on, SYNAP_KEY)


def test_valid_jwt_passes(oauth_on):
    assert rpc(oauth_on, INIT, f"Bearer {token()}").status_code == 200


@pytest.mark.parametrize("bad", [
    dict(aud="https://evil.example/mcp"),
    dict(iss="https://evil.example"),
    dict(exp_in=-120),
    dict(key=OTHER_KEY),
])
def test_bad_jwts_are_401_invalid_token(oauth_on, bad):
    r = rpc(oauth_on, INIT, f"Bearer {token(**bad)}")
    assert r.status_code == 401, bad
    www = r.headers["www-authenticate"]
    assert 'error="invalid_token"' in www
    assert f'resource_metadata="{META_URL}"' in www


def test_unsigned_and_garbage_tokens_are_401(oauth_on):
    unsigned = jwt.encode({"iss": ISS, "aud": RES, "sub": "u", "exp": int(time.time()) + 60},
                          None, algorithm="none")
    for t in (unsigned, "not-a-jwt", "a.b.c"):
        assert rpc(oauth_on, INIT, f"Bearer {t}").status_code == 401, t


@respx.mock
def test_jwt_is_forwarded_to_the_backend_unchanged(oauth_on):
    mock_whoami(B2C)
    route = respx.post(f"{API_BASE}/v1/context/client/fetch").mock(
        return_value=httpx.Response(200, json={"context": {"facts": [{"content": "likes tea"}]}})
    )
    tok = token("memory:read")
    r = rpc(oauth_on, {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                       "params": {"name": "recall_context",
                                  "arguments": {"query": "drinks"}}},
            f"Bearer {tok}")
    assert r.status_code == 200
    assert "likes tea" in json.dumps(_payload(r))
    assert route.calls.last.request.headers["authorization"] == f"Bearer {tok}"


# ---------------------------------------------------------------------------
# JWKS fetch
# ---------------------------------------------------------------------------


@respx.mock
async def test_jwks_is_fetched_cached_and_refetched_on_unknown_kid(monkeypatch):
    monkeypatch.setenv("SYNAP_OAUTH_ISSUER", ISS)
    monkeypatch.setenv("SYNAP_MCP_RESOURCE", RES)
    oauth.reset_cache()
    route = respx.get(f"{ISS}/.well-known/jwks.json").mock(
        return_value=httpx.Response(200, json={"keys": [_jwk(KEY)]})
    )
    try:
        assert (await oauth.verify(token()))["instance_id"] == "inst_1"
        assert (await oauth.verify(token(exp_in=900)))["sub"] == "auth0|user-1"
        assert route.call_count == 1  # cached

        # The issuer rotates to k2. Within the minute after a fetch the unknown kid
        # does not refetch (no hammering); after it, it does.
        route.mock(return_value=httpx.Response(
            200, json={"keys": [_jwk(KEY), _jwk(OTHER_KEY, "k2")]}))
        rotated = token(key=OTHER_KEY, kid="k2")
        assert await oauth.verify(rotated) is None
        oauth._jwks_at -= 120
        assert (await oauth.verify(rotated))["cred"] == "cred_1"
        assert route.call_count == 2
    finally:
        oauth.reset_cache()


@respx.mock
async def test_jwks_outage_rejects_rather_than_raises(monkeypatch):
    monkeypatch.setenv("SYNAP_OAUTH_ISSUER", ISS)
    monkeypatch.setenv("SYNAP_MCP_RESOURCE", RES)
    oauth.reset_cache()
    respx.get(f"{ISS}/.well-known/jwks.json").mock(side_effect=httpx.ConnectTimeout("slow"))
    try:
        assert await oauth.verify(token()) is None
    finally:
        oauth.reset_cache()


# ---------------------------------------------------------------------------
# Scopes
# ---------------------------------------------------------------------------


def test_read_only_token_does_not_see_log_exchange(oauth_on):
    names = _tool_names(oauth_on, f"Bearer {token('memory:read')}")
    assert "recall_context" in names and "check_memory_status" in names
    assert "list_recent_memories" in names
    assert "log_exchange" not in names
    full = _tool_names(oauth_on, f"Bearer {token('memory:read memory:write')}")
    assert "log_exchange" in full


def test_read_only_token_gets_403_on_log_exchange(oauth_on):
    r = rpc(oauth_on, {"jsonrpc": "2.0", "id": 4, "method": "tools/call",
                       "params": {"name": "log_exchange", "arguments": {"user_message": "hi"}}},
            f"Bearer {token('memory:read')}")
    assert r.status_code == 403
    www = r.headers["www-authenticate"]
    assert 'error="insufficient_scope"' in www
    assert 'scope="memory:read memory:write"' in www
    assert f'resource_metadata="{META_URL}"' in www


def test_write_only_token_cannot_read(oauth_on):
    r = rpc(oauth_on, {"jsonrpc": "2.0", "id": 5, "method": "tools/call",
                       "params": {"name": "recall_context", "arguments": {"query": "x"}}},
            f"Bearer {token('memory:write')}")
    assert r.status_code == 403


# ---------------------------------------------------------------------------
# Titles and annotations
# ---------------------------------------------------------------------------


async def test_every_tool_has_a_title_and_explicit_annotations(monkeypatch):
    monkeypatch.setenv("SYNAP_KNOWLEDGE_QUERY", "true")
    monkeypatch.setenv("SYNAP_DOCS_NAVIGATION", "true")
    try:
        mod = _fresh_app()
        tools = await mod.mcp.list_tools()
        assert len(tools) == 8
        for t in tools:
            assert t.title, t.name
            a = t.annotations
            assert a is not None, t.name
            assert a.readOnlyHint is not None and a.destructiveHint is False, t.name
            assert a.openWorldHint is False, t.name
            assert a.readOnlyHint is (t.name != "log_exchange"), t.name
            if a.readOnlyHint:
                assert a.idempotentHint is True, t.name
    finally:
        monkeypatch.delenv("SYNAP_KNOWLEDGE_QUERY")
        monkeypatch.delenv("SYNAP_DOCS_NAVIGATION")
        _fresh_app()
