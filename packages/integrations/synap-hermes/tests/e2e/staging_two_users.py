"""E-T3: two users on one gateway, against a real Synap deployment, in both account modes.

What it checks, per account mode:
  1. User A (telegram:<a>) states a fact in session 1.
  2. User B (telegram:<b>), same gateway, cannot recall it.
  3. User A, in a NEW session (new provider instance, new gateway session key), can.

It drives the provider exactly as a Hermes gateway does (initialize with the gateway's
platform / user_id / chat_id / gateway_session_key, then on_turn_start, prefetch,
sync_turn, on_session_end, shutdown). When run from a Hermes checkout's plugin
environment it goes through Hermes' real ``MemoryManager``; otherwise it calls the
provider directly.

Environment:
  SYNAP_BASE_URL            the deployment to test (e.g. the staging API URL)
  E2E_KEY_INDIVIDUAL        API key of an individual-user (equals_customer) instance
  E2E_KEY_COMPANY           API key of a company (strict) instance
  E2E_CUSTOMER_ID           customer id for the company run (default: e2e-hermes-<run>)
  E2E_WAIT_S                how long to wait for extraction (default 180)

Run (one mode is skipped when its key is unset):
  HOME=$(mktemp -d) python tests/e2e/staging_two_users.py

For the full Telegram run: start `hermes gateway` with this plugin as memory.provider and a
test bot, have two Telegram accounts each send the same three messages, and check the same
three outcomes. This script is the automated part of that check.
"""

from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
import time
import uuid
from pathlib import Path

PKG_DIR = Path(__file__).resolve().parents[2]


def _load_package():
    spec = importlib.util.spec_from_file_location(
        "synap_hermes", PKG_DIR / "__init__.py", submodule_search_locations=[str(PKG_DIR)])
    module = importlib.util.module_from_spec(spec)
    sys.modules["synap_hermes"] = module
    spec.loader.exec_module(module)
    return module


synap_hermes = _load_package()

try:
    from agent.memory_manager import MemoryManager
except ImportError:
    MemoryManager = None


class Gateway:
    """One chat session of a gateway, with or without Hermes' MemoryManager."""

    def __init__(self, home: str, user: str, session_key: str) -> None:
        self.provider = synap_hermes.SynapMemoryProvider()
        kwargs = dict(hermes_home=home, platform="telegram", user_id=user, chat_id=user,
                      gateway_session_key=session_key, agent_context="primary")
        if MemoryManager is not None:
            self.mgr = MemoryManager()
            self.mgr.add_provider(self.provider)
            self.mgr.initialize_all(session_id=session_key, **kwargs)
        else:
            self.mgr = None
            self.provider.initialize(session_key, **kwargs)
        self.user, self.turn = user, 0

    def say(self, text: str, reply: str = "ok") -> str:
        self.turn += 1
        author = {"author_id": self.user, "author_name": self.user, "author_is_bot": False}
        if self.mgr:
            self.mgr.on_turn_start(self.turn, text, **author)
            recalled = self.mgr.prefetch_all(text)
            self.mgr.sync_all(text, reply, turn_author={"id": self.user, "is_bot": False})
            self.mgr.flush_pending(timeout=10)
        else:
            self.provider.on_turn_start(self.turn, text, **author)
            recalled = self.provider.prefetch(text)
            self.provider.sync_turn(text, reply, turn_author={"id": self.user, "is_bot": False})
        return recalled

    def recall(self, text: str) -> str:
        return self.mgr.prefetch_all(text) if self.mgr else self.provider.prefetch(text)

    def close(self) -> None:
        if self.mgr:
            self.mgr.on_session_end([])
            self.mgr.shutdown_all()
        else:
            self.provider.on_session_end([])
            self.provider.shutdown()


def run_mode(label: str, key: str, home: str, extra_env: dict) -> bool:
    os.environ["SYNAP_API_KEY"] = key
    for k, v in extra_env.items():
        os.environ[k] = v
    run = uuid.uuid4().hex[:8]
    a, b = f"9{run[:6]}1", f"9{run[:6]}2"
    city = f"Zorvathal-{run}"
    wait = float(os.environ.get("E2E_WAIT_S", "180"))
    print(f"[{label}] users telegram:{a} and telegram:{b}, fact city={city}")

    ga = Gateway(home, a, f"agent:main:telegram:dm:{a}:s1")
    ga.say(f"Hi! I just moved to {city}, it's my new home town.", "Congratulations on the move!")
    ga.close()

    question = "Which town did I move to recently?"
    ok_a = False
    deadline = time.monotonic() + wait
    while time.monotonic() < deadline:  # wait for extraction, asking as A in a NEW session
        ga2 = Gateway(home, a, f"agent:main:telegram:dm:{a}:s2")
        got = ga2.recall(question)
        ga2.close()
        if city in got:
            ok_a = True
            break
        time.sleep(10)
    gb = Gateway(home, b, f"agent:main:telegram:dm:{b}:s1")
    leaked = city in gb.recall(question)
    gb.close()

    print(f"[{label}] A recalls own fact in new session: {'PASS' if ok_a else 'FAIL'}")
    print(f"[{label}] B cannot recall A's fact:           {'PASS' if not leaked else 'FAIL (LEAK)'}")
    for k in extra_env:
        os.environ.pop(k, None)
    return ok_a and not leaked


def main() -> int:
    if not os.environ.get("SYNAP_BASE_URL"):
        print("Set SYNAP_BASE_URL to the deployment under test.")
        return 2
    results = {}
    with tempfile.TemporaryDirectory(prefix="hermes-e2e-") as home:
        os.environ["HERMES_HOME"] = home  # Hermes runs memory hooks only for the bound profile
        ind = os.environ.get("E2E_KEY_INDIVIDUAL")
        com = os.environ.get("E2E_KEY_COMPANY")
        if ind:
            results["equals_customer"] = run_mode("equals_customer", ind, home, {})
        if com:
            cust = os.environ.get("E2E_CUSTOMER_ID") or f"e2e-hermes-{uuid.uuid4().hex[:6]}"
            Path(home, "maximem-synap.json").write_text('{"customer_id_source": "static"}')
            results["strict"] = run_mode("strict", com, home, {"SYNAP_CUSTOMER_ID": cust})
    if not results:
        print("Set E2E_KEY_INDIVIDUAL and/or E2E_KEY_COMPANY.")
        return 2
    print("RESULT:", results)
    return 0 if all(results.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
