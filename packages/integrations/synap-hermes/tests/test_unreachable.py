"""E-T5: Synap unreachable. Every turn completes and prefetch returns "" within the timeout.

Two layers: the fake SDK hanging or refusing (fast, exact timing), and the REAL
``maximem-synap`` SDK pointed at local servers that refuse or never answer (offline).
"""

from __future__ import annotations

import json
import socket
import threading
import time

import pytest


def _init(p, hermes_home):
    p.initialize("sess", hermes_home=hermes_home, platform="telegram", user_id="111",
                 chat_id="111", gateway_session_key="agent:main:telegram:dm:111")
    return p


def _turn(p, n=1):
    p.on_turn_start(n, "hello there", author_id="111")
    recalled = p.prefetch("hello there")
    p.sync_turn("hello there", "hi")
    return recalled


def test_prefetch_hanging_backend_returns_empty_within_timeout(h, hermes_home, api_key):
    h.write_config(hermes_home, recall_timeout_ms=300)
    sdk = h.FakeSDK("equals_customer", hang=30)
    p = _init(h.make(sdk), hermes_home)
    t0 = time.monotonic()
    assert p.prefetch("anything at all") == ""
    assert time.monotonic() - t0 < 0.3 + 0.25


def test_default_timeout_is_1500ms(h, hermes_home, api_key):
    sdk = h.FakeSDK("equals_customer", hang=30)
    p = _init(h.make(sdk), hermes_home)
    t0 = time.monotonic()
    assert p.prefetch("anything at all") == ""
    assert 1.4 < time.monotonic() - t0 < 1.8


def test_every_turn_completes_when_backend_refuses(h, hermes_home, api_key):
    sdk = h.FakeSDK("equals_customer")
    p = _init(h.make(sdk), hermes_home)
    sdk.fail = True
    for n in range(5):
        t0 = time.monotonic()
        assert _turn(p, n) == ""
        assert time.monotonic() - t0 < 0.5
    p.on_session_end([])
    assert "error" in json.loads(p.handle_tool_call("synap_search", {"query": "x"}))
    p.shutdown()


def test_startup_unreachable_then_recovers(h, hermes_home, api_key):
    sdk = h.FakeSDK("equals_customer", fail=True)
    p = _init(h.make(sdk), hermes_home)
    assert p._mode is None and p._enabled
    assert _turn(p) == ""
    p.on_session_end([])
    sdk.fail = False
    p.sync_turn("I am back", "welcome")
    p.on_session_end([])
    assert p._mode == "equals_customer"
    assert sdk.facts_for("telegram:111") == ["I am back"]


# --- real SDK against local dead endpoints -------------------------------------------

class _BlackHole:
    """Accepts TCP connections and never answers."""

    def __init__(self) -> None:
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(16)
        self.port = self.sock.getsockname()[1]
        self.conns = []
        self._stop = False
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self) -> None:
        while not self._stop:
            try:
                c, _ = self.sock.accept()
                self.conns.append(c)
            except OSError:
                return

    def close(self) -> None:
        self._stop = True
        for c in self.conns:
            c.close()
        self.sock.close()


def _closed_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


@pytest.fixture
def real_sdk_env(monkeypatch, hermes_home):
    pytest.importorskip("maximem_synap")
    monkeypatch.setenv("SYNAP_API_KEY", "synap_offline_test_key")
    monkeypatch.setenv("SYNAP_SDK_LOCAL_MODEL", "off")
    return hermes_home


@pytest.mark.parametrize("kind", ["refused", "blackhole"])
def test_real_sdk_unreachable_turns_complete(h, real_sdk_env, monkeypatch, kind):
    hole = _BlackHole() if kind == "blackhole" else None
    port = hole.port if hole else _closed_port()
    monkeypatch.setenv("SYNAP_BASE_URL", f"http://127.0.0.1:{port}")
    try:
        p = h.pkg.SynapMemoryProvider()
        t0 = time.monotonic()
        _init(p, real_sdk_env)
        assert time.monotonic() - t0 < h.pkg.provider.INIT_TIMEOUT_S + 1.0
        assert p._mode_known is False  # whoami could not be read
        p._mode_known, p._mode = True, "equals_customer"  # exercise recall and saves anyway
        for n in range(3):
            t0 = time.monotonic()
            assert _turn(p, n) == ""
            assert time.monotonic() - t0 < 1.5 + 0.5
        t0 = time.monotonic()
        p.on_session_end([])
        p.shutdown()
        assert time.monotonic() - t0 < 3.0 + 3.0 + 1.0  # session-end flush + shutdown
    finally:
        if hole:
            hole.close()
