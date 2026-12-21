"""Maximem Synap memory provider for Hermes Agent.

Memory for agents you build that serve many people: each person the agent talks
to (on Telegram, Slack, Discord or any other Hermes gateway platform) gets their
own Synap memory, scoped for the account's mode (individual-user or company).

Hermes loads this directory as a memory provider and calls ``register(ctx)``,
which hands Hermes a NEW ``SynapMemoryProvider`` on every call. Nothing is kept
at module level, so one multiplexed gateway can serve several agents safely.

Activate with ``memory.provider: maximem-synap`` and set ``SYNAP_API_KEY``.
"""

from .provider import PROVIDER_NAME, SynapMemoryProvider


def register(ctx):
    """Hermes entry point: register (and return) a fresh provider instance."""
    provider = SynapMemoryProvider()
    ctx.register_memory_provider(provider)
    return provider


__all__ = ["PROVIDER_NAME", "SynapMemoryProvider", "register"]
