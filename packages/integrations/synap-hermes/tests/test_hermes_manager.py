"""The provider inside Hermes' real ``MemoryManager`` (skipped when Hermes is not importable).

Run it from a Hermes checkout's plugin environment, with the checkout on PYTHONPATH.
"""

from __future__ import annotations

import json

import pytest

memory_manager = pytest.importorskip("agent.memory_manager")
memory_provider = pytest.importorskip("agent.memory_provider")


def test_is_a_real_memory_provider(h):
    assert h.pkg._hermes.IN_HERMES
    assert isinstance(h.pkg.SynapMemoryProvider(), memory_provider.MemoryProvider)


def test_full_turn_through_memory_manager(h, hermes_home, api_key, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", hermes_home)  # the manager runs hooks only for the bound profile
    sdk = h.FakeSDK("equals_customer")
    sdk._add("telegram:111", None, "Prefers replies in Hindi")
    provider = h.make(sdk)
    mgr = memory_manager.MemoryManager()
    mgr.add_provider(provider)
    mgr.initialize_all(session_id="s1", hermes_home=hermes_home, platform="telegram", user_id="111",
                       chat_id="111", gateway_session_key="agent:main:telegram:dm:111",
                       agent_context="primary")
    assert "synap_search" in mgr.get_all_tool_names()
    assert "synap_remember" in mgr.build_system_prompt()
    mgr.on_turn_start(1, "which language do I like?", author_id="111", author_name="A", author_is_bot=False)
    recalled = mgr.prefetch_all("which language do I like?", session_id="s1")
    assert "Hindi" in recalled
    mgr.sync_all("I moved to Jaipur", "Noted", session_id="s1",
                 turn_author={"id": "111", "name": "A", "is_bot": False})
    assert mgr.flush_pending(timeout=10)
    out = json.loads(mgr.handle_tool_call("synap_search", {"query": "city"}))
    assert any("Jaipur" in r["content"] for r in out["results"])
    mgr.on_session_end([])
    mgr.shutdown_all()
    assert sdk.shutdown_called
