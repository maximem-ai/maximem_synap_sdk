"""E-T1: every method of the Hermes interface, with a fake Hermes ctx and a fake SDK."""

from __future__ import annotations

import json
import logging
import socket
import time
import uuid

import pytest


def _init(p, hermes_home, **kw):
    base = dict(hermes_home=hermes_home, platform="telegram", user_id="111", chat_id="111",
                gateway_session_key="agent:main:telegram:dm:111", agent_context="primary")
    base.update(kw)
    p.initialize("sess-1", **base)
    return p


# --- register -------------------------------------------------------------------------

def test_register_returns_and_registers_a_fresh_instance_each_call(h):
    ctx1, ctx2 = h.FakeCtx(), h.FakeCtx()
    a = h.pkg.register(ctx1)
    b = h.pkg.register(ctx2)
    assert ctx1.providers == [a] and ctx2.providers == [b]
    assert a is not b
    assert isinstance(a, h.pkg.SynapMemoryProvider)


def test_register_twice_on_one_ctx_gives_two_instances(h):
    ctx = h.FakeCtx()
    h.pkg.register(ctx)
    h.pkg.register(ctx)
    assert len(ctx.providers) == 2 and ctx.providers[0] is not ctx.providers[1]


def test_no_module_level_provider_state(h):
    for mod in (h.pkg, h.pkg.provider, h.pkg.identity, h.pkg.config, h.pkg._hermes):
        for name, value in vars(mod).items():
            if name.startswith("__"):
                continue
            assert not isinstance(value, h.pkg.SynapMemoryProvider), f"{mod.__name__}.{name}"
            assert not isinstance(value, (dict, list, set)), f"mutable module state {mod.__name__}.{name}"


def test_name(h):
    assert h.pkg.SynapMemoryProvider().name == "maximem-synap"


# --- is_available -----------------------------------------------------------------------

def test_is_available_false_without_key(h, hermes_home):
    assert h.pkg.SynapMemoryProvider().is_available() is False
    assert "SYNAP_API_KEY" in h.pkg.SynapMemoryProvider().unavailable_reason()


def test_is_available_true_with_key_and_makes_no_network_call(h, hermes_home, api_key, monkeypatch):
    def no_network(*a, **k):
        raise AssertionError("network call in is_available()")

    monkeypatch.setattr(socket, "create_connection", no_network)
    monkeypatch.setattr(socket.socket, "connect", no_network)
    sdk = h.FakeSDK()
    p = h.make(sdk)
    assert p.is_available() is True
    assert sdk.calls == [] and p._factory_calls == []


# --- initialize -------------------------------------------------------------------------

def test_initialize_reads_key_creates_client_and_reads_mode_once(h, hermes_home, api_key):
    sdk = h.FakeSDK("equals_customer")
    p = _init(h.make(sdk), hermes_home)
    key, storage = p._factory_calls[0]
    assert key == api_key
    assert storage.startswith(hermes_home)  # SDK cache stays inside this profile
    assert [c[0] for c in sdk.calls] == ["initialize", "get_scope_ladder"]
    assert p._mode == "equals_customer" and p._enabled
    assert p._active_user == "telegram:111"
    p.prefetch("hello there")
    p.sync_turn("u", "a")
    p.on_session_end([])
    assert [c[0] for c in sdk.calls].count("get_scope_ladder") == 1


def test_initialize_without_key_leaves_memory_off(h, hermes_home):
    sdk = h.FakeSDK()
    p = _init(h.make(sdk), hermes_home)
    assert not p._enabled and p._factory_calls == []
    assert p.prefetch("anything") == ""
    assert p.system_prompt_block() == ""


def test_user_id_default_template_namespaces_platform(h, hermes_home, api_key):
    p = _init(h.make(h.FakeSDK()), hermes_home, platform="slack", user_id="U42")
    assert p._session_user == "slack:U42"


def test_user_id_template_from_config(h, hermes_home, api_key):
    h.write_config(hermes_home, user_id_template="{platform}-{chat_id}-{user_id}")
    p = _init(h.make(h.FakeSDK()), hermes_home, platform="discord", user_id="9", chat_id="room")
    assert p._session_user == "discord-room-9"


def test_synap_user_id_env_overrides(h, hermes_home, api_key, monkeypatch):
    monkeypatch.setenv("SYNAP_USER_ID", "operator-1")
    p = _init(h.make(h.FakeSDK()), hermes_home, platform="cli", user_id=None)
    assert p._session_user == "operator-1"


def test_no_user_skips_memory_with_one_log_line_and_no_shared_default(h, hermes_home, api_key, caplog):
    sdk = h.FakeSDK()
    caplog.set_level(logging.INFO, logger="synap_hermes")
    p = _init(h.make(sdk), hermes_home, platform="cli", user_id=None, chat_id=None,
              gateway_session_key=None)
    assert p._session_user is None and p._active_user is None
    assert p.prefetch("what do you know") == ""
    p.sync_turn("hi", "hello")
    p.sync_turn("hi", "hello")
    p.on_session_end([])
    assert not [c for c in sdk.calls if c[0] in ("fetch", "record_message")]
    assert sum("no user id" in r.getMessage() for r in caplog.records) == 2  # one at init, one for saves
    assert json.loads(p.handle_tool_call("synap_search", {"query": "x"}))["error"]


def test_customer_static_on_strict(h, hermes_home, api_key, monkeypatch):
    monkeypatch.setenv("SYNAP_CUSTOMER_ID", "acme")
    h.write_config(hermes_home, customer_id_source="static")
    sdk = h.FakeSDK("strict")
    p = _init(h.make(sdk), hermes_home)
    assert p._customer_id == "acme"
    p.prefetch("hi there friend")
    assert sdk.calls[-1][1]["customer_id"] == "acme"


def test_customer_static_from_config_file(h, hermes_home, api_key):
    h.write_config(hermes_home, customer_id_source="static", customer_id="globex")
    p = _init(h.make(h.FakeSDK("strict")), hermes_home)
    assert p._customer_id == "globex"


def test_customer_none_rejected_at_startup_on_strict(h, hermes_home, api_key):
    p = h.make(h.FakeSDK("strict"))
    with pytest.raises(h.pkg.identity.IdentityConfigError, match="customer_id_source"):
        _init(p, hermes_home)
    assert not p._enabled
    assert p.prefetch("hello there") == ""


def test_customer_static_missing_rejected_naming_key(h, hermes_home, api_key):
    h.write_config(hermes_home, customer_id_source="static")
    with pytest.raises(h.pkg.identity.IdentityConfigError, match="SYNAP_CUSTOMER_ID"):
        _init(h.make(h.FakeSDK("strict")), hermes_home)


def test_equals_customer_drops_configured_customer_with_one_warning(h, hermes_home, api_key, monkeypatch, caplog):
    monkeypatch.setenv("SYNAP_CUSTOMER_ID", "acme")
    h.write_config(hermes_home, customer_id_source="static")
    caplog.set_level(logging.WARNING, logger="synap_hermes")
    sdk = h.FakeSDK("equals_customer")
    p = _init(h.make(sdk), hermes_home)
    assert p._customer_id is None
    for _ in range(3):
        p.prefetch("tell me something")
        p.sync_turn("u", "a")
    p.on_session_end([])
    assert all("customer_id" not in kw for name, kw in sdk.calls if name in ("fetch", "record_message"))
    assert sum("equals_customer" in r.getMessage() for r in caplog.records) == 1


def test_mode_unknown_sends_configured_ids(h, hermes_home, api_key):
    h.write_config(hermes_home, customer_id_source="chat")
    sdk = h.FakeSDK(None)
    p = _init(h.make(sdk), hermes_home, chat_id="-100")
    assert p._mode_known and p._mode is None and p._customer_id == "telegram:-100"


def test_non_primary_agent_context_does_not_write(h, hermes_home, api_key):
    sdk = h.FakeSDK()
    p = _init(h.make(sdk), hermes_home, agent_context="cron")
    p.sync_turn("u", "a")
    p.on_session_end([])
    assert not [c for c in sdk.calls if c[0] == "record_message"]


# --- on_turn_start ----------------------------------------------------------------------

def test_on_turn_start_switches_to_speaker_and_back(h, hermes_home, api_key):
    p = _init(h.make(h.FakeSDK()), hermes_home, chat_id="-100", user_id="111")
    p.on_turn_start(1, "hi", author_id="222", author_name="B", author_is_bot=False)
    assert p._active_user == "telegram:222"
    p.on_turn_start(2, "hi", author_id="999", author_is_bot=True)  # bots never become the user
    assert p._active_user == "telegram:222"
    p.on_turn_start(3, "hi")  # no author: back to the session's user
    assert p._active_user == "telegram:111"


# --- prefetch ---------------------------------------------------------------------------

def test_prefetch_returns_compact_block_for_user(h, hermes_home, api_key):
    sdk = h.FakeSDK()
    sdk._add("telegram:111", None, "Likes green tea")
    p = _init(h.make(sdk), hermes_home)
    out = p.prefetch("what drink do I like")
    assert "Likes green tea" in out and out.startswith("## ")
    name, kw = sdk.calls[-1]
    assert name == "fetch" and kw["user_id"] == "telegram:111" and kw["search_query"] == ["what drink do I like"]
    uuid.UUID(kw["conversation_id"])
    assert p.recall_status() is None or p.recall_status().count == 1


def test_prefetch_respects_max_context_tokens(h, hermes_home, api_key):
    h.write_config(hermes_home, max_context_tokens=100)
    sdk = h.FakeSDK()
    for i in range(200):
        sdk._add("telegram:111", None, f"fact number {i} with some padding text")
    p = _init(h.make(sdk), hermes_home)
    out = p.prefetch("everything")
    assert 0 < len(out) <= 100 * 4


def test_prefetch_off_when_auto_recall_false(h, hermes_home, api_key):
    h.write_config(hermes_home, auto_recall=False)
    sdk = h.FakeSDK()
    p = _init(h.make(sdk), hermes_home)
    assert p.prefetch("hello there") == ""
    assert not [c for c in sdk.calls if c[0] == "fetch"]


def test_prefetch_empty_on_error(h, hermes_home, api_key):
    sdk = h.FakeSDK()
    p = _init(h.make(sdk), hermes_home)
    sdk.fail = True
    assert p.prefetch("hello there") == ""


def test_queue_prefetch_is_harmless(h, hermes_home, api_key):
    p = _init(h.make(h.FakeSDK()), hermes_home)
    assert p.queue_prefetch("next", session_id="s") is None


# --- sync_turn / on_session_end --------------------------------------------------------

def test_sync_turn_is_non_blocking_and_keyed_by_gateway_session_key(h, hermes_home, api_key):
    sdk = h.FakeSDK(hang=0.5)
    sdk.hang_init = False
    p = _init(h.make(sdk), hermes_home)
    t0 = time.monotonic()
    p.sync_turn("I live in Pune", "Noted")
    assert time.monotonic() - t0 < 0.1
    assert p._flush(5)
    recs = [kw for name, kw in sdk.calls if name == "record_message"]
    assert [r["role"] for r in recs] == ["user", "assistant"]
    expected = h.pkg.provider.coerce_conversation_id("agent:main:telegram:dm:111")
    assert {r["conversation_id"] for r in recs} == {expected}


def test_sync_turn_falls_back_to_session_id(h, hermes_home, api_key):
    sdk = h.FakeSDK()
    p = _init(h.make(sdk), hermes_home, gateway_session_key=None)
    p.sync_turn("u", "a", session_id="cli-session-7")
    p.on_session_end([])
    recs = [kw for name, kw in sdk.calls if name == "record_message"]
    assert recs and recs[0]["conversation_id"] == h.pkg.provider.coerce_conversation_id("cli-session-7")


def test_sync_turn_uses_turn_author(h, hermes_home, api_key):
    sdk = h.FakeSDK()
    p = _init(h.make(sdk), hermes_home, chat_id="-100")
    p.sync_turn("u", "a", turn_author={"id": "333", "name": "C", "is_bot": False})
    p.on_session_end([])
    assert {kw["user_id"] for n, kw in sdk.calls if n == "record_message"} == {"telegram:333"}


def test_auto_save_false_saves_nothing(h, hermes_home, api_key):
    h.write_config(hermes_home, auto_save=False)
    sdk = h.FakeSDK()
    p = _init(h.make(sdk), hermes_home)
    p.sync_turn("u", "a")
    p.on_session_end([])
    assert not [c for c in sdk.calls if c[0] == "record_message"]


def test_on_session_end_flush_is_bounded_at_3s(h, hermes_home, api_key):
    sdk = h.FakeSDK(hang=10)
    p = _init(h.make(sdk), hermes_home)
    p.sync_turn("u", "a")
    t0 = time.monotonic()
    p.on_session_end([])
    assert time.monotonic() - t0 < 3.6


def test_on_session_switch_rebinds_session(h, hermes_home, api_key):
    sdk = h.FakeSDK()
    p = _init(h.make(sdk), hermes_home, gateway_session_key=None)
    p.on_session_switch("sess-2", reset=True)
    p.sync_turn("u", "a")
    p.on_session_end([])
    recs = [kw for n, kw in sdk.calls if n == "record_message"]
    assert recs[0]["conversation_id"] == h.pkg.provider.coerce_conversation_id("sess-2")


# --- tools ------------------------------------------------------------------------------

def test_tool_schemas_default_has_no_forget(h):
    names = [t["name"] for t in h.pkg.SynapMemoryProvider().get_tool_schemas()]
    assert names == ["synap_search", "synap_remember"]


def test_tool_schemas_with_enable_forget(h, hermes_home, api_key):
    h.write_config(hermes_home, enable_forget=True)
    p = _init(h.make(h.FakeSDK()), hermes_home)
    assert [t["name"] for t in p.get_tool_schemas()] == ["synap_search", "synap_remember", "synap_forget"]
    for t in p.get_tool_schemas():
        assert set(t) == {"name", "description", "parameters"}


def test_search_and_remember(h, hermes_home, api_key):
    sdk = h.FakeSDK()
    p = _init(h.make(sdk), hermes_home)
    saved = json.loads(p.handle_tool_call("synap_remember", {"text": "Allergic to peanuts"}))
    assert saved["status"] == "saved"
    found = json.loads(p.handle_tool_call("synap_search", {"query": "allergies"}))
    assert found["count"] == 1 and found["results"][0]["content"] == "Allergic to peanuts"


def test_tool_errors_are_json_not_raised(h, hermes_home, api_key):
    sdk = h.FakeSDK()
    p = _init(h.make(sdk), hermes_home)
    assert "error" in json.loads(p.handle_tool_call("synap_search", {}))
    assert "error" in json.loads(p.handle_tool_call("synap_forget", {"memory_id": "x"}))  # not enabled
    sdk.fail = True
    out = json.loads(p.handle_tool_call("synap_remember", {"text": "x"}))
    assert "ConnectionError" in out["error"]


def test_forget_only_ids_recalled_for_this_user(h, hermes_home, api_key):
    h.write_config(hermes_home, enable_forget=True)
    sdk = h.FakeSDK()
    other = sdk._add("telegram:999", None, "someone else's secret")
    mine = sdk._add("telegram:111", None, "old address")
    p = _init(h.make(sdk), hermes_home)
    refused = json.loads(p.handle_tool_call("synap_forget", {"memory_id": other}))
    assert "error" in refused and sdk.deleted == []
    json.loads(p.handle_tool_call("synap_search", {"query": "address"}))
    done = json.loads(p.handle_tool_call("synap_forget", {"memory_id": mine}))
    assert done["status"] == "deleted" and sdk.deleted == [mine]


def test_system_prompt_block(h, hermes_home, api_key):
    p = _init(h.make(h.FakeSDK()), hermes_home)
    block = p.system_prompt_block()
    assert "synap_search" in block and "synap_remember" in block and "\n" not in block


# --- config -----------------------------------------------------------------------------

def test_config_schema_has_spec_keys_and_secret_key(h):
    schema = h.pkg.SynapMemoryProvider().get_config_schema()
    keys = {f["key"] for f in schema}
    assert {"api_key", "auto_recall", "auto_save", "recall_timeout_ms", "max_context_tokens",
            "user_id_template", "customer_id_source", "enable_forget"} <= keys
    api = next(f for f in schema if f["key"] == "api_key")
    assert api["secret"] is True and api["env_var"] == "SYNAP_API_KEY"
    defaults = {f["key"]: f.get("default") for f in schema}
    assert defaults["recall_timeout_ms"] == 1500 and defaults["max_context_tokens"] == 1200
    assert defaults["customer_id_source"] == "none" and defaults["enable_forget"] is False


def test_save_config_round_trip_drops_unknown_and_secret_keys(h, hermes_home):
    p = h.pkg.SynapMemoryProvider()
    p.save_config({"auto_save": "false", "recall_timeout_ms": "900", "api_key": "synap_x", "junk": 1}, hermes_home)
    raw = json.loads(open(h.pkg.config.config_path(hermes_home)).read())
    assert raw["auto_save"] is False and raw["recall_timeout_ms"] == 900
    assert "api_key" not in raw and "junk" not in raw


def test_invalid_customer_source_falls_back_to_none(h, hermes_home):
    h.write_config(hermes_home, customer_id_source="weird")
    assert h.pkg.config.load_config(hermes_home).customer_id_source == "none"


# --- shutdown ---------------------------------------------------------------------------

def test_shutdown_closes_client_and_is_idempotent(h, hermes_home, api_key):
    sdk = h.FakeSDK()
    p = _init(h.make(sdk), hermes_home)
    p.sync_turn("u", "a")
    p.shutdown()
    assert sdk.shutdown_called and [c for c in sdk.calls if c[0] == "record_message"]
    p.shutdown()
    assert p.prefetch("after shutdown") == ""


# --- telemetry switch -------------------------------------------------------------------

def test_telemetry_is_on_by_default(h, hermes_home, api_key):
    p = _init(h.make(h.FakeSDK()), hermes_home)
    assert p._telemetry_arg is True


def test_telemetry_false_reaches_the_sdk_factory(h, hermes_home, api_key):
    h.write_config(hermes_home, telemetry=False)
    p = _init(h.make(h.FakeSDK()), hermes_home)
    assert p._telemetry_arg is False


def test_telemetry_is_in_the_config_schema(h):
    keys = {f["key"]: f for f in h.pkg.SynapMemoryProvider().get_config_schema()}
    assert keys["telemetry"]["default"] is True


def test_default_factory_passes_the_switch_to_sdk_config(h, monkeypatch):
    pytest.importorskip("maximem_synap")
    import maximem_synap
    from maximem_synap.models.config import SDKConfig
    if "telemetry" not in SDKConfig.model_fields:
        pytest.skip("installed maximem-synap predates the telemetry switch")
    seen = {}

    class FakeSDKClass:
        def __init__(self, api_key, config, _force_new):
            seen["telemetry"] = config.telemetry

    monkeypatch.setattr(maximem_synap, "MaximemSynapSDK", FakeSDKClass)
    provider_mod = __import__(h.pkg.SynapMemoryProvider.__module__, fromlist=["_default_sdk_factory"])
    provider_mod._default_sdk_factory("synap_k", None, False)
    assert seen["telemetry"] is False
