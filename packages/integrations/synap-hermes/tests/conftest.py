"""Test harness: loads this folder the way Hermes does, plus a fake Hermes ctx and a fake SDK.

Hermes imports the plugin directory as a package (``__init__.py`` at its root), so the
tests do the same under the name ``synap_hermes`` instead of relying on an install.
"""

from __future__ import annotations

import asyncio
import importlib.util
import sys
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Optional

import pytest

PKG_DIR = Path(__file__).resolve().parent.parent


def _load_package():
    if "synap_hermes" in sys.modules:
        return sys.modules["synap_hermes"]
    spec = importlib.util.spec_from_file_location(
        "synap_hermes", PKG_DIR / "__init__.py", submodule_search_locations=[str(PKG_DIR)])
    module = importlib.util.module_from_spec(spec)
    sys.modules["synap_hermes"] = module
    spec.loader.exec_module(module)
    return module


synap_hermes = _load_package()


class FakeCtx:
    """The one registration call a memory provider makes (Hermes' ``_ProviderCollector``)."""

    def __init__(self) -> None:
        self.providers: List[Any] = []

    def register_memory_provider(self, provider: Any) -> None:
        self.providers.append(provider)


class FakeSDK:
    """In-memory stand-in for ``MaximemSynapSDK`` with per-(user, customer) memory.

    ``mode`` is what whoami reports. ``hang`` makes every network call sleep; ``fail``
    makes it raise. Calls are recorded in ``calls`` as (method, kwargs).
    """

    def __init__(self, mode: Optional[str] = "equals_customer", *, hang: float = 0.0,
                 fail: bool = False, hang_init: bool = False) -> None:
        self.mode = mode
        self.hang = hang
        self.hang_init = hang_init
        self.fail = fail
        self.calls: List[tuple] = []
        self.store: Dict[tuple, List[Dict[str, str]]] = {}
        self.deleted: List[str] = []
        self.shutdown_called = False
        self.conversation = SimpleNamespace(record_message=self._record_message)
        self.memories = SimpleNamespace(create=self._create, delete=self._delete)

    async def _net(self, name: str, kwargs: Dict[str, Any], init: bool = False) -> None:
        self.calls.append((name, kwargs))
        if self.hang and (not init or self.hang_init):
            await asyncio.sleep(self.hang)
        if self.fail:
            raise ConnectionError("synap unreachable")

    async def initialize(self) -> None:
        await self._net("initialize", {}, init=True)

    async def get_scope_ladder(self):
        await self._net("get_scope_ladder", {}, init=True)
        if self.mode is None:
            return None
        return SimpleNamespace(b2c=self.mode == "equals_customer")

    def _key(self, user_id: str, customer_id: Optional[str]) -> tuple:
        if self.mode == "equals_customer" and customer_id:
            raise ValueError("customer_id_not_accepted_on_b2c")
        if self.mode == "strict" and not customer_id:
            raise ValueError("customer_id required")
        return (user_id, customer_id)

    def facts_for(self, user_id: str, customer_id: Optional[str] = None) -> List[str]:
        return [m["content"] for m in self.store.get((user_id, customer_id), [])]

    def _add(self, user_id: str, customer_id: Optional[str], content: str) -> str:
        mid = str(uuid.uuid4())
        self.store.setdefault(self._key(user_id, customer_id), []).append({"id": mid, "content": content})
        return mid

    async def fetch(self, **kwargs: Any):
        await self._net("fetch", kwargs)
        key = self._key(kwargs.get("user_id"), kwargs.get("customer_id"))
        items = [SimpleNamespace(id=m["id"], content=m["content"]) for m in self.store.get(key, [])]
        text = "\n".join(f"- {i.content}" for i in items)
        return SimpleNamespace(facts=items, preferences=[], episodes=[], emotions=[],
                               temporal_events=[], formatted_context=text)

    async def _record_message(self, **kwargs: Any):
        await self._net("record_message", kwargs)
        uuid.UUID(kwargs["conversation_id"])  # the REST call refuses non-UUIDs
        if kwargs["role"] == "user":
            self._add(kwargs["user_id"], kwargs.get("customer_id"), kwargs["content"])
        return {"message_id": "m1"}

    async def _create(self, **kwargs: Any):
        await self._net("memories.create", kwargs)
        self._add(kwargs["user_id"], kwargs.get("customer_id"), kwargs["document"])
        return SimpleNamespace(ingestion_id="ing-1")

    async def _delete(self, memory_id, permanent: bool = False):
        await self._net("memories.delete", {"memory_id": str(memory_id)})
        self.deleted.append(str(memory_id))
        for rows in self.store.values():
            rows[:] = [r for r in rows if r["id"] != str(memory_id)]
        return {"status": "pending_purge"}

    async def shutdown(self) -> None:
        self.shutdown_called = True


@pytest.fixture
def hermes_home(tmp_path, monkeypatch):
    home = tmp_path / "hermes_home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(tmp_path / "home"))  # keep any SDK cache out of ~
    for var in ("SYNAP_API_KEY", "SYNAP_USER_ID", "SYNAP_CUSTOMER_ID", "SYNAP_INSTANCE_ID"):
        monkeypatch.delenv(var, raising=False)
    return str(home)


@pytest.fixture
def api_key(monkeypatch):
    monkeypatch.setenv("SYNAP_API_KEY", "synap_test_key")
    return "synap_test_key"


def make_provider(sdk: FakeSDK):
    created = []

    def factory(key, storage, telemetry=True):
        created.append((key, storage))
        provider._telemetry_arg = telemetry  # type: ignore[attr-defined]
        return sdk

    provider = synap_hermes.SynapMemoryProvider(sdk_factory=factory)
    provider._factory_calls = created  # type: ignore[attr-defined]
    return provider


def write_config(hermes_home: str, **values: Any) -> None:
    synap_hermes.SynapMemoryProvider().save_config(values, hermes_home)


@pytest.fixture
def h():
    """Everything a test needs, as one namespace (tests run under --import-mode=importlib,
    so they cannot import this conftest by name)."""
    return SimpleNamespace(pkg=synap_hermes, FakeSDK=FakeSDK, FakeCtx=FakeCtx,
                           make=make_provider, write_config=write_config)
