"""Import the MAF harness names, or fail with a message that says why.

The harness (``MemoryStore``, ``AgentFileStore``, ``MemoryContextProvider``,
``FileMemoryProvider``) arrived long after ``agent-framework`` 1.0. This package
keeps its dependency floor at ``>=1.0`` because the SDK surfaces
(``SynapContextProvider``, ``SynapHistoryProvider``, ``SynapShortTermContextProvider``)
work there and raising the floor would break existing users for a feature they
are not using.

So the harness modules import through here. On an older install the
``ImportError`` becomes a message naming the version to upgrade to, in the
style MAF uses for its own optional connectors.

Every name is taken from the top-level ``agent_framework`` package, never from
``agent_framework._harness``. The underscore path is private and MAF's own
feature-stage docstring warns that these members may move.
"""

from __future__ import annotations

MINIMUM_HARNESS_VERSION = "1.13"

_MESSAGE = (
    "The Synap harness surfaces need the Microsoft Agent Framework harness API, "
    f"which requires agent-framework>={MINIMUM_HARNESS_VERSION}. "
    "Install it with `pip install 'agent-framework>=" + MINIMUM_HARNESS_VERSION + "'`. "
    "The SDK surfaces (SynapContextProvider, SynapHistoryProvider, "
    "SynapShortTermContextProvider) work on agent-framework>=1.0 and need no upgrade."
)


_REMOVED_MESSAGE = (
    "agent-framework {version} no longer has {names}: Microsoft deprecated the "
    "topic-memory harness (MemoryStore, MemoryContextProvider) and removed it "
    "after 31 Dec 2026. Use SynapAgentFileStore with MAF's FileMemoryProvider "
    "instead, or pin agent-framework to a release that still has {names}."
)

DEFAULT_NAMES = ("AgentFileStore",)


def require_harness(*names: str) -> None:
    """Raise ``ImportError`` with an actionable message if a harness name is absent.

    Each module checks only the names it imports, so the removal of the
    deprecated topic-memory classes (``MemoryStore``, ``MemoryContextProvider``)
    doesn't break ``SynapAgentFileStore``, which needs only ``AgentFileStore``.
    """
    wanted = names or DEFAULT_NAMES
    try:
        import agent_framework
    except ImportError as exc:
        raise ImportError(_MESSAGE) from exc

    missing = [name for name in wanted if not hasattr(agent_framework, name)]
    if not missing:
        return
    if hasattr(agent_framework, "AgentFileStore"):
        # The harness is present, so these names were removed, not "not yet added".
        version = getattr(agent_framework, "__version__", "this release of")
        raise ImportError(
            _REMOVED_MESSAGE.format(version=version, names=", ".join(missing))
        )
    raise ImportError(_MESSAGE)


__all__ = ["require_harness", "MINIMUM_HARNESS_VERSION"]
