"""The three Hermes names this plugin uses, with stand-ins when Hermes is absent.

Inside Hermes the real ``MemoryProvider`` base class, ``spawn_context_thread`` and
``get_secret`` are used (``agent.memory_provider`` and ``agent.secret_scope`` are the
modules Hermes documents for memory providers). Outside Hermes (unit tests, or
inspecting the PyPI package) the stand-ins below keep the module importable.
"""

from __future__ import annotations

import os
import threading
from abc import ABC, abstractmethod
from typing import Any, Callable, Dict, Optional

try:  # pragma: no cover - exercised only inside a Hermes install
    from agent.memory_provider import MemoryProvider, spawn_context_thread

    IN_HERMES = True
except ImportError:
    IN_HERMES = False

    class MemoryProvider(ABC):  # type: ignore[no-redef]
        """Stand-in with the abstract surface of Hermes' ``MemoryProvider``."""

        @property
        @abstractmethod
        def name(self) -> str: ...

        @abstractmethod
        def is_available(self) -> bool: ...

        @abstractmethod
        def initialize(self, session_id: str, **kwargs) -> None: ...

        @abstractmethod
        def get_tool_schemas(self) -> list: ...

    def spawn_context_thread(  # type: ignore[no-redef]
        target: Callable[..., Any], *, name: str, daemon: bool = True,
        args: tuple = (), kwargs: Optional[Dict[str, Any]] = None,
    ) -> threading.Thread:
        return threading.Thread(target=target, args=args, kwargs=kwargs, name=name, daemon=daemon)


try:  # pragma: no cover - exercised only inside a Hermes install
    from agent.secret_scope import get_secret as _hermes_get_secret
except ImportError:
    _hermes_get_secret = None

try:  # pragma: no cover
    from agent.memory_provider import RecallStatus
except ImportError:
    RecallStatus = None  # type: ignore[assignment,misc]


def get_secret(name: str) -> str:
    """Read ``name`` through Hermes' profile-scoped secret lookup ("" when unset).

    Hermes raises when a secret is read outside a profile scope on a multiplexed
    gateway; that reads as unset here, so the caller degrades instead of crashing.
    """
    if _hermes_get_secret is not None:
        try:
            return (_hermes_get_secret(name) or "").strip()
        except Exception:  # noqa: BLE001 - UnscopedSecretError and friends
            return ""
    return (os.environ.get(name) or "").strip()


__all__ = ["IN_HERMES", "MemoryProvider", "RecallStatus", "get_secret", "spawn_context_thread"]
