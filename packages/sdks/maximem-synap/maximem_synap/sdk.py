"""Main SDK class - the developer-facing interface."""

import asyncio
import contextvars
import json
import logging
import os
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Union

from .config_utils import configure_logging, get_default_storage_path, merge_config
from .registry import SDKRegistry, build_registry_key
from pydantic import ValidationError

from .models.config import SDKConfig, TimeoutConfig, RetryPolicy
from .agent_model import with_agent_model
from .models.context import (
    RESPONSE_SHAPES,
    ContextResponse,
    CompactionResponse,
    CompactionStatusResponse,
    CompactionTriggerResponse,
    ContextForPromptResponse,
    ResponseMetadata,
    UnifiedContextResponse,
    UserProfileModel,
    conversation_state_context,
    document_filters,
    has_query,
    profile_context,
)
from .models.conversations import TranscriptIngestResponse, TranscriptTurn
from .models.enums import CompactionLevel, ContextScope
from .models.errors import (
    SynapError,
    SynapPermanentError,
    AuthenticationError,
    InvalidInputError,
    ContextNotFoundError,
)
from .auth.local_mode import is_local_mode
from .auth.manager import CredentialManager
from .cache.manager import CacheManager, CacheScope
# Imported at module level, not lazily like AnticipationCache below it: a
# rung is computed on every fetch, and an import inside a hot path is a
# dict lookup per call for no benefit.
from .cache.anticipation_cache import rung_key as _rung_key
from .transport.http_client import HTTPTransport
from .transport.grpc_client import GRPCTransport
from .scope_ladder import (
    LADDER_INVALIDATION_MIN_INTERVAL_SECONDS,
    LADDER_RETRY_BACKOFF_SECONDS,
    LADDER_TTL_SECONDS,
    ScopeLadder,
    ladder_from_whoami,
    path_above_identity,
)
from .telemetry.collector import TelemetryCollector, emit_fetch_event, emit_memory_event
from .telemetry.models import TelemetryEventType
from .telemetry.transport import TelemetryTransport
from .utils.correlation import generate_correlation_id
from .utils.validators import (
    normalize_conversation_id,
    validate_conversation_id,
    validate_instance_id,
)
from ._version import __version__
from .memories.interface import MemoriesInterface
from .memories.parts import (
    MAX_STREAM_IMAGE_BYTES,
    STREAM_PARTS_METADATA_KEY,
    FilePart,
    TextPart,
    compact_json as _compact_json,
    has_files as _has_files,
    inline_wire_parts as _inline_wire_parts,
    is_parts as _is_parts,
    join_text as _join_text,
    placeholder_text as _placeholder_text,
    resolve_files as _resolve_files,
    to_parts as _to_parts,
)
from .data.interface import DataInterface
from .facade.instance import InstanceController
from .facade.conversation import ConversationController


logger = logging.getLogger("synap.sdk")

# Every ``style`` / ``format`` a compaction response can be cached under. The
# cache key includes it, so a delete has to name each one.
_PROMPT_CACHE_VARIANTS = ("structured", "narrative", "bullet_points")


def _stored_batch_rows(messages: List[Dict[str, Any]], result: Any) -> List[tuple]:
    """Pair each message a batch write stored with the server's row for it.

    The server's ``results`` holds the messages that were stored, in input
    order, and leaves the failed ones out; those are in ``errors``, each with
    the ``index`` it had in the request. Pairing ``results`` against the whole
    input by position shifts everything after the first failure: the failed
    message is mirrored locally and the last stored one is lost.

    Returns nothing when the two cannot be lined up. Mirroring a guess would
    put a message that does not exist into the caller's next prompt.
    """
    if not isinstance(result, dict):
        return []
    results = result.get("results") or []
    failed = {
        e.get("index") for e in (result.get("errors") or []) if isinstance(e, dict)
    }
    stored = [m for i, m in enumerate(messages) if i not in failed]
    if len(stored) != len(results):
        logger.warning(
            "Batch result does not line up with the request (%d stored, %d results); "
            "not mirroring it locally", len(stored), len(results),
        )
        return []
    return list(zip(stored, results))


def _mirror_text(content: Any, *, what: str) -> Any:
    """The text the local short-term store keeps for a turn.

    A string (or anything else that is not a list) is kept as it is. A list
    of parts becomes its text joined with newlines, each file standing in as
    ``[image: <filename>]``: the store never holds file bytes. Raises
    InvalidInputError for an empty list or a bad part, before anything is
    sent.
    """
    if not _is_parts(content):
        return content
    return _placeholder_text(_to_parts(content, what=what))


def _one_write_landed(in_flight: Dict[str, int], conversation_id: str) -> None:
    conversation_id = normalize_conversation_id(conversation_id)
    remaining = in_flight.get(conversation_id, 0) - 1
    if remaining > 0:
        in_flight[conversation_id] = remaining
    else:
        in_flight.pop(conversation_id, None)

# Event types the server has a reader for. `send_message` refuses anything
# else rather than sending it: an unknown type falls through every classifier
# on the server into UNKNOWN, where it is recorded and acted on by nothing, so
# a typo used to cost the signal and say nothing about it.
KNOWN_EVENT_TYPES = frozenset({
    "user_message",
    "assistant_message",
    "tool_call",
    "tool_result",
    "agent_thinking",
    "context_request",
    "context_fetch",
    "session_start",
    "session_end",
})


def _json_or_text(value: Any) -> str:
    """JSON for whatever serialises, the value's text form for whatever does not.

    ⚠ This was a bare ``json.dumps`` and that lost events. A tool returning a
    pydantic model, a dataclass, a ``datetime``, a numpy array or anything
    holding a reference cycle makes ``json.dumps`` raise, and every integration
    reports through a helper that swallows exceptions on purpose so a telemetry
    call can never break somebody's agent loop. So the exception went nowhere,
    nothing logged above debug, and the whole ``tool_result`` event was never
    sent. Measured under LangGraph, whose ``ToolNode`` hands back a
    ``ToolMessage``: every tool result in the run vanished.

    Losing the exact shape of an object is a far smaller loss than losing the
    event, so this degrades instead of raising. ``default=str`` handles
    unserialisable leaves; the outer fallback handles a cycle, which raises
    ``ValueError`` and which ``default`` cannot help with.
    """
    try:
        return json.dumps(value)
    except (TypeError, ValueError):
        pass
    try:
        return json.dumps(value, default=str)
    except (TypeError, ValueError):
        return str(value)


def _build_anticipation_response(
    bundle: Dict,
    correlation_id: str,
    start_time: datetime,
    scope: str,
    mode: str,
    telemetry_collector,
    response_shape: str = "by_type",
) -> ContextResponse:
    """Convert an anticipated bundle to a ContextResponse.

    Shared helper used by all scope fetch methods when the anticipation
    cache returns a hit.

    A hit is not one server bundle: the cache picks its best-matching items
    from every stored bundle. So a ranked hit is ordered by each item's own
    `rank_score`, which the server sends on every prefetched item, rather than
    by any one bundle's order (``ContextResponse.from_cloud_response``).
    """
    items_by_type = bundle.get("items_by_type", {})
    context_data = {ctx_type: items for ctx_type, items in items_by_type.items()}
    if bundle.get("conversation_context"):
        context_data["conversation_context"] = bundle["conversation_context"]
    metadata = ResponseMetadata(
        correlation_id=correlation_id,
        ttl_seconds=0,
        source="anticipation",
        retrieved_at=datetime.now(timezone.utc),
    )
    latency_ms = int((datetime.now(timezone.utc) - start_time).total_seconds() * 1000)
    emit_fetch_event(
        telemetry_collector,
        scope=scope,
        correlation_id=correlation_id,
        latency_ms=latency_ms,
        cache_hit=True,
        mode=mode,
        cache_origin="anticipation_cache",
    )
    return ContextResponse.from_cloud_response(
        context_data, metadata, response_shape=response_shape)


async def _emit_context_fetch_event(
    sdk: "MaximemSynapSDK",
    scope: str,
    search_query: Optional[List[str]],
    types: Optional[List[str]],
    mode: str,
    source: str,
    items_count: int,
    conversation_id: str = "",
    user_id: str = "",
    customer_id: str = "",
) -> None:
    """Emit a context_fetch event over the gRPC stream (fire-and-forget)."""
    try:
        if not sdk.instance.is_listening:
            return
        await sdk.instance._controller._transport.send({
            "event_type": "context_fetch",
            "content": "",
            "role": "system",
            "conversation_id": conversation_id,
            "user_id": user_id,
            "customer_id": customer_id,
            "session_id": "",
            "search_queries": search_query or [],
            "context_types": types or [],
            "metadata": {
                "source": source,
                "items_count": str(items_count),
                "mode": mode,
                "scope": scope,
            },
        })
    except Exception as e:
        logger.debug("context_fetch emit failed (non-fatal): %s", e)


async def _emit_context_used_event(
    sdk,
    *,
    bundle_id: str,
    served_item_ids: List[str],
    scope: str,
    conversation_id: str = "",
    user_id: str = "",
    customer_id: str = "",
    source_bundle_ids: Optional[List[str]] = None,
    search_query: Optional[List[str]] = None,
) -> None:
    """Emit a context_used event over the Listen stream (fire-and-forget).

    Fired by each fetch() path after a successful anticipation cache hit.
    Drives the server's learning loop: per-prefetch outcome scoring,
    per-pattern hit rates, per-query-family priors. Privacy: no raw user
    prompt content is sent — only ids and scope.

    It is also how the server learns the fetch happened at all, since a hit
    never reaches the fetch route, so it carries how many distinct search
    queries the fetch had. The count only, for the privacy rule above.
    """
    try:
        # Sent while a stream exists, connected or reconnecting: the transport
        # holds the report until the stream is back (send_context_used). With
        # no stream at all (listen never started, or stopped) nothing was
        # prefetched, so there is no hit to report.
        transport = getattr(getattr(sdk.instance, "_controller", None), "_transport", None)
        if transport is None:
            return
        await transport.send_context_used(
            bundle_id=bundle_id,
            conversation_id=conversation_id,
            user_id=user_id,
            customer_id=customer_id,
            served_item_ids=served_item_ids,
            scope=scope,
            source_bundle_ids=source_bundle_ids or [],
            query_count=len(dict.fromkeys(q for q in (search_query or []) if q)),
        )
    except Exception as e:
        logger.debug("context_used emit failed (non-fatal): %s", e)


async def _emit_context_assembled_event(
    sdk: "MaximemSynapSDK",
    *,
    correlation_id: str,
    response: Any,
    scope: str,
    start_time: datetime,
    conversation_id: str = "",
    user_id: str = "",
    customer_id: str = "",
    assembly_source_override: Optional[str] = None,
) -> None:
    """Emit a ContextAssembledEvent recording what the SDK actually composed.

    Fire-and-forget. The server's finalize-on-timeout watcher backfills a
    synthetic audit row if no event arrives within the configured window
    (default 10s), so this never blocks the user-facing fetch.

    Args:
        response: Either a ``ContextResponse`` (single-scope fetch) or
            ``UnifiedContextResponse`` (sdk.fetch). The helper introspects
            common attributes to extract item ids and ST metadata.
        scope: ``"conversation" | "user" | "customer" | "client" | "unified"``.
        assembly_source_override: When set, wins over ``response.metadata.source``.
            Use for response shapes that don't carry a metadata.source field
            (e.g. ``ContextForPromptResponse`` from ``get_context_for_prompt``)
            so the audit row can still distinguish ``sdk_authoritative`` /
            ``http_cache`` / ``cloud`` branches.
    """
    try:
        if not sdk.instance.is_listening:
            return
        # Telemetry off: send no audit event. The server's watcher records
        # its own snapshot of the fetch instead.
        if not sdk._is_telemetry_enabled():
            return

        # Collect final item ids across the standard memory categories.
        final_ids: List[str] = []
        for attr in ("facts", "preferences", "episodes", "emotions", "temporal_events"):
            items = getattr(response, attr, None) or []
            for it in items:
                iid = getattr(it, "id", None) or getattr(it, "item_id", None)
                if iid:
                    final_ids.append(str(iid))

        # ST composition (read from the SDK store when present; falls back
        # to the conversation_context field on the response).
        compaction_id = ""
        recent_turn_count = 0
        end_ts_iso = ""
        if conversation_id:
            try:
                entry = sdk._st_store.get(conversation_id)
                if entry is not None:
                    compaction_id = entry.compaction_id or ""
                    recent_turn_count = len(entry.recent_turns)
                    end_ts_iso = (
                        entry.end_timestamp.isoformat() if entry.end_timestamp else ""
                    )
            except Exception:
                pass
        if not compaction_id:
            cc = getattr(response, "conversation_context", None)
            if cc is not None:
                compaction_id = getattr(cc, "compaction_id", "") or ""
                end_ts_iso = (
                    getattr(cc, "compacted_at", "") or ""
                )
                try:
                    recent_turn_count = len(getattr(cc, "recent_turns", []) or [])
                except Exception:
                    recent_turn_count = 0

        # Token count: best-effort — pydantic models may expose
        # ``total_tokens`` either on the top-level response or under
        # metadata; default to 0 when unknown.
        final_total_tokens = (
            int(getattr(response, "total_tokens", 0) or 0)
            or int(getattr(getattr(response, "metadata", None), "total_tokens", 0) or 0)
        )

        source = assembly_source_override or (
            getattr(getattr(response, "metadata", None), "source", "")
            or "cloud"
        )
        # ResponseMetadata uses 'cache' as a shorthand for the local HTTP
        # cache; map it to the explicit name we use in the proto.
        if source == "cache":
            source = "http_cache"
        if source in ("anticipation_cache", "http_cache", "sdk_authoritative"):
            cache_hit = True
        else:
            cache_hit = bool(getattr(getattr(response, "metadata", None), "cache_hit", False))

        duration_ms = int(
            (datetime.now(timezone.utc) - start_time).total_seconds() * 1000
        )

        await sdk.instance._controller._transport.send_context_assembled(
            correlation_id=correlation_id,
            conversation_id=conversation_id,
            user_id=user_id,
            customer_id=customer_id,
            final_item_ids=final_ids,
            final_total_tokens=final_total_tokens,
            compaction_id=compaction_id,
            recent_turn_count=recent_turn_count,
            compaction_end_timestamp=end_ts_iso,
            assembly_source=source,
            assembly_duration_ms=duration_ms,
            cache_hit=cache_hit,
            sdk_version=__version__,
        )
    except Exception as e:
        logger.debug("context_assembled emit failed (non-fatal): %s", e)


def _should_skip_server_st(sdk: "MaximemSynapSDK", conversation_id: Optional[str]) -> bool:
    """Return True when the SDK has a warm enough ShortTermContextStore
    entry for the conversation that we can skip server-side ST assembly.

    Warm = a previous ``compaction_update`` bundle landed for this
    conversation (so the cache holds a real summary, not just locally
    appended raw turns) and the entry holds every message the server does.
    Without that we still need the server's summary.

    Off when ``sdk_st_authoritative`` flag is false. Off when no
    conversation id is supplied (other-scoped fetches without a
    conversation can't be merged locally).
    """
    if not conversation_id:
        return False
    if not sdk._is_st_authoritative():
        return False
    entry = sdk._st_store.get(conversation_id)
    # Complete, not merely present: an entry that is missing turns would have
    # the server skip the very assembly that could supply them.
    return entry is not None and entry.has_compaction() and entry.is_complete()


# Conv-ctx budget the server applies to ``recent_turns`` before returning them
# (the budget trim in retrieval_manager.py). The overlay re-applies it [C2] so a
# long pre-compaction local tail can't silently re-inflate the prompt past what
# the server would have allowed. ~4 chars/token, matching server-side heuristics.
# The values `configure()` accepts for these two settings.
LOG_LEVELS = ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL")
CACHE_BACKENDS = ("sqlite", None)

# The roles the server accepts on a recorded message (RecordMessageRequest.role).
MESSAGE_ROLES = ("user", "assistant")

# The styles the server renders (CompactedContext.get_injection_format).
PROMPT_STYLES = ("structured", "narrative", "bullet_points")

_ST_OVERLAY_MAX_TURNS = 20
_ST_OVERLAY_TOKEN_BUDGET = 2000


def _budget_recent_turns(turns: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Cap the verbatim tail to the server's ``recent_turns`` window (20) and
    then drop oldest turns until it fits the conv-ctx token budget [C2]."""
    turns = list(turns)[-_ST_OVERLAY_MAX_TURNS:]

    def _est_tokens(t: Dict[str, Any]) -> int:
        content = t.get("content") or ""
        return max(1, len(str(content)) // 4)

    total = sum(_est_tokens(t) for t in turns)
    while turns and total > _ST_OVERLAY_TOKEN_BUDGET:
        total -= _est_tokens(turns[0])
        turns.pop(0)
    return turns


def _overlay_prompt_recent_messages(
    sdk: "MaximemSynapSDK",
    response: "ContextForPromptResponse",
    conversation_id: Optional[str],
) -> "ContextForPromptResponse":
    """``response`` with the turns this process sent that the server's answer
    does not list yet (read-your-writes for ``get_context_for_prompt``).

    A turn sent on the stream is written by the server a moment later, and the
    answer (or the five-minute cached copy of it) may have been built before.
    The local short-term store holds the turn; the ones that come after
    everything the server listed are appended to ``recent_messages`` and the
    counts follow. Same matching as ``fetch``'s overlay when the local list is
    not the whole conversation (``turns_after``: by position and text, never by
    clock), and the same kill-switch (``_is_st_verbatim_overlay``).

    Returns a copy; the cached answer is never touched. ``formatted_context``
    and ``context_block`` stay the server's: the block is the compaction alone,
    and ``formatted_context`` is the server's rendering. Never raises.
    """
    if not conversation_id:
        return response
    try:
        if not sdk._is_st_verbatim_overlay():
            return response
        entry = sdk._st_store.get(conversation_id)
        if entry is None or not entry.recent_turns:
            return response
        server_compaction = getattr(response, "compaction_id", None)
        if server_compaction and server_compaction != entry.compaction_id:
            # The local tail follows a different summary: turns it holds may
            # already be inside the server's compaction. Leave the answer alone.
            return response

        from .cache.short_term_store import turns_after
        from .models.context import RecentMessage

        server_turns = [
            {"role": m.role, "content": m.content, "timestamp": m.timestamp}
            for m in (response.recent_messages or [])
        ]
        newer = turns_after(list(entry.recent_turns), server_turns)
        newer = [t for t in newer if t.get("role") in ("user", "assistant")]
        if not newer:
            return response
        added = [
            RecentMessage(
                role=t["role"],
                content=t.get("content", ""),
                timestamp=t.get("timestamp") or datetime.now(timezone.utc).isoformat(),
                message_id=t.get("message_id") or f"local-{i}",
            )
            for i, t in enumerate(newer)
        ]
        return response.model_copy(update={
            "recent_messages": list(response.recent_messages or []) + added,
            "recent_message_count": (response.recent_message_count or 0) + len(added),
            "total_message_count": (response.total_message_count or 0) + len(added),
        })
    except Exception as e:  # noqa: BLE001 - never break the read
        logger.warning("get_context_for_prompt overlay failed (answer unchanged): %s", e)
        return response


def _overlay_local_recent_turns(
    sdk: "MaximemSynapSDK",
    response: Any,
    conversation_id: Optional[str],
) -> None:
    """Overlay the SDK's local verbatim short-term tail onto ``response``
    (read-your-writes).

    When the SDK holds locally-appended turns for this conversation (because it
    just emitted them via ``record_message``/``send_message``), serve them as
    ``conversation_context.recent_turns`` so a fast follow-up reflects the
    just-said turn instead of the server's async-lagged buffer.

    Design (docs/internal/short_term_context_freshness_plan.md):
      * **Verbatim tail = local store, wholesale, when it is the whole
        conversation.** The local store is a single ordered append-log per
        conversation (no internal duplicates, one clock), so we *replace* the
        server's ``recent_turns`` with it rather than union+dedup — removing
        the cross-clock dedup hazard entirely [C3/C4]. That holds only while
        the store holds every message the server does
        (``CachedShortTermContext.is_complete()``). When it does not (a
        restart, an eviction, another process writing), the server's turns are
        kept and the local list adds only the turns that come after them,
        matched by position and text, not by clock.
      * **Compacted fields stay server-authoritative.** ``summary`` /
        ``current_state`` / ``key_extractions`` / ``compaction_id`` are kept from
        the server's response when present, and fall back to the local entry
        only when the server omitted them (the skip-server-ST path). So the
        seeded semantic recall the server returns is preserved; only the
        verbatim tail is refreshed.
      * **Token re-budget [C2].** Capped at 20 turns AND trimmed to the server's
        conv-ctx token budget so the tail can't silently re-inflate the prompt.
      * **No-op when cold.** No local entry → the server's response is returned
        untouched (graceful fallback; fresh SDK or post-restart).

    Runs on every fetch branch (cloud, http-cache, anticipation), independent of
    ``_should_skip_server_st`` and of ``has_compaction()`` — that is the fix: the
    pre-compaction window is exactly when the playground's fast follow-ups happen.
    Defensive: never raises into the fetch path.
    """
    if not conversation_id:
        return
    try:
        entry = sdk._st_store.get(conversation_id)
    except Exception:
        return
    if entry is None:
        # Cold store: nothing locally; leave the server's response as-is.
        return
    try:
        existing_cc = getattr(response, "conversation_context", None)

        # Server returned a conversation_context AND the overlay is disabled
        # (kill-switch): leave it exactly as the server sent it. When the server
        # omitted it (skip-server-ST path), we still splice from local below so
        # that optimization keeps working regardless of the overlay switch.
        if existing_cc is not None and not sdk._is_st_verbatim_overlay():
            return

        from .models.context import ConversationContextModel

        def _field(obj: Any, name: str) -> Any:
            if obj is None:
                return None
            if isinstance(obj, dict):
                return obj.get(name)
            return getattr(obj, name, None)

        # Which turns the tail is built from. The local list replaces the
        # server's only when it is known to be the whole conversation and to
        # follow the same summary the server sent. Otherwise the server's
        # turns stand, and the local list adds only what comes after them.
        # A process that has just restarted holds one turn, and replacing the
        # server's list with it dropped every turn before the restart.
        server_compaction = _field(existing_cc, "compaction_id")
        local_is_whole = entry.is_complete() and (
            not server_compaction or server_compaction == entry.compaction_id
        )
        if existing_cc is None or local_is_whole:
            source_turns = list(entry.recent_turns)
        else:
            from .cache.short_term_store import turns_after

            server_turns = [
                {
                    "role": _field(t, "role") or "user",
                    "content": _field(t, "content") or "",
                    "timestamp": _field(t, "timestamp"),
                }
                for t in (_field(existing_cc, "recent_turns") or [])
            ]
            source_turns = server_turns + turns_after(entry.recent_turns, server_turns)

        local_turns: List[Dict[str, Any]] = []
        for t in source_turns:
            ts = t.get("timestamp")
            if isinstance(ts, datetime):
                ts = ts.isoformat()
            local_turns.append({
                "role": t.get("role", "user"),
                "content": t.get("content", ""),
                "timestamp": ts,
            })
        local_turns = _budget_recent_turns(local_turns)

        merged = ConversationContextModel(
            summary=_field(existing_cc, "summary") or entry.summary,
            current_state=_field(existing_cc, "current_state") or dict(entry.current_state or {}),
            key_extractions=_field(existing_cc, "key_extractions") or dict(entry.key_extractions or {}),
            recent_turns=local_turns,
            compaction_id=_field(existing_cc, "compaction_id") or entry.compaction_id,
            compacted_at=(
                _field(existing_cc, "compacted_at")
                or (entry.compacted_at.isoformat() if entry.compacted_at else None)
            ),
            conversation_id=conversation_id,
        )
        response.conversation_context = merged
    except Exception as e:
        logger.warning("Failed to overlay local recent_turns: %s", e)


def _dispatch_compaction_subscribers(
    sdk: "MaximemSynapSDK",
    conversation_id: str,
    bundle_dict: Dict[str, Any],
) -> None:
    """Invoke every subscriber registered for this conversation_id with the
    fired bundle. Both sync and async callables are accepted; async ones are
    scheduled via ``asyncio.create_task``. Exceptions are caught and logged
    so a single misbehaving subscriber can't break the gRPC reader loop or
    the other subscribers.
    """
    if not conversation_id:
        return
    conversation_id = normalize_conversation_id(conversation_id)
    with sdk._compaction_subscribers_lock:
        callbacks = list(sdk._compaction_subscribers.get(conversation_id, []))
    if not callbacks:
        return
    for cb in callbacks:
        try:
            if asyncio.iscoroutinefunction(cb):
                try:
                    asyncio.create_task(cb(bundle_dict))
                except RuntimeError:
                    # No running loop (sync caller dispatching into async cb).
                    logger.debug(
                        "compaction subscriber %r is async but no event loop "
                        "is running; skipping", cb,
                    )
            else:
                cb(bundle_dict)
        except Exception as e:
            logger.warning(
                "compaction subscriber %r raised on dispatch: %s", cb, e,
            )


# Set inside the task that races a borderline cache match against the
# server, so the fetch it re-enters goes to the network and does not answer
# itself from the cache it is racing.
_SKIP_ANTICIPATION: "contextvars.ContextVar[bool]" = contextvars.ContextVar(
    "synap_skip_anticipation", default=False)


async def _race_borderline(anticipated: Optional[Dict[str, Any]], network) -> Optional[Any]:
    """For a borderline match (the cache matched, but below the sure bar), ask
    the server too and return its response if it arrives within
    ``semantic_match.race_deadline_ms``; None means serve the cached match.
    A late server call finishes in the background (its answer warms the
    local cache). A sure match, or no match, is not raced."""
    if not anticipated or anticipated.get("_match_band") != "borderline":
        return None
    from .behavior import semantic_match_params

    async def run():
        _SKIP_ANTICIPATION.set(True)
        return await network()

    task = asyncio.ensure_future(run())
    try:
        return await asyncio.wait_for(
            asyncio.shield(task), float(semantic_match_params()["race_deadline_ms"]) / 1000.0)
    except asyncio.TimeoutError:
        task.add_done_callback(lambda t: t.cancelled() or t.exception())
        return None
    except Exception:  # noqa: BLE001 — the server failing leaves the cached match
        return None


def _extract_served_item_ids(anticipated: Dict) -> List[str]:
    """Pull item ids out of an anticipation cache lookup result."""
    ids: List[str] = []
    seen = set()
    for item in anticipated.get("items") or []:
        iid = item.get("item_id") or item.get("id") or ""
        if iid and iid not in seen:
            seen.add(iid)
            ids.append(iid)
    return ids


def _default_tool_description(scope: str) -> str:
    """Default LLM-facing description for the ``as_tool`` helper. Phrased to
    prime the agent to call it for context retrieval."""
    base = (
        "Retrieve stored context (facts, preferences, recent episodes, "
        "emotions, temporal events) from Synap memory."
    )
    if scope == "conversation":
        return (
            base + " Scoped to a specific conversation. Call this when you "
            "need facts already established in the current conversation, "
            "or to reload context after a topic shift."
        )
    if scope == "user":
        return (
            base + " Scoped to the user's long-term memory. Call this when "
            "you need to recall who the user is, their preferences, or "
            "their history across conversations."
        )
    if scope == "customer":
        return (
            base + " Scoped to the customer/organization. Call this when "
            "you need facts about the customer org rather than an individual."
        )
    if scope == "client":
        return (
            base + " Scoped to the integrating client/product. Call this for "
            "product-level knowledge (e.g. policies, documentation)."
        )
    return (
        base + " Cross-scope: merges conversation, user, customer, and "
        "client memory in one call. Call this at the start of a turn when "
        "you need general grounding before responding."
    )


def _tool_input_schema(scope: str, *, has_conversation_id: bool) -> Dict[str, Any]:
    """JSON-Schema for the LLM-callable arguments. Scope ids closed over by
    ``as_tool`` are NOT in the schema — the LLM only chooses runtime args
    (query, types, limits)."""
    props: Dict[str, Any] = {
        "search_query": {
            "type": "array",
            "items": {"type": "string"},
            "description": (
                "Optional list of search queries describing what context "
                "you need. Free-form natural language is fine. Omit to "
                "retrieve the most relevant recent context."
            ),
        },
        "max_results": {
            "type": "integer",
            "minimum": 1,
            "maximum": 50,
            "description": "Maximum items to return (default 10).",
        },
        "types": {
            "type": "array",
            "items": {
                "type": "string",
                "enum": ["facts", "preferences", "episodes", "emotions", "temporal_events"],
            },
            "description": (
                "Filter to specific memory categories. Omit to retrieve all."
            ),
        },
        "mode": {
            "type": "string",
            "enum": ["fast", "accurate"],
            "description": (
                "Retrieval mode. 'fast' = low-latency (~50ms); 'accurate' = "
                "LLM-decomposed multi-query (~200-500ms). Default 'fast'."
            ),
        },
        "precision_level": {
            "type": "string",
            "enum": ["high", "medium"],
            "description": (
                "Result filtering precision. 'high' (default) applies an extra "
                "relevance-refinement pass; 'medium' skips it for faster, less "
                "precisely filtered results (recall unaffected)."
            ),
        },
    }
    if scope == "conversation" and not has_conversation_id:
        # Closed-over conversation_id wasn't provided; LLM must supply per call.
        props["conversation_id"] = {
            "type": "string",
            "description": "The conversation id to fetch context for.",
        }
        required = ["conversation_id"]
    else:
        required = []
    return {
        "type": "object",
        "properties": props,
        "required": required,
        "additionalProperties": False,
    }


async def _invoke_scope_fetch(
    *,
    sdk: "MaximemSynapSDK",
    scope: str,
    user_id: Optional[str],
    customer_id: Optional[str],
    conversation_id: Optional[str],
    call_args: Dict[str, Any],
    scope_path: Optional[Dict[str, str]] = None,
) -> Dict[str, Any]:
    """Dispatch into the right scope's fetch with closed-over ids merged in.

    Returns a plain dict (not a Pydantic model) so the host runtime can
    JSON-serialize directly into the LLM's tool-result message.
    """
    search_query = call_args.get("search_query")
    max_results = int(call_args.get("max_results") or 10)
    types = call_args.get("types")
    mode = str(call_args.get("mode") or "fast")
    precision_level = str(call_args.get("precision_level") or "high")
    call_conv_id = call_args.get("conversation_id") or conversation_id
    # Closed over, never read from call_args: the model cannot change it.
    path_kw: Dict[str, Any] = {"scope_path": scope_path} if scope_path else {}

    if scope == "unified":
        response = await sdk.fetch(
            conversation_id=call_conv_id,
            user_id=user_id,
            customer_id=customer_id,
            search_query=search_query,
            max_results=max_results,
            types=types,
            mode=mode,
            precision_level=precision_level,
            **path_kw,
        )
        return {
            "formatted_context": response.formatted_context,
            "scopes_queried": response.scopes_queried,
            "total_items": response.total_items,
        }

    if scope == "conversation":
        if not call_conv_id:
            return {"error": "conversation_id is required", "items": []}
        response = await sdk.conversation.context.fetch(
            conversation_id=call_conv_id,
            search_query=search_query,
            max_results=max_results,
            types=types,
            mode=mode,
            precision_level=precision_level,
            user_id=user_id,
            **path_kw,
        )
    elif scope == "user":
        response = await sdk.user.context.fetch(
            user_id=user_id,
            conversation_id=call_conv_id,
            search_query=search_query,
            max_results=max_results,
            types=types,
            mode=mode,
            precision_level=precision_level,
            customer_id=customer_id,
            **path_kw,
        )
    elif scope == "customer":
        response = await sdk.customer.context.fetch(
            customer_id=customer_id,
            conversation_id=call_conv_id,
            search_query=search_query,
            max_results=max_results,
            types=types,
            mode=mode,
            precision_level=precision_level,
            **path_kw,
        )
    else:  # client
        response = await sdk.client.context.fetch(
            conversation_id=call_conv_id,
            search_query=search_query,
            max_results=max_results,
            types=types,
            mode=mode,
            precision_level=precision_level,
            **path_kw,
        )

    return {
        "facts": [f.model_dump() if hasattr(f, "model_dump") else f for f in response.facts],
        "preferences": [
            p.model_dump() if hasattr(p, "model_dump") else p for p in response.preferences
        ],
        "episodes": [e.model_dump() if hasattr(e, "model_dump") else e for e in response.episodes],
        "emotions": [
            em.model_dump() if hasattr(em, "model_dump") else em for em in response.emotions
        ],
        "temporal_events": [
            te.model_dump() if hasattr(te, "model_dump") else te
            for te in response.temporal_events
        ],
    }


def _merge_user_summary_into_response(
    response: ContextResponse,
    summary_bundle: Dict,
    max_summary_items: int = 3,
) -> ContextResponse:
    """Merge items from a user summary bundle into an existing response."""
    _TYPE_TO_ATTR = {
        "facts": "facts",
        "preferences": "preferences",
        "episodes": "episodes",
        "emotions": "emotions",
        "temporal_events": "temporal_events",
    }
    summary_items = summary_bundle.get("items_by_type", {})
    for ctx_type, items in summary_items.items():
        attr_name = _TYPE_TO_ATTR.get(ctx_type)
        if attr_name is None or not isinstance(items, list):
            continue
        existing = getattr(response, attr_name)
        existing_ids = {item.id for item in existing}
        new_raw = [
            item for item in items
            if isinstance(item, dict) and item.get("item_id") not in existing_ids
        ][:max_summary_items]
        if not new_raw:
            continue
        normalized = [
            {
                "id": item.get("item_id", item.get("id", "")),
                "content": item.get("content", ""),
                "confidence": item.get("confidence", 0.0),
                "source": item.get("source", ""),
                "category": item.get("context_type", item.get("category", "")),
                "emotion_type": item.get("context_type", item.get("emotion_type", "")),
                "strength": item.get("strength", item.get("confidence", 0.0)),
                "summary": item.get("summary", item.get("content", "")),
                "significance": item.get("significance", item.get("confidence", 0.0)),
                "intensity": item.get("intensity", item.get("confidence", 0.0)),
                "context": item.get("context", item.get("content", "")),
                "participants": item.get("participants", []),
                "extracted_at": item.get("extracted_at") or item.get("created_at"),
                "occurred_at": item.get("occurred_at") or item.get("extracted_at") or item.get("created_at"),
                "detected_at": item.get("detected_at") or item.get("extracted_at") or item.get("created_at"),
                "metadata": item.get("metadata", {}),
                "event_date": item.get("event_date"),
                # The day it was said, which is not the day it happened.
                # Dropping it here would make every typed item built
                # through this path carry no date whenever the turn
                # stated no event date.
                "said_at": item.get("said_at"),
                "valid_until": item.get("valid_until"),
                "temporal_category": item.get("temporal_category"),
                "temporal_confidence": item.get("temporal_confidence", 0.0),
            }
            for item in new_raw
        ]
        typed_chunk = ContextResponse.from_cloud_response(
            {ctx_type: normalized}, response.metadata
        )
        existing.extend(getattr(typed_chunk, attr_name))
    return response


def _count_context_items(response: ContextResponse) -> int:
    return (
        len(response.facts)
        + len(response.preferences)
        + len(response.episodes)
        + len(response.emotions)
        + len(response.temporal_events)
    )


def _validate_search_query_input(search_query: Any) -> None:
    """Reject malformed queries before a no-query response can bypass the API.

    The server accepts an optional list of strings.  The no-query fast path is
    deliberately local, so it must apply that same shape check itself rather
    than treating a malformed value as an empty list.
    """
    if search_query is None:
        return
    if not isinstance(search_query, list) or any(not isinstance(query, str) for query in search_query):
        raise InvalidInputError("search_query must be an array of strings when provided")


class MaximemSynapSDK:
    """Synap SDK - Agentic Context Management.

    Usage:
        sdk = MaximemSynapSDK()  # reads SYNAP_API_KEY from env
        await sdk.initialize()

        # Fetch context
        ctx = await sdk.conversation.context.fetch(conversation_id="...")

        # Compact context
        compacted = await sdk.conversation.context.compact(conversation_id="...")

        # Listen to agent activity
        await sdk.instance.listen()
    """

    # The instance's scoping mode, learned from whoami on initialize(). None
    # until then, and None against a server that does not report it.
    _user_context_isolation: Optional[str] = None

    # The scope ladder, loaded lazily by get_scope_ladder(). Class-level
    # defaults so an SDK that never asked for it carries nothing.
    _scope_ladder: Optional[ScopeLadder] = None
    # Loaded is separate from the value: "the server does not say" (None) is an
    # answer too, and is cached for the same 300 s.
    _scope_ladder_loaded: bool = False
    _scope_ladder_expires_at: float = 0.0   # on _scope_ladder_clock
    _scope_ladder_retry_at: float = 0.0     # no re-read before this
    # Bumped by every invalidation. A read that started under an older number
    # is not stored when it finishes.
    _scope_ladder_generation: int = 0
    _scope_ladder_invalidated: bool = False
    _scope_ladder_invalidation_read_at: float = float("-inf")
    # (task, generation, loop, keep_on_failure) of the read in flight, shared by
    # concurrent callers with the same failure rule.
    _scope_ladder_inflight: Optional[tuple] = None
    # Injectable so tests need no sleeps.
    _scope_ladder_clock: Callable[[], float] = staticmethod(time.monotonic)

    def __init__(
        self,
        instance_id: str = "",
        api_key: Optional[str] = None,
        config: Optional[SDKConfig] = None,
        _force_new: bool = False,
    ):
        """Create or get SDK instance.

        Args:
            instance_id: Optional instance ID. If omitted, resolved from the
                API key on initialize() via GET /api/v1/auth/whoami, and the
                singleton is keyed on the API key instead.
            api_key: Synap API key. If omitted, read from SYNAP_API_KEY env var.
            config: Optional configuration overrides.
            _force_new: Force create new instance (for testing).
        """
        # Check singleton registry. Keyed on the explicit instance_id when
        # there is one, on the credential otherwise — see build_registry_key.
        registry_key = build_registry_key(instance_id, api_key)
        if not _force_new:
            existing = SDKRegistry.get(registry_key)
            if existing is not None:
                # Handing back an SDK built on a *different* credential than
                # the caller just supplied. Only reachable on the explicit
                # instance_id path, where the id is the identity and the key
                # is not part of it, so the key passed here is discarded. The
                # caller has no other way to find that out: the returned
                # object looks exactly like the one they asked for.
                requested = api_key or os.environ.get("SYNAP_API_KEY", "")
                incumbent = existing._api_key or os.environ.get("SYNAP_API_KEY", "")
                if requested and incumbent and requested != incumbent:
                    logger.warning(
                        "Instance %s is already running in this process on a different "
                        "API key. The key passed here is ignored; this SDK will "
                        "authenticate as the existing one. Rotating a key this way has "
                        "no effect. Construct with api_key= and no instance_id to get "
                        "an SDK on your own credential.",
                        registry_key,
                    )
                # Return existing instance - copy its state
                self.__dict__ = existing.__dict__
                return

        # The slot this SDK actually occupies, so shutdown() removes the entry
        # it created rather than one derived from a since-resolved instance_id.
        # None for _force_new instances: they are never registered, so they
        # have nothing to remove.
        self._registry_key: Optional[str] = None if _force_new else registry_key
        # Extra slots this SDK answers to. initialize() adds the resolved
        # instance_id here once whoami returns it, so constructing by that id
        # finds this SDK instead of building a second one.
        self._registry_alias_keys: List[str] = []
        self.instance_id = instance_id or os.environ.get("SYNAP_INSTANCE_ID", "")
        validate_instance_id(self.instance_id)
        self._api_key = api_key
        # A copy: the env fallbacks below fill fields in, and they used to fill
        # them into the caller's object, so a config shared between clients
        # changed after the first one was built.
        self._config = config.model_copy(deep=True) if config is not None else SDKConfig()
        # Env-var fallbacks for transport endpoints. Priority:
        # explicit SDKConfig field > env var > hardcoded transport default.
        # Lets clients point a fresh SDK at staging/dev without instantiating
        # SDKConfig — matches the SYNAP_API_KEY / SYNAP_INSTANCE_ID pattern.
        if self._config.api_base_url is None:
            env_base = os.environ.get("SYNAP_BASE_URL", "").strip()
            if env_base:
                self._config.api_base_url = env_base
        if self._config.grpc_host is None:
            env_host = os.environ.get("SYNAP_GRPC_HOST", "").strip()
            if env_host:
                self._config.grpc_host = env_host
        if self._config.grpc_port is None:
            env_port = os.environ.get("SYNAP_GRPC_PORT", "").strip()
            if env_port:
                try:
                    self._config.grpc_port = int(env_port)
                except ValueError:
                    logger.warning(
                        "Ignoring non-integer SYNAP_GRPC_PORT=%r", env_port
                    )
        if self._config.grpc_use_tls is None:
            env_tls = os.environ.get("SYNAP_GRPC_USE_TLS", "").strip().lower()
            if env_tls in {"1", "true", "yes", "on"}:
                self._config.grpc_use_tls = True
            elif env_tls in {"0", "false", "no", "off"}:
                self._config.grpc_use_tls = False
        self._initialized = False

        # Components (initialized lazily or in initialize())
        self._credential_manager: Optional[CredentialManager] = None
        self._cache_manager: Optional[CacheManager] = None
        self._http_transport: Optional[HTTPTransport] = None
        self._grpc_transport: Optional[GRPCTransport] = None
        self._telemetry_collector: Optional[TelemetryCollector] = None
        self._telemetry_transport: Optional[TelemetryTransport] = None
        self._local_mode = False
        self._client_id: Optional[str] = None

        from .cache.anticipation_cache import AnticipationCache
        from .cache.short_term_store import ShortTermContextStore
        self._anticipation_cache = AnticipationCache()
        # SDK-authoritative short-term context store (gated by the
        # `sdk_st_authoritative` server-side feature flag — see
        # docs/internal/sdk_authoritative_short_term_context_plan.md).
        # Populated by `compaction_update` bundles arriving on the Listen
        # stream and by local `record_message`/`send_message` appends.
        self._st_store = ShortTermContextStore()
        # Every raw turn, kept past compaction for local search
        # (cache/turn_store.py). In memory until initialize() knows where the
        # instance's cache directory is.
        from .cache.turn_store import TurnStore
        self._turn_store = TurnStore()
        self._st_store.attach_archive(self._turn_store)
        # A local embedding model for history search (P6); None = keywords only.
        self._local_encoder = None
        self._backfill_after: Dict[str, float] = {}
        # Cached server-decided value of the feature flag, keyed by
        # instance_id. None = not-yet-checked. Refreshed opportunistically
        # via `_refresh_st_authoritative_flag()`.
        self._st_authoritative_enabled: Optional[bool] = None
        # conversation_id -> REST writes this process has sent and not yet
        # mirrored into the ST store. Lets the store tell two of its own
        # concurrent writes apart from a second writer.
        self._st_writes_in_flight: Dict[str, int] = {}

        # Phase 4 — typed compaction-update subscribers (per-conversation
        # callbacks fired when a `compaction_update` bundle arrives on the
        # Listen stream). Keyed by conversation_id → list of callables.
        # Maintained by ConversationContextInterface.subscribe_to_compaction_updates;
        # dispatched from InstanceInterface._handle_anticipated_bundle.
        self._compaction_subscribers: Dict[str, List[Callable[[Dict[str, Any]], Any]]] = {}
        self._compaction_subscribers_lock = threading.RLock()

        self._turn_counters: Dict[str, int] = {}
        self._user_summary_interval: int = 5

        # Sub-interfaces
        self.conversation = ConversationInterface(self)
        self.user = UserInterface(self)
        self.customer = CustomerInterface(self)
        self.client = ClientInterface(self)
        self.instance = InstanceInterface(self)
        self.cache = CacheInterface(self)
        self.memories = MemoriesInterface(self)
        self.data = DataInterface(self)

        from .documents import DocumentsInterface
        self.documents = DocumentsInterface(self)

        from .knowledge import KnowledgeInterface
        self.knowledge = KnowledgeInterface(self)

        # Credits is attached lazily so circular imports don't bite
        # (credits.py imports MaximemSynapSDK via TYPE_CHECKING only).
        from .credits import CreditsInterface
        self.credits = CreditsInterface(self)

        from .maca import MacaInterface
        self.maca = MacaInterface(self)

        # Configure logging
        configure_logging(self._config.log_level)

        # Register in singleton registry. The lookup at the top of __init__ is
        # only a fast path — everything above ran outside the registry lock, so
        # a concurrent first construction for this identity may have claimed
        # the slot in the meantime. Claiming it atomically here is what decides
        # the winner; the loser adopts the winner's state and throws away the
        # objects it just built (none of them hold a socket or a file yet —
        # transports and the cache manager are created in initialize()).
        if not _force_new:
            incumbent = SDKRegistry.register_if_absent(registry_key, self)
            if incumbent is not None:
                self.__dict__ = incumbent.__dict__

    def configure(self, **kwargs) -> None:
        """Update SDK configuration.

        Args:
            storage_path: Override default cache storage path
            cache_backend: "sqlite" or None
            session_timeout_minutes: Accepted (5-1440) for compatibility; has no effect
            timeouts: TimeoutConfig or dict
            retry_policy: RetryPolicy, dict, or None to disable
            log_level: "DEBUG", "INFO", "WARNING", "ERROR"
            logger: Custom logger instance
        """
        global logger
        if self._initialized:
            raise InvalidInputError("Cannot reconfigure after initialization")

        # Checked before anything changes, so a refused call leaves the SDK as
        # it was. Until 0.5.21 an unknown log_level became WARNING, any
        # non-empty cache_backend meant SQLite, an out-of-range value raised
        # pydantic's ValidationError, and an unknown setting vanished.
        unknown = sorted(k for k in kwargs if k != "logger" and k not in SDKConfig.model_fields)
        if unknown:
            logger.warning(
                "configure() ignored unknown setting(s): %s", ", ".join(unknown)
            )
        if "log_level" in kwargs and str(kwargs["log_level"]).upper() not in LOG_LEVELS:
            raise InvalidInputError(
                f"Invalid log_level '{kwargs['log_level']}'. Must be one of: {LOG_LEVELS}"
            )
        if "cache_backend" in kwargs and kwargs["cache_backend"] not in CACHE_BACKENDS:
            raise InvalidInputError(
                f"Invalid cache_backend '{kwargs['cache_backend']}'. "
                "Must be 'sqlite', or None to disable the cache."
            )
        settings = {k: v for k, v in kwargs.items() if k != "logger" and k not in unknown}
        try:
            config = merge_config(self._config, settings)
        except ValidationError as exc:
            raise InvalidInputError(f"Invalid configuration: {exc}") from exc

        # Handle custom logger
        if "logger" in kwargs:
            # Replace the SDK logger
            logger = kwargs["logger"]

        self._config = config
        configure_logging(self._config.log_level)

    def _increment_turn(self, conversation_id: Optional[str]) -> int:
        """Increment and return the turn count for a conversation."""
        key = normalize_conversation_id(conversation_id) or "_global"
        self._turn_counters[key] = self._turn_counters.get(key, 0) + 1
        return self._turn_counters[key]

    # ------------------------------------------------------------------
    # Local history search (COMPACTION_HYBRID_PLAN.md P5)
    # ------------------------------------------------------------------

    def _with_history_excerpts(
        self, conversation_id: str, response: "ContextForPromptResponse", query: Optional[str],
    ) -> "ContextForPromptResponse":
        """``response`` with the earlier turns that best match ``query`` (by
        default the latest user message) appended, when a compaction exists.
        The search runs on this machine, over the turn archive."""
        from .cache.history_search import render_excerpts, search
        from .models.context import HistoryExcerpt

        store = self._turn_store
        conversation_id = normalize_conversation_id(conversation_id)
        recent = list(response.recent_messages or [])
        # Turns the server listed are turns the archive should hold.
        store.add_many(conversation_id, [
            {"role": m.role, "content": m.content, "timestamp": m.timestamp, "message_id": m.message_id}
            for m in recent])
        entry = self._st_store.get(conversation_id)
        total = max(int(response.total_message_count or 0),
                    int(getattr(entry, "server_message_count", 0) or 0))
        self._maybe_backfill_turns(conversation_id, total)
        if not response.context_block:
            return response  # no compaction yet: every turn is already in the prompt
        turns = store.turns(conversation_id)
        if not query:
            latest = next((m for m in reversed(recent) if m.role == "user"), None)
            query = latest.content if latest is not None else next(
                (t.content for t in reversed(turns) if t.role == "user"), "")
        if not query:
            return response
        exclude = {m.message_id for m in recent if m.message_id} | {m.content for m in recent}
        hits = search(turns, query, exclude=exclude, encoder=self._local_encoder, store=store)
        if not hits:
            return response
        block = render_excerpts(hits, latest=turns[-1].timestamp if turns else "")
        return response.model_copy(update={
            "history_excerpts": [HistoryExcerpt(position=h.position, role=h.role, text=h.text) for h in hits],
            "history_block": block,
            "formatted_context": ((response.formatted_context or "").rstrip() + "\n\n" + block).strip(),
        })

    def _start_history_encoder(self) -> None:
        import importlib.util

        from .cache import encoders

        name = self._config.history_search_model
        if not name or os.environ.get("SYNAP_SDK_LOCAL_MODEL", "").strip().lower() in (
                "off", "0", "false", "no", "none"):
            return
        if name == "auto":
            name = encoders.DEFAULT_MODEL
            # Without the extra there is nothing to load: say nothing.
            kind = name.partition(":")[0]
            if importlib.util.find_spec(encoders.REQUIRES.get(kind, kind)) is None:
                return

        def ready(encoder) -> None:
            self._local_encoder = encoder
            # Anticipation matching's thresholds hold for one model only: any
            # other leaves the cache matching by words, as before.
            if getattr(encoder, "model", "") == encoders.DEFAULT_MODEL:
                self._anticipation_cache.set_encoder(encoder)

        encoders.load_in_background(name, ready)

    BACKFILL_COOLDOWN_SECONDS = 60.0
    BACKFILL_PAGE = 500

    def archive_tool_result(self, conversation_id: str, result: Any, *, tool_name: Optional[str] = None,
                            timestamp: Optional[str] = None) -> None:
        """Keep what a tool returned in this machine's turn archive, so history
        search can find it after a compaction. Never sent anywhere: the
        server's conversation holds what people said, and a compaction is
        made from that. ``instance.record_tool_result`` calls this too."""
        from datetime import datetime, timezone

        from .cache.history_search import tool_result_text

        if not conversation_id or result is None:
            return
        try:
            self._turn_store.add(normalize_conversation_id(conversation_id), "tool", tool_result_text(result, tool_name),
                                 timestamp=timestamp or datetime.now(timezone.utc).isoformat())
        except Exception as e:  # the archive is a convenience: never fail the agent's call
            logger.warning("Failed to archive a tool result: %s", e)

    def _maybe_backfill_turns(self, conversation_id: str, total: int) -> None:
        """Fetch, in the background, turns the server holds and the archive
        does not (written by another process or device). The search runs on
        what is here now; the next one sees the rest."""
        import time as _time

        conversation_id = normalize_conversation_id(conversation_id)
        if total <= self._turn_store.count(conversation_id):
            return
        if _time.monotonic() < self._backfill_after.get(conversation_id, 0.0):
            return
        self._backfill_after[conversation_id] = _time.monotonic() + self.BACKFILL_COOLDOWN_SECONDS
        try:
            asyncio.get_running_loop().create_task(self._backfill_turns(conversation_id, total))
        except RuntimeError:
            pass  # no running loop: nothing to schedule on

    async def _backfill_turns(self, conversation_id: str, total: int) -> None:
        conversation_id = normalize_conversation_id(conversation_id)
        try:
            correlation_id = generate_correlation_id(self.instance_id)
            auth_context = await self._get_auth_context(correlation_id)
            start = 1
            while start <= total:
                result = await self._http_transport.get(
                    f"/v1/conversations/{conversation_id}/messages",
                    params={"start": start, "limit": self.BACKFILL_PAGE},
                    auth_context=auth_context,
                    correlation_id=correlation_id,
                )
                page = (result or {}).get("turns") or []
                self._turn_store.add_many(conversation_id, page)
                if len(page) < self.BACKFILL_PAGE:
                    break
                start += self.BACKFILL_PAGE
        except Exception as e:
            logger.warning("Turn backfill for %s failed: %s", conversation_id, e)

    def _is_st_authoritative(self) -> bool:
        """Whether SDK-authoritative short-term context is enabled.

        Resolution order:
          1. Cached value (``_st_authoritative_enabled``) — set by
             ``initialize()``.
          2. Env var ``SYNAP_SDK_ST_AUTHORITATIVE`` — an explicit override in
             either direction (truthy enables, falsy disables).
          3. ``SDKConfig.sdk_st_authoritative`` (defaults False).

        Off by default; see the note on ``SDKConfig.sdk_st_authoritative`` for
        why. Being enabled does not mean the local store is used: that also
        takes an entry that holds the whole conversation, see
        ``_st_entry_is_complete``.
        """
        if self._st_authoritative_enabled is not None:
            return self._st_authoritative_enabled

        env_val = os.environ.get("SYNAP_SDK_ST_AUTHORITATIVE", "").strip().lower()
        if env_val in {"0", "false", "no", "off"}:
            enabled = False
        elif env_val in {"1", "true", "yes", "on"}:
            enabled = True
        else:
            enabled = bool(getattr(self._config, "sdk_st_authoritative", False))

        self._st_authoritative_enabled = enabled
        return enabled

    def _is_telemetry_enabled(self) -> bool:
        """Whether usage telemetry is sent.

        Resolution order, like ``_is_st_verbatim_overlay``:
          1. Env var ``SYNAP_TELEMETRY`` (truthy enables, falsy disables).
          2. ``SDKConfig.telemetry`` (defaults True).
        Read at use time, so ``configure()`` cannot undo the env override.
        """
        env_val = os.environ.get("SYNAP_TELEMETRY", "").strip().lower()
        if env_val in {"0", "false", "no", "off"}:
            return False
        if env_val in {"1", "true", "yes", "on"}:
            return True
        return bool(getattr(self._config, "telemetry", True))

    def _is_st_verbatim_overlay(self) -> bool:
        """Whether to overlay the SDK's local verbatim short-term tail onto
        fetch responses (read-your-writes freshness).

        This is the *correctness* switch — a just-emitted turn must surface on
        the next fetch — and is independent of ``sdk_st_authoritative`` (the
        *cost* switch that tells the server to skip ST assembly). Defaults ON.

        Resolution order:
          1. Env var ``SYNAP_ST_VERBATIM_OVERLAY`` — an explicit override /
             kill-switch (truthy enables, falsy disables).
          2. ``SDKConfig.st_verbatim_overlay`` (defaults True).
        """
        env_val = os.environ.get("SYNAP_ST_VERBATIM_OVERLAY", "").strip().lower()
        if env_val in {"0", "false", "no", "off"}:
            return False
        if env_val in {"1", "true", "yes", "on"}:
            return True
        return bool(getattr(self._config, "st_verbatim_overlay", True))

    def _st_store_active(self) -> bool:
        """Whether the local ShortTermContextStore should be populated on the
        write path.

        True when EITHER the read-your-writes overlay (``st_verbatim_overlay``,
        default on) OR the ST-authoritative skip-optimization
        (``sdk_st_authoritative``) is enabled — both read the store, so either
        being on means the write must populate it. Decouples the *write* gate
        from ``sdk_st_authoritative`` alone (the architect's C1): with the
        overlay defaulting on, a just-emitted turn is captured even when the
        authoritative flag is off, so the read-side overlay has something to
        surface.
        """
        return self._is_st_verbatim_overlay() or self._is_st_authoritative()

    def _st_entry_is_complete(self, conversation_id: Optional[str]):
        """The ST store's entry for a conversation, if it can answer alone.

        None when the flag is off, when nothing is cached, or when the server
        holds messages the entry does not (a restart, an eviction, another
        process writing to the same conversation). The caller then asks the
        server.
        """
        if not conversation_id or not self._is_st_authoritative():
            return None
        entry = self._st_store.get(conversation_id)
        if entry is None or not entry.is_complete():
            return None
        return entry

    def _on_conversation_state(self, conversation_id: str, message_count: int) -> None:
        """The server has written a streamed message and says how many it holds.

        The cached prompt context is dropped here as well as on the send. A
        read that lands between the send and the server's write caches an
        answer without the turn, and the send-time drop has already happened.
        """
        self._st_store.note_server_count(conversation_id, message_count)
        self._invalidate_prompt_cache(conversation_id)

    def _invalidate_prompt_cache(
        self, conversation_id: Optional[str], *, compaction_changed: bool = False,
    ) -> None:
        """Drop the cached ``get_context_for_prompt`` responses for a conversation.

        That response holds the messages since the last compaction, so every
        new turn makes it wrong. Nothing dropped it on a write, and the drop
        on a compaction bundle named the key without the ``style`` it was
        stored under and so matched nothing: the method went on returning the
        same text for the full five-minute TTL.

        ``compaction_changed`` also drops the cached ``get_compacted``
        responses, which a new turn does not affect.
        """
        if not conversation_id or self._cache_manager is None:
            return
        conversation_id = normalize_conversation_id(conversation_id)
        try:
            for variant in _PROMPT_CACHE_VARIANTS:
                self._cache_manager.delete(
                    scope=CacheScope.CONVERSATION,
                    entity_id=conversation_id,
                    context_type="compacted_context",
                    query={"style": variant},
                )
                if compaction_changed:
                    self._cache_manager.delete(
                        scope=CacheScope.CONVERSATION,
                        entity_id=conversation_id,
                        context_type="compacted_full",
                        query={"format": variant},
                    )
        except Exception:
            pass  # Non-critical

    def _should_inject_user_summary(self, conversation_id: Optional[str]) -> bool:
        """Check if user summary should be injected this turn."""
        key = normalize_conversation_id(conversation_id) or "_global"
        count = self._turn_counters.get(key, 0)
        return count > 0 and count % self._user_summary_interval == 0

    def _check_customer_id(self, customer_id, *, where: str) -> None:
        """Refuse a customer_id on a B2C instance, at the call site.

        Cheap and side-effect free, so every entry point can call it. See
        `maximem_synap.scoping` for why an SDK that stays quiet here is worse
        than one that raises.
        """
        from maximem_synap.scoping import check_customer_id
        # getattr on both: this runs on the hot path of every entry point, and a
        # check that can itself raise AttributeError on a partially-constructed
        # SDK would turn a guard into a new failure mode. The instance id is
        # only decoration on the message.
        check_customer_id(
            getattr(self, "_user_context_isolation", None), customer_id,
            where=where, instance_id=getattr(self, "instance_id", None),
        )

    def _on_invalid_input(self, exc: BaseException, carried_scope_path: bool) -> None:
        """Called by the HTTP transport on every 400. Never raises.

        A 400 that answers a call which carried a scope path may mean the
        ladder we hold is stale, so the cache is invalidated. A 400 on a call
        with no path says nothing about the ladder. The server's refusal
        wording is deliberately not inspected. The gRPC stream does not surface
        HTTP 400, so a ladder error on the stream is not observed here.
        """
        try:
            if carried_scope_path:
                self._invalidate_scope_ladder()
        except Exception:  # noqa: BLE001
            pass

    def _invalidate_scope_ladder(self) -> None:
        """Mark the cached ladder stale so the next call re-reads it (at most
        once per LADDER_INVALIDATION_MIN_INTERVAL_SECONDS). The last known
        ladder stays as the answer if that re-read fails, and a read already in
        flight will not be stored."""
        self._scope_ladder_generation += 1
        self._scope_ladder_invalidated = True
        self._scope_ladder_retry_at = 0.0

    async def get_scope_ladder(self, *, refresh: bool = False) -> Optional[ScopeLadder]:
        """The account's scope ladder, or ``None`` when it cannot be known.

        Read lazily from ``GET /api/v1/auth/whoami`` (even when the client and
        instance ids are already known), cached on this object for 300 s
        (``None`` included), and re-read on ``refresh=True``. Concurrent callers
        share one read. If a re-read after expiry fails, the last known ladder
        is returned with a warning and the next try waits 60 s. A failure on the
        very first read, or with ``refresh=True``, is raised.

        When the server sends no ``scope_ladder`` block the default ladder is
        inferred from ``user_context_isolation`` (``source="inferred"``).

        Example:
            ladder = await sdk.get_scope_ladder()
            addr = ladder.address(["acme", "payments", "dana"])
            ctx = await sdk.fetch(search_query=["..."], **addr.read_kwargs())
        """
        self._ensure_initialized()
        now = self._scope_ladder_clock()
        cached = self._scope_ladder
        loaded = self._scope_ladder_loaded
        if not refresh and loaded:
            if now < self._scope_ladder_retry_at:
                return cached
            if self._scope_ladder_invalidated:
                # At most one invalidation-triggered re-read per interval.
                if now < (
                    self._scope_ladder_invalidation_read_at
                    + LADDER_INVALIDATION_MIN_INTERVAL_SECONDS
                ):
                    return cached
            elif now < self._scope_ladder_expires_at:
                return cached

        loop = asyncio.get_running_loop()
        keep_on_failure = loaded and not refresh
        inflight = self._scope_ladder_inflight
        if (
            inflight is not None
            and inflight[1] == self._scope_ladder_generation
            and inflight[2] is loop
            and inflight[3] == keep_on_failure
        ):
            # Concurrent callers share the one read, and its outcome. Only
            # callers with the same failure rule join it: a refresh=True caller
            # must see a failed read raised, so it never joins a read that
            # would answer a failure with the stale ladder (and the other way
            # round), and starts its own instead.
            return await asyncio.shield(inflight[0])

        generation = self._scope_ladder_generation
        if self._scope_ladder_invalidated and not refresh:
            self._scope_ladder_invalidation_read_at = now
        task = asyncio.ensure_future(
            self._read_scope_ladder(now, generation, cached, keep_on_failure)
        )
        self._scope_ladder_inflight = (task, generation, loop, keep_on_failure)

        def _done(t: "asyncio.Future") -> None:
            if self._scope_ladder_inflight is not None and self._scope_ladder_inflight[0] is t:
                self._scope_ladder_inflight = None
            if not t.cancelled():
                t.exception()  # mark retrieved; every waiter re-raises it itself

        task.add_done_callback(_done)
        return await asyncio.shield(task)

    async def _read_scope_ladder(
        self,
        now: float,
        generation: int,
        cached: Optional[ScopeLadder],
        keep_on_failure: bool,
    ) -> Optional[ScopeLadder]:
        try:
            auth_context = await self._get_auth_context()
            whoami = await self._http_transport.get(
                "/api/v1/auth/whoami", auth_context=auth_context,
            )
        except Exception as e:  # noqa: BLE001
            if keep_on_failure:
                logger.warning(
                    "Could not re-read the scope ladder (%s); keeping the last "
                    "known one and retrying in %ds.",
                    e, int(LADDER_RETRY_BACKOFF_SECONDS),
                )
                self._scope_ladder_retry_at = now + LADDER_RETRY_BACKOFF_SECONDS
                return cached
            raise
        ladder = ladder_from_whoami(
            whoami if isinstance(whoami, dict) else {},
            fallback_isolation=self._user_context_isolation,
        )
        if generation == self._scope_ladder_generation:
            self._scope_ladder = ladder
            self._scope_ladder_loaded = True
            self._scope_ladder_expires_at = now + LADDER_TTL_SECONDS
            self._scope_ladder_retry_at = 0.0
            self._scope_ladder_invalidated = False
        # else: the ladder was invalidated while this read was in flight. Its
        # callers get the value, but it is not stored, so the next call re-reads.
        return ladder

    async def initialize(self) -> None:
        """Initialize the SDK.

        Must be called before any context operations. Reads the Synap API key
        from the api_key= kwarg (highest priority) or the SYNAP_API_KEY env var.

        Bootstraps the SDK's `client_id` and `instance_id` from the server's
        ``GET /api/v1/auth/whoami`` endpoint. The API key is the authoritative
        identity on the server, so the SDK shouldn't require callers to also
        plumb client_id / instance_id separately — that was the source of a
        silent cache-scope bug where the SDK's empty client_id caused
        every client-shared anticipation bundle to fail the scope filter.
        """
        if self._initialized:
            return

        self._credential_manager = CredentialManager(
            instance_id=self.instance_id,
        )

        # No key and a base URL: the open-source server, which has no auth.
        self._local_mode = is_local_mode(self._api_key, self._config.api_base_url)

        try:
            credentials = self._credential_manager.load(
                api_key=self._api_key, base_url=self._config.api_base_url
            )
            self._client_id = credentials.client_id
            if credentials.instance_id:
                self.instance_id = credentials.instance_id
        except Exception as e:
            raise AuthenticationError(f"SDK initialization failed: {e}") from e

        # Initialize HTTP transport first so we can resolve identity via
        # whoami before the cache manager / telemetry collector (which both
        # consume client_id) are constructed. The transport doesn't need a
        # known instance_id at construction time — it pulls auth headers
        # from the AuthContext passed per-request, and falls back to a
        # generated correlation_id when instance_id is empty.
        self._http_transport = HTTPTransport(
            instance_id=self.instance_id,
            base_url=self._config.api_base_url,
            timeouts=self._config.timeouts,
            retry_policy=self._config.retry_policy,
            telemetry_callback=self._on_telemetry_event,
        )
        # A 400 that is the server refusing a scope path means the ladder we
        # hold may be stale: drop it so the next get_scope_ladder() re-reads.
        self._http_transport.invalid_input_observer = self._on_invalid_input

        # Resolve client_id (and any missing instance_id) from the api_key.
        # Best-effort: a whoami failure leaves whatever the env / explicit
        # path produced and falls through to the existing behavior. Skipped
        # if everything is already known to avoid an extra round-trip.
        if self._local_mode or not self._client_id or not self.instance_id:
            try:
                from .auth.models import AuthContext
                bootstrap_ctx = AuthContext(
                    client_id=self._client_id or "",
                    instance_id=self.instance_id or "",
                    api_key=credentials.api_key,
                )
                whoami = await self._http_transport.get(
                    "/api/v1/auth/whoami", auth_context=bootstrap_ctx,
                )
                resolved_client_id = whoami.get("client_id") or ""
                resolved_instance_id = whoami.get("instance_id") or ""
                # The instance's scoping mode. Absent against any server older
                # than this field, and absent stays None, which every check
                # below treats as "do not enforce". The server rejects
                # independently either way.
                self._user_context_isolation = whoami.get("user_context_isolation")
                if resolved_client_id and not self._client_id:
                    self._client_id = resolved_client_id
                    if self._credential_manager._credentials is not None:
                        self._credential_manager._credentials.client_id = resolved_client_id
                if resolved_instance_id and not self.instance_id:
                    self.instance_id = resolved_instance_id
                    if self._credential_manager._credentials is not None:
                        self._credential_manager._credentials.instance_id = resolved_instance_id
                    self._http_transport.instance_id = resolved_instance_id
            except Exception as e:
                if self._local_mode:
                    # There is no key to fall back on, and every other call
                    # would fail later with a less useful message.
                    raise AuthenticationError(
                        f"Could not reach the Synap server at "
                        f"{self._http_transport.base_url}, or it did not identify "
                        f"itself: GET /api/v1/auth/whoami failed ({e})."
                    ) from e
                logger.warning(
                    "SDK whoami bootstrap failed (non-fatal, will fall back to env): %s", e,
                )
            if self._local_mode and not (self._client_id and self.instance_id):
                raise AuthenticationError(
                    f"The Synap server at {self._http_transport.base_url} did not "
                    f"identify itself: GET /api/v1/auth/whoami returned no "
                    f"client_id or instance_id."
                )

        # The identity is now known. If this SDK was keyed on its credential —
        # because the instance_id did not exist yet at construction time — it
        # also answers to the resolved id from here on, so a later
        # MaximemSynapSDK(instance_id=...) for this same instance reuses it
        # instead of standing up a second set of caches and streams.
        if (
            self._registry_key is not None
            and self.instance_id
            and self.instance_id != self._registry_key
        ):
            if SDKRegistry.alias_if_absent(self.instance_id, self):
                self._registry_alias_keys.append(self.instance_id)
            else:
                # The id is already taken by a different live SDK, which only
                # happens when one process builds two SDKs that turn out to
                # share an instance — most often two API keys issued against
                # it. They are deliberately kept apart (merging them would
                # mean one caller silently transacting on the other's
                # credential, which is the bug this keying exists to prevent),
                # but the duplication is invisible without saying so.
                incumbent = SDKRegistry.get(self.instance_id)
                if incumbent is not None and incumbent.__dict__ is not self.__dict__:
                    logger.warning(
                        "Instance %s already has a live SDK in this process. Both keep "
                        "their own Listen stream and in-memory caches, and short-term "
                        "context recorded through one is not visible to the other until "
                        "the server round-trips it. Use one API key per instance per "
                        "process if that was not intended.",
                        self.instance_id,
                    )

        # Initialize cache (now that client_id and instance_id are known).
        # Both are needed: client_id is the account, instance_id is the memory
        # store. One account can own several instances, so the cache has to be
        # scoped by instance or two of them share files on disk.
        if self._config.cache_backend:
            self._cache_manager = CacheManager(
                client_id=self._client_id,
                instance_id=self.instance_id,
                storage_path=self._config.storage_path,
                enabled=True,
            )
        else:
            self._cache_manager = CacheManager(
                client_id=self._client_id,
                instance_id=self.instance_id,
                enabled=False,
            )

        # A local embedding model for history search, loaded off the prompt
        # path; searches before it is ready use keywords only.
        self._start_history_encoder()

        # The turn archive moves to the instance's cache directory when the
        # cache is on disk. Turns recorded before initialize() are copied.
        if self._config.cache_backend:
            from .cache.turn_store import TurnStore
            on_disk = TurnStore(path=self._cache_manager.base_path / "turns.db")
            for conversation_id in self._turn_store.conversations():
                on_disk.add_many(conversation_id, [
                    {"role": t.role, "content": t.content, "timestamp": t.timestamp,
                     "message_id": t.message_id, "position": t.position}
                    for t in self._turn_store.turns(conversation_id)])
            self._turn_store.close()
            self._turn_store = on_disk
            self._st_store.attach_archive(on_disk)

        if self._local_mode or not self._is_telemetry_enabled():
            # Nothing is sent to /v1/telemetry (local mode, or telemetry
            # switched off). A disabled collector keeps the many emit call
            # sites working as no-ops.
            self._telemetry_collector = TelemetryCollector(
                instance_id=self.instance_id,
                client_id=self._client_id,
                sdk_version=__version__,
                enabled=False,
            )
        else:
            # Initialize telemetry transport
            self._telemetry_transport = TelemetryTransport(
                base_url=self._http_transport.base_url,
                get_auth_context=self._get_auth_context_for_telemetry,
            )

            # Initialize telemetry collector
            self._telemetry_collector = TelemetryCollector(
                instance_id=self.instance_id,
                client_id=self._client_id,
                sdk_version=__version__,
                transport_callback=self._telemetry_transport.send,
                enabled=True,
            )
            await self._telemetry_collector.start()

        # Emit init event
        from .telemetry.models import TelemetryEventType
        self._telemetry_collector.emit(
            event_type=TelemetryEventType.SDK_INIT,
            status="success",
        )

        self._initialized = True
        logger.info(f"SDK initialized for instance {self.instance_id}")

    def anticipation_cache_snapshot(self) -> Dict[str, Any]:
        """Return a read-only summary of the in-process anticipation cache.

        Diagnostic-only view — counts, scope breakdown per bundle, recent
        item content previews, and the BM25 corpus vocabulary. Useful for
        verifying the gRPC anticipation pipeline is delivering bundles
        with the right shape and that lookup tokens are present.

        The cache itself remains private; this method projects a stable
        public shape that won't change with internal refactors.
        """
        if self._anticipation_cache is None:
            return {
                "total_entries": 0,
                "total_item_records": 0,
                "scope_breakdown_overall": {},
                "corpus_vocab_size": 0,
                "corpus_vocab_sample": [],
                "item_records": [],
                "bundles": [],
            }

        from collections import Counter

        cache = self._anticipation_cache
        overall_scope: Counter = Counter()
        bundles: List[Dict[str, Any]] = []
        for bundle_id, entry in cache._entries.items():
            per_bundle: Counter = Counter()
            item_previews: List[Dict[str, Any]] = []
            items_by_type = entry.bundle.get("items_by_type", {})
            for t, items in items_by_type.items():
                for it in items or []:
                    sc = it.get("scope")
                    overall_scope[sc] += 1
                    per_bundle[sc] += 1
                    item_previews.append({
                        "type": t,
                        "scope": sc,
                        "content": (it.get("content") or "")[:140],
                    })
            bundles.append({
                "bundle_id": bundle_id,
                "entity_id": entry.entity_id,
                "conversation_id": entry.conversation_id,
                "bundle_type": entry.bundle_type,
                "search_queries": entry.search_queries,
                "scope_counts": dict(per_bundle),
                "total_items": sum(per_bundle.values()),
                "items": item_previews,
            })

        corpus_vocab_sample = sorted(getattr(cache, "_corpus_vocab", set()))[:80]
        item_record_previews = [
            {
                "bundle_id": rec.bundle_id,
                "item_type": rec.item_type,
                "tokens": rec.tokens[:25],
                "content": (rec.content or "")[:140],
            }
            for rec in getattr(cache, "_items", [])[:20]
        ]
        return {
            "total_entries": len(cache._entries),
            "total_item_records": len(cache._items),
            "scope_breakdown_overall": dict(overall_scope),
            "corpus_vocab_size": len(getattr(cache, "_corpus_vocab", set())),
            "corpus_vocab_sample": corpus_vocab_sample,
            "item_records": item_record_previews,
            "bundles": bundles,
        }

    async def shutdown(self) -> None:
        """Gracefully shutdown the SDK.

        Flushes telemetry, closes connections, and releases resources.
        """
        logger.info("Shutting down SDK")

        # Emit shutdown event
        if self._telemetry_collector:
            from .telemetry.models import TelemetryEventType
            self._telemetry_collector.emit(
                event_type=TelemetryEventType.SDK_SHUTDOWN,
                status="success",
            )
            await self._telemetry_collector.stop()

        # Close telemetry transport
        if self._telemetry_transport:
            await self._telemetry_transport.close()

        # Close transports
        if self._http_transport:
            await self._http_transport.close()

        if self._grpc_transport:
            await self._grpc_transport.close()

        # Close cache
        if self._cache_manager:
            self._cache_manager.close()
        try:
            self._turn_store.close()
        except Exception:
            pass

        # Unregister from singleton. Keyed on the slots this SDK was actually
        # registered under — self.instance_id may have been resolved by
        # initialize() since, and a _force_new SDK holds no slot at all.
        # Every slot goes, alias included: they all point at the transports
        # that were just closed above.
        if self._registry_key is not None:
            for key in [self._registry_key, *self._registry_alias_keys]:
                SDKRegistry.unregister_if_owner(key, self)
            self._registry_alias_keys.clear()

        self._initialized = False
        logger.info("SDK shutdown complete")

    async def fetch(
        self,
        conversation_id: Optional[str] = None,
        user_id: Optional[str] = None,
        customer_id: Optional[str] = None,
        search_query: Optional[List[str]] = None,
        max_results: int = 20,
        types: Optional[List[str]] = None,
        mode: str = "fast",
        precision_level: str = "high",
        # The moment the question is being asked, so the server can resolve a
        # period the question names ("in March", "two months ago") instead of
        # counting back from now. Absent means now, which is what every
        # existing caller gets, byte-identical.
        #
        # Lenient on the server: "2023-03-11", "2023/03/11 21:26" and
        # "2023/03/11 (Sat) 21:26" all parse, and anything unreadable falls
        # back to now with a warning rather than failing the read.
        query_date: Optional[str] = None,
        # How many items each search query may contribute when `search_query`
        # holds more than one, so a query with many strong matches cannot take
        # every place. `max_results` stays the ceiling on the whole response.
        # Left out, or with one query, the response is the best `max_results`
        # overall, which is what every existing caller gets, byte-identical.
        max_results_per_query: Optional[int] = None,
        include_conversation_context: bool = True,
        scopes: Optional[List[str]] = None,
        include_scope_labels: bool = False,
        context_mode: str = "in-conversation",
        include_profile: bool = True,
        last_n_conversations: int = 1,
        response_shape: str = "by_type",
        scope_path: Optional[Dict[str, str]] = None,
        # Document filters (D123), passed to every scope fetched. Checked here,
        # before the scopes run, so a refusal is raised rather than lost in the
        # gather. See document_filters.
        kinds: Optional[List[str]] = None,
        document_types: Optional[List[str]] = None,
        document_ids: Optional[List[str]] = None,
        as_of: Optional[Union[str, datetime]] = None,
        # T54: tilts the source-kind weight (D122); one of the kinds values.
        source_kind_hint: Optional[str] = None,
    ) -> UnifiedContextResponse:
        """Fetch and merge context across all relevant scopes in a single call.

        This is the recommended method for framework integrations. It:
        1. Fetches context from each scope where an identifier is provided
        2. Runs all scope fetches in parallel via asyncio.gather
        3. Merges results, deduplicating by item ID (first scope wins)
        4. Attributes each item to its source scope in scope_map
        5. Optionally includes conversation context
        6. Returns a formatted_context string ready for LLM prompt injection

        Args:
            conversation_id: Conversation scope identifier (optional)
            user_id: User scope identifier (optional)
            customer_id: Customer scope identifier (optional, required for B2B)
            search_query: Search queries applied to all scopes. Without one
                there is nothing to search for: the conversation scope searches
                nothing and its state comes through ``conversation_context``
                (the same as ``get_context_for_prompt``) when
                ``include_conversation_context`` is on, and the user scope
                answers with the user's profile when there is one. Customer and client scopes,
                and a user with no profile, run the fetch they always ran.
            max_results: Max results per scope (total may be higher)
            types: Memory types to include (default: all)
            mode: Retrieval mode - "fast" (default) or "accurate"
            precision_level: "high" (default) keeps the server-side relevance-refinement
                pass; "medium" skips it for faster, less precisely filtered results.
            include_conversation_context: Include compacted history + recent messages
            scopes: Explicitly limit which scopes to query (e.g. ["user", "customer"]).
                    Default: all scopes for which an identifier is provided.
            include_scope_labels: If True, annotate each item with its source scope
                                  in the formatted output.
            context_mode: ``"in-conversation"`` (default) or
                ``"conversation-summary"``. In summary mode the response carries
                a caller ``profile`` + previous-conversation summaries, and
                ``formatted_context`` gains "## Caller Profile" and
                "## Previous Conversations" sections. Requires ``user_id``.
                These three params are forwarded **only** to the user-scope
                sub-fetch (the other scopes reject summary mode).
            include_profile: Summary mode only — include the caller profile.
            last_n_conversations: Summary mode only — previous conversations to
                summarize (0–20).
            response_shape: ``"by_type"`` (default) or ``"ranked"``. Ranked
                asks every scope for its ranked list and merges them into
                ``items``, best first across scopes and types, by each item's
                ``rank_score``; ``formatted_context`` is then one numbered list
                in that order. The typed lists are filled either way.
            scope_path: The rung to read at, one entry per level from the
                first, for an account with a deeper ladder (see
                ``get_scope_ladder`` and ``ScopeLadder.address``). Only when
                set. Send ids as well. Not needed on a default ladder. The
                user and conversation fetches get the path as given. The
                client fetch gets no path. The client read is meant to return the
                account-wide shared memory, and the user and customer reads
                already cover the person's and the team's own levels. The
                server does apply a path on that route (it narrows the read to
                that chain's own nodes), so sending one would narrow the shared
                read, duplicate results the other reads return, and create
                registry nodes on a read; it is also validated strictly (HTTP
                400 if it is invalid or nested scoping is off). SDK 0.7.0 sent
                it. The
                customer fetch reads shared material only and the server
                refuses (HTTP 400) a path that names the identity rung, so it
                gets the path with the identity level and every level below it
                removed. The identity level is found by its role on the
                account's ladder, which ``fetch`` reads first when a path is set
                and the customer scope runs (one shared read, cached 300 s; no
                request when it is cached, and none for a call without a path).
                If that read fails, a warning is logged and only the reserved
                key ``user`` is removed. A path with no identity level goes to
                the user, conversation and customer fetches as given.

        Returns:
            UnifiedContextResponse with merged items, scope attribution, and
            formatted_context ready for LLM injection. Document items
            (``passages``, ``records``, ``fetched``) from every scope are merged
            in scope order, de-duplicated by item id, and printed under
            ``### Documents`` in ``formatted_context`` (a ranked response
            carries them in its numbered list instead). Each is None when no
            scope returned any.

        Examples:
            # Fetch everything for a conversation
            ctx = await sdk.fetch(
                conversation_id="conv-123",
                user_id="user-456",
                customer_id="cust-789",
                search_query=["user preferences"],
            )
            print(ctx.formatted_context)  # Ready for LLM prompt

            # Fetch only user + customer context (skip conversation scope)
            ctx = await sdk.fetch(
                user_id="user-456",
                customer_id="cust-789",
                scopes=["user", "customer"],
            )
        """
        self._check_customer_id(customer_id, where="sdk.fetch")
        self._ensure_initialized()
        if response_shape not in RESPONSE_SHAPES:
            raise InvalidInputError(
                f"Invalid response_shape '{response_shape}'. Must be one of: {RESPONSE_SHAPES}"
            )
        _validate_search_query_input(search_query)
        doc_filters = document_filters(
            search_query, kinds=kinds, document_types=document_types,
            document_ids=document_ids, as_of=as_of,
            source_kind_hint=source_kind_hint,
        )
        start_time = datetime.now(timezone.utc)

        # Forwarded only when set, so a call without one is unchanged.
        path_kw: Dict[str, Any] = {"scope_path": scope_path} if scope_path else {}
        # The customer route reads shared material and refuses a path that
        # names the identity rung (HTTP 400), so it gets the path stopped above
        # that rung. The identity level is found by role on the account's
        # ladder, so the ladder is read first (get_scope_ladder: one shared
        # read, cached 300 s, so usually no request). Only when a path is set
        # AND the customer fetch will run: any other call makes no ladder
        # request. If the read fails, the reserved key `user` is the identity
        # and the failure is logged.
        customer_path = None
        if scope_path and customer_id and (not scopes or "customer" in scopes):
            ladder = None
            try:
                ladder = await self.get_scope_ladder()
            except Exception as e:  # noqa: BLE001
                logger.warning(
                    "Could not read the scope ladder (%s); cutting the customer "
                    "scope's path at the reserved key 'user'.", e,
                )
            customer_path = path_above_identity(scope_path, ladder)
        customer_path_kw: Dict[str, Any] = (
            {"scope_path": customer_path} if customer_path else {}
        )

        # Build parallel fetch tasks based on provided identifiers and scope filter
        tasks = []
        scope_labels = []

        # No query: the conversation scope answers with the conversation's
        # state (get_context_for_prompt, below) instead of searching for
        # nothing; the user scope answers with the profile when there is one
        # (UserContextInterface.fetch). Summary mode is its own assembly and
        # is unchanged. The state is added only when include_conversation_context
        # asks for it: a framework that keeps its own message history turns it
        # off (pydantic-ai, Mastra), and must not get those turns twice.
        conversation_state = (
            bool(conversation_id)
            and context_mode != "conversation-summary"
            and not has_query(search_query)
            and (not scopes or "conversation" in scopes)
        )
        with_conversation_context = include_conversation_context

        if conversation_id and (not scopes or "conversation" in scopes) and not conversation_state:
            # Section 15: thread user_id into the conversation-scope sub-fetch
            # so the SDK's anticipation cache can apply its strict per-user
            # scope filter. Without this the conversation lookup falls back to
            # broad matching, losing the cross-user privacy guarantee.
            tasks.append(self.conversation.context.fetch(
                conversation_id=conversation_id,
                search_query=search_query,
                max_results=max_results,
                types=types,
                mode=mode,
                precision_level=precision_level,
                query_date=query_date,
                max_results_per_query=max_results_per_query,
                response_shape=response_shape,
                user_id=user_id,
                customer_id=customer_id,
                **path_kw,
                **doc_filters,
            ))
            scope_labels.append("conversation")

        if user_id and (not scopes or "user" in scopes):
            # Fan-out rule (spec §6.4): the summary-mode params go ONLY to the
            # user-scope sub-fetch. The customer/client/conversation routes 422
            # on context_mode="conversation-summary", and that rejection would
            # be silently swallowed by gather(return_exceptions=True).
            tasks.append(self.user.context.fetch(
                user_id=user_id,
                conversation_id=conversation_id,
                search_query=search_query,
                max_results=max_results,
                types=types,
                mode=mode,
                precision_level=precision_level,
                query_date=query_date,
                max_results_per_query=max_results_per_query,
                response_shape=response_shape,
                customer_id=customer_id,
                context_mode=context_mode,
                include_profile=include_profile,
                last_n_conversations=last_n_conversations,
                **path_kw,
                **doc_filters,
            ))
            scope_labels.append("user")

        if customer_id and (not scopes or "customer" in scopes):
            tasks.append(self.customer.context.fetch(
                customer_id=customer_id,
                conversation_id=conversation_id,
                search_query=search_query,
                max_results=max_results,
                types=types,
                mode=mode,
                precision_level=precision_level,
                query_date=query_date,
                max_results_per_query=max_results_per_query,
                response_shape=response_shape,
                **customer_path_kw,
                **doc_filters,
            ))
            scope_labels.append("customer")

        if not scopes or "client" in scopes:
            # Client scope doesn't need an external ID — it's inferred from auth
            if scopes and "client" in scopes:
                tasks.append(self.client.context.fetch(
                    conversation_id=conversation_id,
                    search_query=search_query,
                    max_results=max_results,
                    types=types,
                    mode=mode,
                    precision_level=precision_level,
                    query_date=query_date,
                    max_results_per_query=max_results_per_query,
                response_shape=response_shape,
                    **doc_filters,
                ))
                scope_labels.append("client")

        if not tasks and not (conversation_state and include_conversation_context):
            # No scopes to query — return empty response
            return UnifiedContextResponse(
                scopes_queried=[],
                formatted_context="",
            )

        # Fetch all scopes in parallel
        results = await asyncio.gather(*tasks, return_exceptions=True)

        # Filter out failed scopes (log but don't raise) — EXCEPT caller
        # errors: an InvalidInputError means the request itself is wrong
        # (e.g. last_n_conversations out of range) and must surface, not
        # degrade to a silently-empty context.
        successful_results = []
        for label, result in zip(scope_labels, results):
            if isinstance(result, InvalidInputError):
                raise result
            if isinstance(result, Exception):
                logger.warning(
                    "Scope '%s' fetch failed in unified fetch (non-fatal): %s",
                    label, result,
                )
            else:
                successful_results.append((label, result))

        # Merge and deduplicate across scopes
        merged = UnifiedContextResponse.merge(successful_results)

        if with_conversation_context and conversation_id:
            try:
                prompt_ctx = await self.conversation.context.get_context_for_prompt(
                    conversation_id=conversation_id,
                )
                merged.conversation_context = prompt_ctx
                if conversation_state and "conversation" not in merged.scopes_queried:
                    merged.scopes_queried.insert(0, "conversation")
            except Exception as e:
                logger.debug(
                    "get_context_for_prompt failed in unified fetch (non-fatal): %s", e
                )

        # Generate formatted context string
        merged.formatted_context = merged.format_for_prompt(
            include_scope=include_scope_labels,
            include_conversation_context=with_conversation_context,
        )

        # Audit enrichment for the unified fetch — uses a freshly minted
        # correlation_id since the parallel sub-fetches each generated
        # their own. The Requests page treats unified-scope rows as a
        # separate audit entry.
        try:
            unified_correlation_id = generate_correlation_id(self.instance_id)
            asyncio.ensure_future(_emit_context_assembled_event(
                sdk=self,
                correlation_id=unified_correlation_id,
                response=merged,
                scope="unified",
                start_time=start_time,
                conversation_id=conversation_id or "",
                user_id=user_id or "",
                customer_id=customer_id or "",
            ))
        except Exception as e:
            logger.debug("unified context_assembled emit setup failed: %s", e)

        return merged

    def _ensure_initialized(self) -> None:
        """Ensure SDK is initialized before operations."""
        if not self._initialized:
            raise AuthenticationError(
                "SDK not initialized. Call await sdk.initialize() first."
            )

    def _invalidate_anticipation_on_write(
        self,
        user_id: Optional[str] = None,
        customer_id: Optional[str] = None,
    ) -> None:
        """Drop the writing user's cached anticipation bundles.

        Called from write paths (record_message / record_messages_batch /
        ingest_transcript) so a pre-write bundle can't keep serving the old
        view for its whole TTL. Gated by SYNAP_SDK_CACHE_INVALIDATE_ON_WRITE
        (default off). Over-invalidation on a failed write is safe — it only
        costs the next lookup a cold fetch.
        """
        from .cache.anticipation_cache import invalidate_on_write_enabled

        if self._anticipation_cache is None or not invalidate_on_write_enabled():
            return
        for eid in {user_id, customer_id}:
            if eid:
                self._anticipation_cache.invalidate_entity(str(eid))

    def _evict_forgotten(
        self,
        user_id: Optional[str] = None,
        customer_id: Optional[str] = None,
    ) -> None:
        """Drop this user's locally cached context after a forget deleted something.

        The server has removed the memory, but a copy in this process's context
        cache or anticipation cache would keep serving it until its TTL ran out.
        Unlike `_invalidate_anticipation_on_write`, this is not gated by an
        environment flag: a forgotten memory must not be served. Over-eviction
        only costs the next lookup a cold fetch. Never raises, so a cache problem
        cannot turn a successful delete into an error.
        """
        if user_id and self._cache_manager is not None:
            try:
                self._cache_manager.clear_user(str(user_id))
            except Exception as e:  # noqa: BLE001
                logger.warning("forget: could not clear the local context cache: %s", e)
        if self._anticipation_cache is not None:
            for eid in {user_id, customer_id}:
                if eid:
                    try:
                        self._anticipation_cache.invalidate_entity(str(eid))
                    except Exception as e:  # noqa: BLE001
                        logger.warning("forget: could not clear the anticipation cache: %s", e)

    def _evict_deleted(
        self,
        scope: str,
        user_id: Optional[str],
        customer_id: Optional[str],
        conversation_id: Optional[str],
    ) -> List[str]:
        """Drop this machine's copies after `data.delete` removed data on the server.

        Returns what was cleared. Never raises: a cache problem must not turn a
        successful delete into an error.
        """
        cleared: List[str] = []
        try:
            if scope == "user":
                self._evict_forgotten(user_id, customer_id)
                cleared += ["context_cache", "anticipation_cache"]
            elif scope == "customer":
                if self._cache_manager is not None and customer_id:
                    self._cache_manager.clear_customer(str(customer_id))
                self._evict_forgotten(None, customer_id)
                cleared += ["context_cache", "anticipation_cache"]
            else:
                if conversation_id:
                    self._st_store.invalidate(str(conversation_id))
                    self._turn_store.drop(normalize_conversation_id(str(conversation_id)))
                    cleared += ["short_term_context", "turns"]
        except Exception as e:  # noqa: BLE001
            logger.warning("data.delete: could not clear a local copy: %s", e)
        return cleared

    async def _get_auth_context(self, correlation_id: Optional[str] = None):
        """Get auth context for requests."""
        self._ensure_initialized()
        return await self._credential_manager.get_auth_context(correlation_id)

    async def _get_auth_context_for_telemetry(self):
        """Get auth context for telemetry transport."""
        return await self._credential_manager.get_auth_context()

    def _on_telemetry_event(self, event: Dict[str, Any]) -> None:
        """Callback for transport telemetry events."""
        if self._telemetry_collector:
            self._telemetry_collector.emit_dict(event)

    def as_tool(
        self,
        *,
        scope: str = "user",
        user_id: Optional[str] = None,
        customer_id: Optional[str] = None,
        conversation_id: Optional[str] = None,
        name: Optional[str] = None,
        description: Optional[str] = None,
        style: str = "openai",
        scope_path: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        """Return an LLM-ready tool definition for fetching Synap context.

        Closes over the scope identifiers so the developer (and the LLM
        agent) can't accidentally drop the per-user privacy filter the
        Section 15 anticipation cache relies on. The returned dict carries
        the schema + a bound ``handler`` coroutine the host runtime can
        invoke when the LLM calls the tool.

        Anticipation-friendliness note: tool wrapping works, but the
        ``sdk.fetch(...)`` pre-fetch path is the default-recommended
        integration. Use this helper only when the LLM truly needs agency
        over when context is fetched mid-reasoning. See
        ``docs/architecture/anticipation_feature_overview.md`` for the
        full discussion.

        Args:
            scope: Which scope to fetch from. One of "conversation", "user",
                   "customer", "client", "unified" (cross-scope).
            user_id: Closed-over user id; required for "user" and
                     recommended for "conversation"/"unified" (Section 15).
            customer_id: Closed-over customer id; required for "customer".
            conversation_id: Optional closed-over conversation id. When
                             provided, the tool fetches for this conversation;
                             when omitted, the LLM supplies it per call.
            name: Override the tool name. Defaults to
                  ``synap_fetch_{scope}_context``.
            description: Override the tool description. Defaults to a
                         scope-specific blurb that primes the LLM to call
                         it for context retrieval.
            style: "openai" or "anthropic". Controls the dict shape:
                   - "openai": ``{"type":"function","function":{...}}``
                   - "anthropic": ``{"name","description","input_schema"}``
            scope_path: Closed-over rung for an account with a deeper ladder.
                        Never part of the schema the LLM sees, so the model
                        cannot change it. Forwarded only when set. With
                        ``scope="unified"`` the customer fetch gets it cut above
                        the identity rung, as in ``fetch``. With
                        ``scope="customer"`` it goes as given, and the server
                        refuses (HTTP 400) a path that names the identity rung.

        Returns:
            Tool definition dict. Always carries an ``async handler`` key
            with the bound coroutine; runtimes that don't use it can ignore.

        Examples:
            >>> tool = sdk.as_tool(scope="user", user_id="user-1")
            >>> # In an OpenAI tool-call loop:
            >>> response = await llm.chat(tools=[tool])
            >>> # In an Anthropic agent loop:
            >>> tool = sdk.as_tool(scope="unified", user_id="u", style="anthropic")
        """
        self._check_customer_id(customer_id, where="sdk.as_tool")
        scope = scope.lower()
        valid = {"conversation", "user", "customer", "client", "unified"}
        if scope not in valid:
            raise InvalidInputError(
                f"scope must be one of {sorted(valid)}, got {scope!r}"
            )

        if scope == "user" and not user_id:
            raise InvalidInputError("scope='user' requires user_id")
        if scope == "customer" and not customer_id:
            raise InvalidInputError("scope='customer' requires customer_id")
        if scope == "conversation" and not user_id:
            # Not a hard error — anticipation cache will refuse cross-user
            # matches anyway — but warn the caller that they're leaving
            # privacy on the floor.
            logger.warning(
                "as_tool(scope='conversation') without user_id: the SDK "
                "anticipation cache cannot apply per-user filtering. Pass "
                "user_id to enable the Section 15 privacy guarantee."
            )

        tool_name = name or f"synap_fetch_{scope}_context"
        tool_desc = description or _default_tool_description(scope)
        schema = _tool_input_schema(scope, has_conversation_id=conversation_id is not None)

        # Closed-over handler. The LLM passes the call-time params; the
        # closed-over scope ids are merged in here so the LLM can't drop
        # them (and the privacy filter holds).
        async def handler(**call_args: Any) -> Dict[str, Any]:
            return await _invoke_scope_fetch(
                sdk=self,
                scope=scope,
                user_id=user_id,
                customer_id=customer_id,
                conversation_id=conversation_id,
                call_args=call_args,
                scope_path=scope_path,
            )

        if style == "openai":
            return {
                "type": "function",
                "function": {
                    "name": tool_name,
                    "description": tool_desc,
                    "parameters": schema,
                },
                "handler": handler,
            }
        if style == "anthropic":
            return {
                "name": tool_name,
                "description": tool_desc,
                "input_schema": schema,
                "handler": handler,
            }
        raise InvalidInputError(f"style must be 'openai' or 'anthropic', got {style!r}")


# Sub-interfaces for domain-oriented API

class ConversationInterface:
    """Interface for conversation-scoped operations."""

    def __init__(self, sdk: MaximemSynapSDK):
        self._sdk = sdk
        self.context = ConversationContextInterface(sdk)
        self._controller: Optional[ConversationController] = None

    def _ensure_controller(self) -> ConversationController:
        """Lazily create ConversationController after SDK is initialized."""
        if self._controller is None:
            self._sdk._ensure_initialized()
            self._controller = ConversationController(
                transport=self._sdk._http_transport,
                auth_provider=self._sdk._get_auth_context,
            )
        return self._controller

    async def record_message(
        self,
        conversation_id: str,
        role: str,
        content: Union[str, List[Union[str, TextPart, FilePart]]],
        user_id: str,
        customer_id: Optional[str] = None,
        session_id: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
        scope_path: Optional[Dict[str, str]] = None,
        model: Optional[str] = None,
        context_window: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Record a single conversation message.

        Args:
            conversation_id: Unique conversation identifier
            role: Message role ("user" or "assistant")
            content: Message content text, or a list of strings, `TextPart`
                and `FilePart`. A list of text only is joined with newlines
                and sent exactly as that string. A list with files sends each
                image inline; the server reads it and records a description
                in its place. Images only (png, jpeg, webp), up to 10 per
                message, 10 MB each. `FilePart(url=...)` is fetched by the
                SDK. Raises InvalidInputError for an empty list or a file
                over 10 MB.
            user_id: User identifier (required, must be external ID)
            customer_id: Customer identifier. REQUIRED on a B2B instance.
                NOT ACCEPTED on a B2C instance (user_context_isolation =
                equals_customer), where the user_id is the whole identity.
                This parameter used to be mandatory, which meant a B2C caller
                could not use this method correctly at all: they were forced to
                send a field the server files their data under, and then read it
                back under a different one.
            session_id: Session identifier (optional, auto-generated if not provided)
            metadata: Additional metadata (optional)
            scope_path: The rung this conversation belongs to, named in full,
                e.g. ``{"tenant": "acme", "practice": "high_street"}``.

                Only relevant to a client whose ladder is deeper than the
                default three rungs (root, tenant, person). On the default
                ladder, ``customer_id`` and ``user_id`` already say everything
                a path could, and this can be left alone.

                Sending it once per conversation is enough. The server fills a
                missing path and never overwrites one, so it can go on the
                first turn, on every turn, or on neither.
            model: The model the agent runs on, e.g. ``"gpt-4o"``. Overrides
                ``SDKConfig.agent_model`` for this turn. The server sizes
                compaction to this model's context window.
            context_window: The agent model's context window in tokens, for a
                model the server would not know. Overrides
                ``SDKConfig.agent_context_window``.

        Returns:
            Dict with message_id, conversation_id, session_id, recorded_at
        """
        self._sdk._check_customer_id(customer_id, where="conversation.record_message")
        # Refused here, before any request, as the JS SDK refuses them. A bad
        # role was a plain ValueError from the controller, and a missing id or
        # content was posted for the server to refuse.
        if not conversation_id:
            raise InvalidInputError("conversation_id is required")
        if not role:
            raise InvalidInputError("role is required")
        if role not in MESSAGE_ROLES:
            raise InvalidInputError(f"Invalid role '{role}'. Must be 'user' or 'assistant'.")
        if content is None:
            raise InvalidInputError("content is required")
        if not user_id:
            raise InvalidInputError("user_id is required")
        metadata = with_agent_model(metadata, model=model, context_window=context_window,
                                    config=getattr(self._sdk, "_config", None))
        validate_conversation_id(conversation_id)
        # What the local short-term store keeps for this turn. The image bytes
        # are not kept: each file stands in as "[image: <filename>]".
        mirror_content = _mirror_text(content, what="content")
        controller = self._ensure_controller()
        correlation_id = generate_correlation_id(self._sdk.instance_id)
        in_flight = self._sdk._st_writes_in_flight
        flight_key = normalize_conversation_id(conversation_id)
        in_flight[flight_key] = in_flight.get(flight_key, 0) + 1
        try:
            result = await controller.record_message(
                conversation_id=conversation_id,
                role=role,
                content=content,
                user_id=user_id,
                customer_id=customer_id,
                session_id=session_id,
                metadata=metadata,
                scope_path=scope_path,
                correlation_id=correlation_id,
            )
        finally:
            _one_write_landed(in_flight, conversation_id)
        # The cached prompt context ends at the turn before this one.
        self._sdk._invalidate_prompt_cache(conversation_id)
        # Mirror the turn into the local ST store only AFTER the server
        # acknowledges the write (D3 in the plan). Append on success guarantees
        # the SDK cache and the server's view stay consistent w.r.t. which turns
        # the next compaction will see. Gated on ``_st_store_active`` (overlay OR
        # authoritative) — NOT on ``_is_st_authoritative`` alone — so the
        # read-your-writes overlay (default on) captures the turn even with the
        # authoritative flag off [C1]. The server's ``recorded_at`` is adopted as
        # the timestamp so SDK-local and server clocks don't diverge.
        if self._sdk._st_store_active():
            try:
                recorded_at = result.get("recorded_at") if isinstance(result, dict) else None
                ts = None
                if recorded_at:
                    try:
                        from datetime import datetime as _dt
                        rv = recorded_at[:-1] + "+00:00" if recorded_at.endswith("Z") else recorded_at
                        ts = _dt.fromisoformat(rv)
                    except Exception:
                        ts = None
                self._sdk._st_store.append_turn(
                    conversation_id=conversation_id,
                    role=role,
                    content=mirror_content,
                    timestamp=ts,
                    # The server's id and its message count for the
                    # conversation after this write. The count is what tells
                    # the store whether it holds the whole conversation.
                    message_id=result.get("message_id") if isinstance(result, dict) else None,
                    server_message_count=(
                        result.get("conversation_message_count")
                        if isinstance(result, dict) else None
                    ),
                    in_flight=in_flight.get(flight_key, 0),
                )
            except Exception as e:
                logger.warning("Failed to append turn to ST store: %s", e)
        self._sdk._invalidate_anticipation_on_write(
            user_id=user_id, customer_id=customer_id
        )
        return result

    async def record_messages_batch(
        self,
        messages: List[Dict[str, Any]],
    ) -> Dict[str, Any]:
        """Record multiple conversation messages in a batch.

        Args:
            messages: List of message dicts with conversation_id, role, content,
                etc. A message may also carry ``scope_path``, the rung, spelled
                exactly as in ``record_message``. ``content`` may be a list of
                parts, as in ``record_message``.

        Returns:
            Dict with total, succeeded, failed, results[]
        """
        for _msg in messages:
            validate_conversation_id(_msg.get("conversation_id"))
        # Each message may carry its own model / context_window, like
        # record_message; SDKConfig's are the default.
        messages = [
            {
                **{k: v for k, v in _msg.items() if k not in ("model", "context_window")},
                "metadata": with_agent_model(
                    _msg.get("metadata"), model=_msg.get("model"),
                    context_window=_msg.get("context_window"), config=getattr(self._sdk, "_config", None),
                ) or {},
            }
            for _msg in messages
        ]
        mirror_contents = [
            _mirror_text(m.get("content", ""), what=f"messages[{i}].content")
            for i, m in enumerate(messages)
        ]
        controller = self._ensure_controller()
        correlation_id = generate_correlation_id(self._sdk.instance_id)
        result = await controller.record_messages_batch(
            messages=messages,
            correlation_id=correlation_id,
        )
        if self._sdk._st_store_active():
            # Best-effort mirror: only the rows the server confirmed succeeded
            # should be reflected in local cache. ``results`` lists the stored
            # rows only, in input order, and ``errors`` names the failed ones
            # by index, so the two are paired up by ``_stored_batch_rows``.
            mirror_by_message = {id(m): c for m, c in zip(messages, mirror_contents)}
            for msg, res in _stored_batch_rows(messages, result):
                if not isinstance(res, dict) or not res.get("message_id"):
                    continue
                try:
                    self._sdk._st_store.append_turn(
                        conversation_id=msg.get("conversation_id", ""),
                        role=msg.get("role", "user"),
                        content=mirror_by_message.get(id(msg), msg.get("content", "")),
                        message_id=res.get("message_id"),
                        server_message_count=res.get("conversation_message_count"),
                        in_flight=self._sdk._st_writes_in_flight.get(
                            normalize_conversation_id(msg.get("conversation_id", "")), 0
                        ),
                    )
                except Exception as e:
                    logger.warning("Failed to append batch turn to ST store: %s", e)
        for msg in messages:
            self._sdk._invalidate_prompt_cache(msg.get("conversation_id"))
            self._sdk._invalidate_anticipation_on_write(
                user_id=msg.get("user_id"), customer_id=msg.get("customer_id")
            )
        return result

    async def ingest_transcript(
        self,
        conversation_id: str,
        user_id: str,
        transcript: Union[str, List[TranscriptTurn]],
        customer_id: Optional[str] = None,
        conversation_type: Optional[str] = None,
        analysis: Optional[Dict[str, Any]] = None,
        metadata: Optional[Dict[str, Any]] = None,
        started_at: Optional[datetime] = None,
        ended_at: Optional[datetime] = None,
        scope_path: Optional[Dict[str, str]] = None,
    ) -> TranscriptIngestResponse:
        """One-shot push of a full conversation transcript for async ingestion.

        Records the whole transcript, enqueues background extraction, and fires
        a summary compaction — then returns immediately. Nothing here sits on a
        hot path; poll completion with ``sdk.memories.status(ingestion_id)`` or
        ``sdk.memories.wait_for_completion(ingestion_id)``. This is the
        call-end half of the async integration (the call-start half is
        ``sdk.fetch(context_mode="conversation-summary")``).

        ``conversation_id`` is an **arbitrary client string** (e.g. a call id or
        ``"{phone}:{call_start_iso}"``). Unlike ``record_message``, it is
        **not** validated as a UUID client-side — the server coerces it and
        echoes the original back as ``external_conversation_id``.

        The push is idempotent on ``(conversation_id, transcript)``:
        - re-pushing the identical transcript returns ``status="duplicate"``
          with the original ``ingestion_id`` (retries are free);
        - pushing a *different* transcript under the same ``conversation_id``
          raises :class:`TranscriptConflictError` (409) — a call's transcript
          is immutable; mint a new ``conversation_id`` for a new call.

        Args:
            conversation_id: Client's call/conversation id (any string).
            user_id: Caller identity (e.g. an E.164 phone number).
            transcript: Either a plain string (the server splits it on the
                turn grammar) or a ``List[TranscriptTurn]`` (preferred — it
                preserves per-turn timestamps and speaker labels).
            customer_id: Required on B2B (strict-isolation) instances; omit on
                B2C (``equals_customer``) where the server collapses it.
            conversation_type: Free-form, ≤64 chars (e.g. "voice"|"text").
            analysis: Client-supplied analysis JSON (≤64KB). Stored verbatim
                and used as high-confidence extraction hints.
            metadata: Open-ended metadata (≤64KB).
            started_at: Conversation start time.
            ended_at: Conversation end time.

        Returns:
            TranscriptIngestResponse with the coerced + external conversation
            ids, the ``ingestion_id`` handle, ``status``, ``turns_recorded``,
            ``summary_status`` and ``queued_at``.

        Raises:
            InvalidInputError: 400/422 (empty transcript; B2B missing
                customer_id; oversized fields).
            TranscriptConflictError: 409 — conflicting transcript for an
                existing ``conversation_id``.
            RateLimitError / InsufficientCreditsError: as applicable.
        """
        # NOTE: deliberately NO validate_conversation_id() here — the id is a
        # free-form client string the server coerces (spec §4.1).
        self._sdk._check_customer_id(customer_id, where="ConversationInterface.ingest_transcript")
        self._sdk._ensure_initialized()
        # Refused here, as the JS SDK refuses them, rather than sent for the
        # server to refuse: the same InvalidInputError, without the request.
        if not conversation_id:
            raise InvalidInputError("conversation_id is required")
        if not user_id:
            raise InvalidInputError("user_id is required")
        if transcript is None:
            raise InvalidInputError("transcript is required")
        correlation_id = generate_correlation_id(self._sdk.instance_id)
        start_time = datetime.now(timezone.utc)

        # Normalize the transcript into a JSON-serializable body value.
        if isinstance(transcript, str):
            transcript_payload: Any = transcript
        else:
            # Coerce plain dicts through the model too — otherwise raw
            # datetime values inside dicts reach the JSON transport
            # un-serialized and fail as a (retried) transient error.
            transcript_payload = [
                (t if isinstance(t, TranscriptTurn)
                 else TranscriptTurn.model_validate(t)).model_dump(mode="json")
                for t in transcript
            ]

        body: Dict[str, Any] = {
            "conversation_id": conversation_id,
            "user_id": user_id,
            "transcript": transcript_payload,
        }
        # Conditional body keys — omit unset optionals so the wire body stays
        # minimal and the server applies its own defaults.
        if customer_id is not None:
            body["customer_id"] = customer_id
        if conversation_type is not None:
            body["conversation_type"] = conversation_type
        if analysis is not None:
            body["analysis"] = analysis
        if metadata is not None:
            body["metadata"] = metadata
        if started_at is not None:
            body["started_at"] = started_at.isoformat()
        if ended_at is not None:
            body["ended_at"] = ended_at.isoformat()
        # The rung these memories belong to. Only needed on a ladder with a
        # level between your customer and your user levels, where two ids cannot
        # say which one a transcript belongs to and the server refuses rather
        # than guessing. Omitted when unset, so an existing caller sends exactly
        # the body it sent before.
        if scope_path:
            body["scope"] = scope_path

        emit_memory_event(
            self._sdk._telemetry_collector,
            TelemetryEventType.CONVERSATION_INGEST,
            correlation_id=correlation_id,
            status="started",
            scope="conversation",
        )

        try:
            auth_context = await self._sdk._get_auth_context(correlation_id)
            result = await self._sdk._http_transport.post(
                "/v1/conversations/ingest",
                auth_context=auth_context,
                json=body,
                correlation_id=correlation_id,
            )
            response = TranscriptIngestResponse.from_cloud_response(result)

            latency_ms = int(
                (datetime.now(timezone.utc) - start_time).total_seconds() * 1000
            )
            emit_memory_event(
                self._sdk._telemetry_collector,
                TelemetryEventType.CONVERSATION_INGEST,
                correlation_id=correlation_id,
                latency_ms=latency_ms,
                status="success",
                scope="conversation",
            )
            self._sdk._invalidate_anticipation_on_write(
                user_id=user_id, customer_id=customer_id
            )
            return response

        except Exception as e:
            latency_ms = int(
                (datetime.now(timezone.utc) - start_time).total_seconds() * 1000
            )
            emit_memory_event(
                self._sdk._telemetry_collector,
                TelemetryEventType.CONVERSATION_INGEST,
                correlation_id=correlation_id,
                latency_ms=latency_ms,
                status="error",
                error_code=type(e).__name__,
                scope="conversation",
            )
            raise


class ConversationContextInterface:
    """Conversation context operations."""

    def __init__(self, sdk: MaximemSynapSDK):
        self._sdk = sdk

    # ------------------------------------------------------------------
    # Phase 4: typed compaction-update subscription
    # ------------------------------------------------------------------

    def subscribe_to_compaction_updates(
        self,
        conversation_id: str,
        callback: Callable[[Dict[str, Any]], Any],
    ) -> Callable[[], None]:
        """Register ``callback`` to fire whenever a ``compaction_update``
        bundle arrives on the Listen stream for ``conversation_id``.

        Without this typed API, callers had to subscribe to every bundle
        via ``sdk.instance.listen(on_context=...)`` and filter for
        ``_bundle_type == "compaction_update"`` themselves. This wraps that
        for the common case.

        Multiple callbacks can be registered for the same conversation;
        they fire in registration order. Both sync and ``async def``
        callables are accepted — async ones are scheduled via
        ``asyncio.create_task`` (and silently skipped if no event loop
        is running, matching the standard SDK callback contract).

        Returns an ``unsubscribe()`` thunk that removes this specific
        subscription. Calling it more than once is a no-op.

        Args:
            conversation_id: Conversation to subscribe to. Must be non-empty.
            callback: Receives the raw bundle dict (same shape passed to
                ``on_context``). The ``conversation_context`` sub-dict
                carries the compaction's ``summary``, ``compaction_id``,
                ``end_timestamp``, etc.

        Returns:
            Callable that removes this subscription when invoked.

        Raises:
            InvalidInputError: If ``conversation_id`` is empty.
        """
        if not conversation_id:
            raise InvalidInputError("conversation_id is required")
        if callback is None:
            raise InvalidInputError("callback is required")

        sdk = self._sdk
        conversation_id = normalize_conversation_id(conversation_id)
        with sdk._compaction_subscribers_lock:
            subs = sdk._compaction_subscribers.setdefault(conversation_id, [])
            subs.append(callback)

        unsubscribed = [False]

        def unsubscribe() -> None:
            if unsubscribed[0]:
                return
            unsubscribed[0] = True
            with sdk._compaction_subscribers_lock:
                subs2 = sdk._compaction_subscribers.get(conversation_id)
                if not subs2:
                    return
                try:
                    subs2.remove(callback)
                except ValueError:
                    pass
                if not subs2:
                    sdk._compaction_subscribers.pop(conversation_id, None)

        return unsubscribe

    def unsubscribe_all_compaction_updates(
        self, conversation_id: Optional[str] = None
    ) -> int:
        """Remove subscribers. If ``conversation_id`` is provided, only
        subscribers for that conversation are removed; otherwise every
        subscriber across every conversation is removed. Returns the
        count removed.
        """
        sdk = self._sdk
        with sdk._compaction_subscribers_lock:
            if conversation_id is None:
                count = sum(len(v) for v in sdk._compaction_subscribers.values())
                sdk._compaction_subscribers.clear()
                return count
            popped = sdk._compaction_subscribers.pop(
                normalize_conversation_id(conversation_id), None)
            return len(popped) if popped else 0

    async def fetch(
        self,
        conversation_id: str,
        search_query: Optional[List[str]] = None,
        max_results: int = 10,
        types: Optional[List[str]] = None,
        mode: str = "fast",
        precision_level: str = "high",
        # The moment the question is being asked, so the server can resolve a
        # period the question names ("in March", "two months ago") instead of
        # counting back from now. Absent means now, which is what every
        # existing caller gets, byte-identical.
        #
        # Lenient on the server: "2023-03-11", "2023/03/11 21:26" and
        # "2023/03/11 (Sat) 21:26" all parse, and anything unreadable falls
        # back to now with a warning rather than failing the read.
        query_date: Optional[str] = None,
        # How many items each search query may contribute when `search_query`
        # holds more than one, so a query with many strong matches cannot take
        # every place. `max_results` stays the ceiling on the whole response.
        # Left out, or with one query, the response is the best `max_results`
        # overall, which is what every existing caller gets, byte-identical.
        max_results_per_query: Optional[int] = None,
        user_id: Optional[str] = None,
        customer_id: Optional[str] = None,
        scope_path: Optional[Dict[str, str]] = None,
        # "by_type" (default): the five typed lists, as every earlier SDK
        # version got them. "ranked": also `response.items`, every item once in
        # the order the server ranked them across types, with chunks typed as
        # excerpts; the typed lists are then views of those items. Sent only
        # when "ranked", so a default fetch sends the body it always did.
        response_shape: str = "by_type",
        # Document filters (D123). Each is sent only when set, so a fetch
        # without them sends the body it always did; set, they are part of the
        # cache key and need a search_query (D185). See document_filters.
        kinds: Optional[List[str]] = None,
        document_types: Optional[List[str]] = None,
        document_ids: Optional[List[str]] = None,
        as_of: Optional[Union[str, datetime]] = None,
        # T54: tilts the source-kind weight (D122); one of the kinds values.
        source_kind_hint: Optional[str] = None,
    ) -> ContextResponse:
        """Fetch context for a conversation.

        Args:
            conversation_id: The conversation to fetch context for
            search_query: Optional search queries. Without one, the response
                is the conversation's state instead of a search: its
                ``conversation_context`` holds the summary, the turns after it
                and ``formatted_context``, the same as ``get_context_for_prompt``,
                and the memory lists are empty.
            max_results: Maximum results to return (default 10)
            types: Context types to include (default all)
            mode: Retrieval mode - "fast" (default) or "accurate"
            precision_level: "high" (default) keeps the server-side relevance-refinement
                pass; "medium" skips it for faster, less precisely filtered results.
                  - "fast": Direct query, low latency (~50-100ms)
                  - "accurate": LLM-enhanced queries, higher quality (~200-500ms)
            user_id: Optional external user id. Section 15 — passing this
                     scopes the in-process anticipation cache lookup to that
                     user, preventing a bundle pushed for User A from being
                     served on User B's conversation lookup. Strongly
                     recommended; will become required in a future release.
                     Also forwarded to the cloud so the conversation-fetch
                     route doesn't have to derive scope from a (possibly
                     not-yet-written) conversation row.
            customer_id: Optional external customer id, forwarded with
                     ``user_id`` for the same reason.

        Returns:
            ContextResponse with facts, preferences, episodes, etc.
        """
        self._sdk._check_customer_id(customer_id, where="ConversationContextInterface.fetch")
        self._sdk._ensure_initialized()
        # validate_conversation_id passes an empty id (it checks the format of
        # one that is there), and the server answers an empty id with an empty
        # result. Refused here, as the JS SDK refuses it.
        if not conversation_id:
            raise InvalidInputError("conversation_id is required")
        validate_conversation_id(conversation_id)

        # Validate mode
        valid_modes = ("fast", "accurate")
        if mode not in valid_modes:
            raise InvalidInputError(f"Invalid mode '{mode}'. Must be one of: {valid_modes}")
        valid_precision = ("high", "medium")
        if precision_level not in valid_precision:
            raise InvalidInputError(
                f"Invalid precision_level '{precision_level}'. Must be one of: {valid_precision}"
            )
        if response_shape not in RESPONSE_SHAPES:
            raise InvalidInputError(
                f"Invalid response_shape '{response_shape}'. Must be one of: {RESPONSE_SHAPES}"
            )
        _validate_search_query_input(search_query)
        doc_filters = document_filters(
            search_query, kinds=kinds, document_types=document_types,
            document_ids=document_ids, as_of=as_of,
            source_kind_hint=source_kind_hint,
        )

        # No query: the conversation's state, the same answer
        # get_context_for_prompt gives. There is nothing to search for, and the
        # search the server ran instead embedded an empty string and ranked
        # memories against it.
        if not has_query(search_query):
            prompt = await self.get_context_for_prompt(conversation_id=conversation_id)
            state = ContextResponse.from_cloud_response(
                conversation_state_context(prompt.model_dump(mode="json"), conversation_id),
                ResponseMetadata(
                    correlation_id=generate_correlation_id(self._sdk.instance_id),
                    ttl_seconds=0,
                    source="conversation_state",
                    retrieved_at=datetime.now(timezone.utc),
                ),
                response_shape=response_shape,
            )
            # Read-your-writes, as on the search path below: a turn this
            # process recorded and the server has not stored yet is not lost.
            _overlay_local_recent_turns(self._sdk, state, conversation_id)
            return state

        correlation_id = generate_correlation_id(self._sdk.instance_id)
        start_time = datetime.now(timezone.utc)
        cache_hit = False

        # Build cache key params
        cache_params = {
            "search_query": search_query,
            "max_results": max_results,
            "types": types,
            "mode": mode,
            "precision_level": precision_level,
            # PART OF THE KEY when "ranked": a by-type entry has no `items` and
            # must not answer a ranked fetch. Absent at the default, so every
            # existing key is the key it was.
            **({"response_shape": response_shape} if response_shape != "by_type" else {}),
            # ⚠ PART OF THE KEY, for the same reason scope_path is below: it
            # changes which items the server keeps, so two fetches differing
            # only in the date they name must not share one cached answer.
            "query_date": query_date,
            # ⚠ PART OF THE KEY when set: it decides which items fill the
            # response. Absent from the dict when unset, so the key of every
            # fetch that does not use it is the key it had before.
            **({"max_results_per_query": max_results_per_query} if max_results_per_query else {}),
            # ⚠ The rung this read is addressed to is PART OF THE KEY.
            #
            # `scope_path` reached the request body and nothing else, so two
            # fetches differing only in the rung they named hashed to one key
            # and whichever ran first served the other for the whole TTL —
            # without a request leaving the process, so no server log shows it.
            # Measured on production 2026-08-27: a customer-scope read for
            # practice "riverside" returned practice "high-street"'s equipment
            # facts, and clearing the cache between the two calls made both
            # correct. Same shape as the 0.4.3 defect where the key omitted
            # instance_id and two instances shared one database.
            "scope_path": scope_path,
            # ⚠ PART OF THE KEY when set (D120): they decide which items
            # answer. Absent when unset, so every existing key is unchanged.
            **doc_filters,
        }

        # Check anticipation cache first (bundles pre-fetched via gRPC stream).
        # Section 15: thread user_id through so the per-user filter can do
        # its job. Without this, the lookup matched conversation_id alone and
        # could return bundles whose entity_id was a *different* user.
        #
        # Funnel scope: thread (user_id, customer_id, client_id) so the
        # lookup widens to customer-shared and client-shared bundles when
        # appropriate. See AnticipationCache._get_valid_bundle_ids.
        # The rung this read is addressed to, in the same words the server
        # stamped on the bundles it pushed. A prefetched bundle is servable
        # only at the rung it was prefetched for; without this the cache
        # matched on entity and conversation alone and a bundle fetched for
        # one rung answered a caller standing at another, entirely inside this
        # process, so no server log shows it. `None` when no path was named,
        # which is every caller who has not turned nested scoping on, and that
        # case behaves exactly as it did.
        _rung = _rung_key(scope_path)

        # A prefetched bundle was assembled with no period restriction, so it
        # cannot answer a request that names one. Same class as the scope_path
        # defect described above: a bundle built for one question served to a
        # different one, entirely inside this process and invisible to every
        # server log. Skipping the cache costs one round trip; serving a bundle
        # that ignores the date costs the answer. Deliberately kept: only
        # benchmarks and evaluation tools send a date. A per-query share
        # (max_results_per_query) no longer skips: the hit applies it, by the
        # server's rule (anticipation_cache.reserve_per_query).
        anticipated = None if query_date else None if _SKIP_ANTICIPATION.get() else self._sdk._anticipation_cache.lookup(
            search_query=search_query,
            entity_id=user_id,
            conversation_id=conversation_id,
            customer_id=customer_id,
            client_id=self._sdk._client_id,
            scope_rung=_rung,
            # The caller's own limits: a hit serves what a miss would.
            max_items=max_results,
            max_results_per_query=max_results_per_query,
            # Kind, type and id filters run in the cache, before the
            # per-query share (D120). as_of is never answered from it.
            filters=doc_filters or None,
        )
        # A borderline match races the server (semantic_match.race_deadline_ms):
        # its answer if it is in time, the cached one if not.
        raced = await _race_borderline(anticipated, lambda: self.fetch(conversation_id=conversation_id, search_query=search_query, max_results=max_results, max_results_per_query=max_results_per_query, types=types, mode=mode, precision_level=precision_level, user_id=user_id, customer_id=customer_id, scope_path=scope_path, response_shape=response_shape, **doc_filters))
        if raced is not None:
            return raced
        if anticipated:
            response = _build_anticipation_response(
                anticipated, correlation_id, start_time,
                scope="conversation", mode=mode,
                telemetry_collector=self._sdk._telemetry_collector,
                response_shape=response_shape,
            )
            asyncio.ensure_future(_emit_context_used_event(
                self._sdk,
                bundle_id=anticipated.get("bundle_id", ""),
                served_item_ids=_extract_served_item_ids(anticipated),
                scope="conversation",
                conversation_id=conversation_id,
                source_bundle_ids=anticipated.get("source_bundle_ids", []),
                search_query=search_query,
            ))
        else:
            # Check local cache
            cached = self._sdk._cache_manager.get(
                scope=CacheScope.CONVERSATION,
                entity_id=conversation_id,
                context_type="context",
                query=cache_params,
            )

            if cached:
                cache_hit = True
                data = json.loads(cached)
                metadata = ResponseMetadata(
                    correlation_id=correlation_id,
                    ttl_seconds=0,  # Already in cache
                    source="cache",
                    retrieved_at=datetime.now(timezone.utc),
                )
                response = ContextResponse.from_cloud_response(
                    data, metadata, response_shape=response_shape)
            else:
                # Fetch from cloud
                auth_context = await self._sdk._get_auth_context(correlation_id)

                # Phase 2: when we have a warm local ST cache for this
                # conversation, tell the server to skip ST assembly.
                skip_server_st = _should_skip_server_st(self._sdk, conversation_id)
                body = {
                    "conversation_id": conversation_id,
                    "search_query": search_query,
                    "max_results": max_results,
                    "types": types or ["all"],
                    "mode": mode,
                    # Pass scope ids when the caller supplied them so the
                    # server doesn't have to derive them from the
                    # conversation table. Avoids the async-write /
                    # sync-read race against the tracker.
                    **({"user_id": user_id} if user_id else {}),
                    **({"customer_id": customer_id} if customer_id else {}),
                }
                if precision_level != "high":
                    body["precision_level"] = precision_level
                if response_shape != "by_type":
                    body["response_shape"] = response_shape
                # Omitted at its default, like precision_level above. The golden
                # payloads in CONTRACT/conformance/request_payloads.json are
                # byte-for-byte, so an always-present key would break every
                # existing case and every caller who never sets it.
                if query_date:
                    body["query_date"] = query_date
                # Omitted when unset, like query_date above. A prefetched
                # bundle was not assembled under a share either, which is why
                # the lookup above is skipped when one is named.
                if max_results_per_query:
                    body["max_results_per_query"] = max_results_per_query
                if skip_server_st:
                    body["include_conversation_context"] = False
                # Nested scoping. Names each rung of the client's own ladder
                # down to the one this request is happening at, for example
                # {"customer": "acme", "team": "payments", "user": "d-42"}.
                #
                # Only sent when supplied, so a caller who does not use custom
                # levels sends exactly the body they sent before. The server
                # refuses a path that skips a rung and names the rung it wanted,
                # rather than guessing, because a wrong guess at or above the
                # tenant would cross a customer boundary.
                if scope_path:
                    body["scope"] = scope_path
                # Document filters (D123): only when set, last.
                body.update(doc_filters)
                result = await self._sdk._http_transport.post(
                    "/v1/context/conversation/fetch",
                    auth_context=auth_context,
                    json=body,
                    correlation_id=correlation_id,
                )

                metadata = ResponseMetadata(
                    correlation_id=correlation_id,
                    ttl_seconds=result.get("ttl_seconds", 300),
                    source="cloud",
                    retrieved_at=datetime.now(timezone.utc),
                )
                context_data = result.get("context", {})
                if "conversation_context" in result:
                    context_data["conversation_context"] = result["conversation_context"]
                # Carried across for the same reason: `retrieval` is a SIBLING
                # of `context` in the body, so the factory never saw it and the
                # server's own failure signal was dropped by this SDK.
                if "retrieval" in result:
                    context_data["retrieval"] = result["retrieval"]
                response = ContextResponse.from_cloud_response(
                    context_data, metadata, response_shape=response_shape)
                # NB: when skip_server_st is set the server omits
                # conversation_context; the local ST block is spliced back on by
                # _overlay_local_recent_turns in the common tail below (which also
                # refreshes the verbatim tail on the non-skip path).

                # Cache the result (skip empty responses to avoid caching transient failures)
                if any(context_data.get(k) for k in ("facts", "preferences", "episodes", "emotions", "temporal_events", "items", "conversation_context")):
                    self._sdk._cache_manager.set(
                        scope=CacheScope.CONVERSATION,
                        entity_id=conversation_id,
                        context_type="context",
                        value=json.dumps(context_data).encode(),
                        ttl_seconds=metadata.ttl_seconds,
                        query=cache_params,
                    )

            # Emit telemetry
            latency_ms = int((datetime.now(timezone.utc) - start_time).total_seconds() * 1000)
            cache_origin = "local_http_cache" if cache_hit else "cloud_fetch"
            emit_fetch_event(
                self._sdk._telemetry_collector,
                scope="conversation",
                correlation_id=correlation_id,
                latency_ms=latency_ms,
                cache_hit=cache_hit,
                mode=mode,
                cache_origin=cache_origin,
            )

        # Read-your-writes: overlay the SDK's local verbatim short-term tail
        # onto whatever branch produced `response` (cloud, http-cache, or
        # anticipation-cache). Self-gates on st_verbatim_overlay and on a warm
        # local store entry; no-op otherwise, so a cold store leaves the
        # server's recent_turns untouched. Runs before the audit/telemetry
        # emits so the ContextAssembled snapshot reflects what the consumer sees.
        _overlay_local_recent_turns(self._sdk, response, conversation_id)

        # Auto-emit context_fetch for server-side retrieval history
        items_count = len(response.facts) + len(response.preferences) + len(response.episodes) + len(response.emotions)
        asyncio.ensure_future(_emit_context_fetch_event(
            sdk=self._sdk,
            scope="conversation",
            search_query=search_query,
            types=types,
            mode=mode,
            source=response.metadata.source,
            items_count=items_count,
            conversation_id=conversation_id,
        ))

        # Audit enrichment — fire-and-forget snapshot of the composition
        # the consumer LLM will actually see (D4/D5 in the plan).
        asyncio.ensure_future(_emit_context_assembled_event(
            sdk=self._sdk,
            correlation_id=correlation_id,
            response=response,
            scope="conversation",
            start_time=start_time,
            conversation_id=conversation_id,
            user_id=user_id or "",
            customer_id=customer_id or "",
        ))

        # Periodic user summary injection. Section 15 — only inject when the
        # caller passed a user_id; without it we cannot safely scope the
        # summary lookup, so we skip rather than risk cross-user splice.
        turn = self._sdk._increment_turn(conversation_id)
        if user_id and self._sdk._should_inject_user_summary(conversation_id):
            summary = self._sdk._anticipation_cache.lookup_user_summary(
                entity_id=user_id, scope_rung=_rung,
            )
            if summary:
                response = _merge_user_summary_into_response(response, summary)
                logger.debug("Injected user summary at turn %d for conversation %s", turn, conversation_id)

        return response

    async def compact(
        self,
        conversation_id: str,
        strategy: Optional[str] = None,
        compaction_level: Optional[str] = None,
        target_tokens: Optional[int] = None,
        force: bool = False,
    ) -> CompactionTriggerResponse:
        """Trigger async conversation compaction.

        Compaction runs asynchronously on the server. Use
        get_compaction_status() to poll for completion, then
        get_compacted() to retrieve the result.

        Args:
            conversation_id: The conversation to compact
            strategy: Override strategy (aggressive, balanced, conservative, adaptive)
            compaction_level: Backward-compatible alias for strategy
            target_tokens: Override target token count
            force: Compact even if under threshold

        Returns:
            CompactionTriggerResponse with compaction_id and status

        .. versionchanged:: 0.4.0
            A "Compaction already in progress" 409 is now raised as a
            **permanent** :class:`ConflictError` immediately, instead of being
            retried as a transient error and eventually surfacing as one. This
            is intentional — a 409 here means another compaction already holds
            the lock, and retrying cannot change that.
        """
        self._sdk._ensure_initialized()
        validate_conversation_id(conversation_id)

        correlation_id = generate_correlation_id(self._sdk.instance_id)
        start_time = datetime.now(timezone.utc)

        auth_context = await self._sdk._get_auth_context(correlation_id)

        resolved_strategy = strategy or compaction_level

        result = await self._sdk._http_transport.post(
            "/v1/conversations/compact",
            auth_context=auth_context,
            json={
                "conversation_id": conversation_id,
                "strategy": resolved_strategy,
                "target_tokens": target_tokens,
                "force": force,
            },
            correlation_id=correlation_id,
        )

        # Emit telemetry
        latency_ms = int((datetime.now(timezone.utc) - start_time).total_seconds() * 1000)
        from .telemetry.models import TelemetryEventType
        self._sdk._telemetry_collector.emit(
            event_type=TelemetryEventType.COMPACT_CONTEXT,
            correlation_id=correlation_id,
            latency_ms=latency_ms,
            scope="conversation",
            status="success",
        )

        response = CompactionTriggerResponse(
            compaction_id=result.get("compaction_id", "pending"),
            conversation_id=result.get("conversation_id", conversation_id),
            status=result.get("status", "in_progress"),
            trigger_type=result.get("trigger_type", "manual_api"),
            initiated_at=result.get("initiated_at", datetime.now(timezone.utc)),
            estimated_completion_seconds=result.get("estimated_completion_seconds", 60),
            previous_context=result.get("previous_context"),
            previous_context_age_seconds=result.get("previous_context_age_seconds"),
            previous_compaction_id=result.get("previous_compaction_id"),
        )

        # Cache previous_context locally so get_compacted() can serve it
        if response.previous_context:
            try:
                self._sdk._cache_manager.set(
                    scope=CacheScope.CONVERSATION,
                    entity_id=conversation_id,
                    context_type="compacted_full",
                    value=json.dumps(response.previous_context).encode(),
                    ttl_seconds=300,
                    query={"format": "structured"},
                )
            except Exception:
                pass  # Non-critical

        return response

    async def get_compacted(
        self,
        conversation_id: str,
        version: Optional[int] = None,
        format: str = "structured",
    ) -> Optional[CompactionResponse]:
        """Get existing compacted context without triggering new compaction.

        Checks local SDK cache first (unless a specific version is requested).
        On cache miss, fetches from cloud and caches the result for 5 minutes.

        Args:
            conversation_id: ID of the conversation
            version: Specific version number (latest if not specified).
                     When specified, always fetches from cloud (skip cache).
            format: Output format (structured, narrative, injection)

        Returns:
            CompactionResponse if exists, None otherwise
        """
        self._sdk._ensure_initialized()
        if not conversation_id:
            raise InvalidInputError("conversation_id is required")
        validate_conversation_id(conversation_id)

        correlation_id = generate_correlation_id(self._sdk.instance_id)

        # SDK-authoritative path: serve from the in-memory ST store when
        # the feature is on, a compaction has been received, and the
        # caller hasn't pinned a specific version (we only cache the
        # latest).
        if version is None and self._sdk._is_st_authoritative():
            try:
                entry = self._sdk._st_entry_is_complete(conversation_id)
                if entry and entry.has_compaction():
                    from .formatter.context_for_prompt import LocalContextFormatter
                    rendered = LocalContextFormatter.render_compacted(
                        entry, format=format, correlation_id=correlation_id
                    )
                    if rendered is not None:
                        return rendered
            except Exception as e:
                logger.warning(
                    "ST-cache get_compacted render failed (falling through): %s", e
                )

        # Check local cache first (skip when version is pinned)
        if version is None:
            try:
                cached = self._sdk._cache_manager.get(
                    scope=CacheScope.CONVERSATION,
                    entity_id=conversation_id,
                    context_type="compacted_full",
                    query={"format": format},
                )
                if cached:
                    return CompactionResponse(**json.loads(cached))
            except Exception:
                pass  # Cache miss or error — fall through to cloud fetch

        try:
            auth_context = await self._sdk._get_auth_context(correlation_id)

            params = {"format": format}
            if version is not None:
                params["version"] = version

            result = await self._sdk._http_transport.get(
                f"/v1/conversations/{conversation_id}/compacted",
                auth_context=auth_context,
                params=params,
                correlation_id=correlation_id,
            )

            metadata = ResponseMetadata(
                correlation_id=correlation_id,
                ttl_seconds=result.get("ttl_seconds", 300),
                source="cloud",
                retrieved_at=datetime.now(timezone.utc),
            )

            response = CompactionResponse(
                compacted_context=result.get("formatted_context", ""),
                original_token_count=result.get("original_token_count", 0),
                compacted_token_count=result.get("compacted_token_count", 0),
                compression_ratio=result.get("compression_ratio", 0.0),
                level_applied=CompactionLevel(result.get("strategy_used", "adaptive")),
                metadata=metadata,
                compaction_id=result.get("compaction_id"),
                strategy_used=result.get("strategy_used"),
                validation_score=result.get("validation_score"),
                validation_passed=result.get("validation_passed"),
                facts=result.get("facts", []),
                decisions=result.get("decisions", []),
                preferences=result.get("preferences", []),
                current_state=result.get("current_state"),
                quality_warning=result.get("quality_warning"),
            )

            # Cache the response locally (5 min TTL)
            try:
                self._sdk._cache_manager.set(
                    scope=CacheScope.CONVERSATION,
                    entity_id=conversation_id,
                    context_type="compacted_full",
                    value=response.model_dump_json().encode(),
                    ttl_seconds=300,
                    query={"format": format},
                )
            except Exception:
                pass  # Non-critical — caching is best-effort

            return response

        except ContextNotFoundError:
            return None

    async def get_compaction_status(
        self,
        conversation_id: str,
    ) -> CompactionStatusResponse:
        """Get compaction status for a conversation.

        Checks the anticipation cache first — if a ``compaction_update``
        bundle was received via gRPC for this conversation, returns
        ``status="completed"`` immediately without a cloud round-trip.

        Returns info about:
        - Whether compacted context exists
        - Whether it's stale
        - Whether compaction is in progress

        Args:
            conversation_id: ID of the conversation

        Returns:
            CompactionStatusResponse with status information
        """
        self._sdk._ensure_initialized()
        if not conversation_id:
            raise InvalidInputError("conversation_id is required")
        validate_conversation_id(conversation_id)

        # Check anticipation cache for a compaction_update bundle
        try:
            for entry in self._sdk._anticipation_cache._entries.values():
                if (
                    entry.bundle_type == "compaction_update"
                    and entry.conversation_id == conversation_id
                ):
                    ctx = entry.bundle.get("conversation_context", {})
                    return CompactionStatusResponse(
                        conversation_id=conversation_id,
                        status="completed",
                        compaction_id=ctx.get("compaction_id"),
                        completed_at=ctx.get("compacted_at"),
                    )
        except Exception:
            pass  # Fall through to cloud fetch

        correlation_id = generate_correlation_id(self._sdk.instance_id)
        auth_context = await self._sdk._get_auth_context(correlation_id)

        result = await self._sdk._http_transport.get(
            f"/v1/conversations/{conversation_id}/compaction/status",
            auth_context=auth_context,
            correlation_id=correlation_id,
        )

        return CompactionStatusResponse(**result)

    async def get_context_for_prompt(
        self,
        conversation_id: str,
        style: str = "structured",
        search_history: bool = True,
        query: Optional[str] = None,
    ) -> ContextForPromptResponse:
        """Get compacted context + recent un-compacted messages for LLM prompt injection.

        Returns a single ``formatted_context`` string that combines the compacted
        history with any messages that arrived after the last compaction cutoff,
        ready to inject into an LLM prompt. Also provides raw ``recent_messages``
        for custom formatting.

        If no compaction exists yet, all conversation messages are returned as
        recent messages so the method is useful even before the first compaction.

        Once a compaction exists, the earlier turns it replaced are searched on
        this machine (never on the server) for ``query``, by default the latest
        user message, and the best matches are appended verbatim after the
        recent messages and returned in ``history_excerpts``. The compaction
        keeps where things stand; these carry the exact words and figures it
        leaves out.

        Args:
            conversation_id: ID of the conversation
            style: Formatting style - "structured", "narrative", or "bullet_points"
            search_history: search the earlier turns locally (default True)
            query: what to search for; defaults to the latest user message

        Returns:
            ContextForPromptResponse with formatted_context, recent_messages, and metadata
        """
        response = await self._context_for_prompt(conversation_id, style)
        if search_history:
            try:
                response = self._sdk._with_history_excerpts(conversation_id, response, query)
            except Exception as e:  # never fail the prompt over its extras
                logger.warning("Local history search failed for %s: %s", conversation_id, e)
        return response

    async def _context_for_prompt(
        self,
        conversation_id: str,
        style: str = "structured",
    ) -> ContextForPromptResponse:
        """Get compacted context + recent un-compacted messages for LLM prompt injection.

        Returns a single ``formatted_context`` string that combines the compacted
        history with any messages that arrived after the last compaction cutoff,
        ready to inject into an LLM prompt. Also provides raw ``recent_messages``
        for custom formatting.

        If no compaction exists yet, all conversation messages are returned as
        recent messages so the method is useful even before the first compaction.

        Args:
            conversation_id: ID of the conversation
            style: Formatting style - "structured", "narrative", or "bullet_points"

        Returns:
            ContextForPromptResponse with formatted_context, recent_messages, and metadata
        """
        self._sdk._ensure_initialized()
        # An empty id passes validate_conversation_id and was sent as
        # /v1/conversations//...; the JS SDK refuses it. A style the server
        # cannot render was a 500 from it, or silently ignored.
        if not conversation_id:
            raise InvalidInputError("conversation_id is required")
        validate_conversation_id(conversation_id)
        if style not in PROMPT_STYLES:
            raise InvalidInputError(
                f"Invalid style '{style}'. Must be one of: {PROMPT_STYLES}"
            )

        # Stamp start_time + correlation_id up front so every return branch
        # can fire `_emit_context_assembled_event` with consistent assembly
        # timing — the audit row is what powers the Requests-page Composition
        # card and `context_audit_enrichment` row counts. Without an emit
        # from this method, the server's enrichment_watcher has nothing to
        # backfill against (no inbound context-request gRPC event arrives
        # for ST fetches), so the audit table stays empty.
        start_time = datetime.now(timezone.utc)
        correlation_id = generate_correlation_id(self._sdk.instance_id)

        # SDK-authoritative path: render locally from the ST store when
        # the feature is on and the store holds the whole conversation: the
        # server has confirmed a count this entry accounts for. This bypasses
        # the cloud round-trip entirely on the warm path. An entry that is
        # merely present is not enough. After a restart or an eviction it
        # holds one turn, and rendering that as the conversation drops
        # everything said before it.
        st_entry = None
        if self._sdk._is_st_authoritative():
            try:
                st_entry = self._sdk._st_store.get(conversation_id)
                entry = st_entry if st_entry is not None and st_entry.is_complete() else None
                if entry is not None and (
                    entry.has_compaction() or entry.recent_turns
                ):
                    from .formatter.context_for_prompt import LocalContextFormatter
                    response = LocalContextFormatter.render_for_prompt(entry, style=style)
                    asyncio.ensure_future(_emit_context_assembled_event(
                        sdk=self._sdk,
                        correlation_id=correlation_id,
                        response=response,
                        scope="conversation",
                        start_time=start_time,
                        conversation_id=conversation_id,
                        assembly_source_override="sdk_authoritative",
                    ))
                    return response
            except Exception as e:
                logger.warning(
                    "ST-cache get_context_for_prompt render failed (falling through): %s",
                    e,
                )

        # Check local cache first (Tier 2 optimization). Skipped for a
        # conversation this process writes to under the ST-authoritative flag:
        # getting here means its entry is behind the server, and only a fresh
        # answer can bring it back in step (or, for a conversation another
        # process also writes to, be right at all).
        reseeding = st_entry is not None and st_entry.participant
        try:
            cached = None if reseeding else self._sdk._cache_manager.get(
                scope=CacheScope.CONVERSATION,
                entity_id=conversation_id,
                context_type="compacted_context",
                query={"style": style},
            )
            if cached:
                import json as _json
                response = ContextForPromptResponse(**_json.loads(cached))
                asyncio.ensure_future(_emit_context_assembled_event(
                    sdk=self._sdk,
                    correlation_id=correlation_id,
                    response=response,
                    scope="conversation",
                    start_time=start_time,
                    conversation_id=conversation_id,
                    assembly_source_override="http_cache",
                ))
                return _overlay_prompt_recent_messages(self._sdk, response, conversation_id)
        except Exception:
            pass  # Cache miss or error — fall through to cloud fetch

        auth_context = await self._sdk._get_auth_context(correlation_id)

        result = await self._sdk._http_transport.get(
            f"/v1/conversations/{conversation_id}/context-for-prompt",
            params={"style": style},
            auth_context=auth_context,
            correlation_id=correlation_id,
        )

        response = ContextForPromptResponse(
            formatted_context=result.get("formatted_context") or None,
            available=result.get("available", False),
            is_stale=result.get("is_stale", False),
            compression_ratio=result.get("compression_ratio"),
            validation_score=result.get("validation_score"),
            compaction_age_seconds=result.get("compaction_age_seconds"),
            quality_warning=result.get("quality_warning", False),
            recent_messages=result.get("recent_messages", []),
            recent_message_count=result.get("recent_message_count", 0),
            compacted_message_count=result.get("compacted_message_count", 0),
            total_message_count=result.get("total_message_count", 0),
            context_block=result.get("context_block") or None,
            compaction_id=result.get("compaction_id"),
        )

        if reseeding:
            # The server's answer lists every message its summary does not
            # cover, which is exactly what the entry was missing.
            try:
                self._sdk._st_store.reseed(
                    conversation_id,
                    compaction_id=result.get("compaction_id"),
                    recent_messages=result.get("recent_messages") or [],
                    compacted_message_count=result.get("compacted_message_count", 0),
                    total_message_count=result.get("total_message_count", 0),
                )
            except Exception as e:
                logger.warning("Failed to reseed ST store: %s", e)

        # Cache the response locally (5 min TTL)
        try:
            self._sdk._cache_manager.set(
                scope=CacheScope.CONVERSATION,
                entity_id=conversation_id,
                context_type="compacted_context",
                value=response.model_dump_json().encode(),
                ttl_seconds=300,
                query={"style": style},
            )
        except Exception:
            pass  # Non-critical — caching is best-effort

        asyncio.ensure_future(_emit_context_assembled_event(
            sdk=self._sdk,
            correlation_id=correlation_id,
            response=response,
            scope="conversation",
            start_time=start_time,
            conversation_id=conversation_id,
            assembly_source_override="cloud",
        ))
        return _overlay_prompt_recent_messages(self._sdk, response, conversation_id)


class UserInterface:
    """Interface for user-scoped operations."""

    def __init__(self, sdk: MaximemSynapSDK):
        self._sdk = sdk
        self.context = UserContextInterface(sdk)

    async def get_profile(
        self,
        user_id: str,
        customer_id: Optional[str] = None,
    ) -> UserProfileModel:
        """Fetch a caller's profile document (client-defined critical
        attributes + free-text overview).

        Convenience getter over ``GET /v1/users/{user_id}/profile``. The same
        document is also returned inline by
        ``sdk.fetch(context_mode="conversation-summary", include_profile=True)``;
        use this getter for dashboardless debugging or standalone profile reads.

        Args:
            user_id: Caller identity (e.g. an E.164 phone number).
            customer_id: Required on B2B (strict-isolation) instances so the
                profile row resolves to the right tenant; omit on B2C.

        Returns:
            UserProfileModel (``.attributes``, ``.overview``, ``.extras``,
            ``.meta``, plus ``.raw`` for the full document).

        Raises:
            ContextNotFoundError: 404 — no profile exists for this user yet.
        """
        self._sdk._check_customer_id(customer_id, where="UserInterface.get_profile")
        self._sdk._ensure_initialized()
        correlation_id = generate_correlation_id(self._sdk.instance_id)
        start_time = datetime.now(timezone.utc)

        params: Dict[str, Any] = {}
        if customer_id is not None:
            params["customer_id"] = customer_id

        try:
            auth_context = await self._sdk._get_auth_context(correlation_id)
            result = await self._sdk._http_transport.get(
                f"/v1/users/{user_id}/profile",
                auth_context=auth_context,
                params=params or None,
                correlation_id=correlation_id,
            )
            profile_doc = result.get("profile") if isinstance(result, dict) else None
            response = UserProfileModel.from_cloud_response(profile_doc or {})

            latency_ms = int(
                (datetime.now(timezone.utc) - start_time).total_seconds() * 1000
            )
            emit_memory_event(
                self._sdk._telemetry_collector,
                TelemetryEventType.USER_PROFILE_GET,
                correlation_id=correlation_id,
                latency_ms=latency_ms,
                status="success",
                scope="user",
            )
            return response

        except Exception as e:
            latency_ms = int(
                (datetime.now(timezone.utc) - start_time).total_seconds() * 1000
            )
            emit_memory_event(
                self._sdk._telemetry_collector,
                TelemetryEventType.USER_PROFILE_GET,
                correlation_id=correlation_id,
                latency_ms=latency_ms,
                status="error",
                error_code=type(e).__name__,
                scope="user",
            )
            raise


class UserContextInterface:
    """User context operations."""

    def __init__(self, sdk: MaximemSynapSDK):
        self._sdk = sdk

    async def _profile_answer(
        self, user_id: str, customer_id: Optional[str], response_shape: str,
    ) -> Optional[ContextResponse]:
        """A no-query user fetch answered with the profile, or None to fall back.

        None when the user has no profile (404, or profiles are off in MACA and
        none was ever written), when it is empty, or when the profile read
        fails: the caller then makes the fetch it always made, so this can only
        add an answer, never lose one.
        """
        # The caller's input was checked before this point, so any error here
        # is the profile read's own: no profile, or a failure.
        try:
            profile = await self._sdk.user.get_profile(user_id=user_id, customer_id=customer_id)
        except Exception as e:  # noqa: BLE001 — falls back to the search, as before
            if not isinstance(e, ContextNotFoundError):
                logger.debug("profile read for a no-query user fetch failed (falling back): %s", e)
            return None
        raw = profile_context(profile.raw)
        if raw is None:
            return None
        return ContextResponse.from_cloud_response(
            raw,
            ResponseMetadata(
                correlation_id=generate_correlation_id(self._sdk.instance_id),
                ttl_seconds=0,
                source="profile",
                retrieved_at=datetime.now(timezone.utc),
            ),
            response_shape=response_shape,
        )

    async def fetch(
        self,
        user_id: str,
        conversation_id: Optional[str] = None,
        search_query: Optional[List[str]] = None,
        max_results: int = 10,
        types: Optional[List[str]] = None,
        mode: str = "fast",
        precision_level: str = "high",
        # The moment the question is being asked, so the server can resolve a
        # period the question names ("in March", "two months ago") instead of
        # counting back from now. Absent means now, which is what every
        # existing caller gets, byte-identical.
        #
        # Lenient on the server: "2023-03-11", "2023/03/11 21:26" and
        # "2023/03/11 (Sat) 21:26" all parse, and anything unreadable falls
        # back to now with a warning rather than failing the read.
        query_date: Optional[str] = None,
        # How many items each search query may contribute when `search_query`
        # holds more than one, so a query with many strong matches cannot take
        # every place. `max_results` stays the ceiling on the whole response.
        # Left out, or with one query, the response is the best `max_results`
        # overall, which is what every existing caller gets, byte-identical.
        max_results_per_query: Optional[int] = None,
        customer_id: Optional[str] = None,
        context_mode: str = "in-conversation",
        include_profile: bool = True,
        last_n_conversations: int = 1,
        scope_path: Optional[Dict[str, str]] = None,
        # "by_type" (default): the five typed lists, as every earlier SDK
        # version got them. "ranked": also `response.items`, every item once in
        # the order the server ranked them across types, with chunks typed as
        # excerpts; the typed lists are then views of those items. Sent only
        # when "ranked", so a default fetch sends the body it always did.
        response_shape: str = "by_type",
        # Document filters (D123). Each is sent only when set, so a fetch
        # without them sends the body it always did; set, they are part of the
        # cache key and need a search_query (D185). See document_filters.
        kinds: Optional[List[str]] = None,
        document_types: Optional[List[str]] = None,
        document_ids: Optional[List[str]] = None,
        as_of: Optional[Union[str, datetime]] = None,
        # T54: tilts the source-kind weight (D122); one of the kinds values.
        source_kind_hint: Optional[str] = None,
    ) -> ContextResponse:
        """Fetch context for a user.

        Args:
            user_id: The user to fetch context for
            conversation_id: Optional conversation for relevance
            search_query: Optional search queries. Without one (and outside
                summary mode), the response is the user's profile in
                ``.profile`` when one exists, with empty memory lists. With no
                profile, the fetch runs as it always did.
            max_results: Maximum results to return
            types: Context types to include
            mode: Retrieval mode - "fast" (default) or "accurate"
            precision_level: "high" (default) keeps the server-side relevance-refinement
                pass; "medium" skips it for faster, less precisely filtered results.
            customer_id: Optional customer ID. Required for B2B instances.
                For B2C instances, this is auto-resolved from user_id.
            context_mode: ``"in-conversation"`` (default) returns the usual
                item lists (facts/preferences/…). ``"conversation-summary"``
                instead returns a caller ``profile`` and summaries of the last
                ``last_n_conversations`` calls — the call-start read for async
                integrations. In summary mode ``search_query``, ``mode`` and
                ``precision_level`` are ignored (it is an assembly, not a
                retrieval), and ``customer_id`` is required on B2B instances.
            include_profile: Summary mode only — include the caller profile.
            last_n_conversations: Summary mode only — how many previous
                conversations to summarize (0–20).

        Returns:
            ContextResponse. In summary mode the item lists are empty and
            ``.profile`` / ``.conversations`` are populated.
        """
        self._sdk._check_customer_id(customer_id, where="UserContextInterface.fetch")
        self._sdk._ensure_initialized()
        # Refused here, as the JS SDK refuses it. Sent as-is, an empty id
        # reached the server, which answers it with an empty result: a misuse
        # that looked like a user with no memories.
        if not user_id:
            raise InvalidInputError("user_id is required")

        # Validate mode
        valid_modes = ("fast", "accurate")
        if mode not in valid_modes:
            raise InvalidInputError(f"Invalid mode '{mode}'. Must be one of: {valid_modes}")
        valid_precision = ("high", "medium")
        if precision_level not in valid_precision:
            raise InvalidInputError(
                f"Invalid precision_level '{precision_level}'. Must be one of: {valid_precision}"
            )
        if response_shape not in RESPONSE_SHAPES:
            raise InvalidInputError(
                f"Invalid response_shape '{response_shape}'. Must be one of: {RESPONSE_SHAPES}"
            )
        _validate_search_query_input(search_query)
        doc_filters = document_filters(
            search_query, kinds=kinds, document_types=document_types,
            document_ids=document_ids, as_of=as_of,
            source_kind_hint=source_kind_hint,
        )
        valid_context_modes = ("in-conversation", "conversation-summary")
        if context_mode not in valid_context_modes:
            raise InvalidInputError(
                f"Invalid context_mode '{context_mode}'. "
                f"Must be one of: {valid_context_modes}"
            )
        if not isinstance(last_n_conversations, int) or isinstance(last_n_conversations, bool):
            raise InvalidInputError("last_n_conversations must be an integer")
        if last_n_conversations < 0 or last_n_conversations > 20:
            raise InvalidInputError("last_n_conversations must be between 0 and 20")

        summary_mode = context_mode == "conversation-summary"

        # No query: the user's profile, when there is one. Otherwise the fetch
        # this always made. Summary mode is its own assembly and is unchanged.
        if not summary_mode and not has_query(search_query):
            answer = await self._profile_answer(user_id, customer_id, response_shape)
            if answer is not None:
                return answer

        correlation_id = generate_correlation_id(self._sdk.instance_id)
        start_time = datetime.now(timezone.utc)
        cache_hit = False

        cache_params = {
            "conversation_id": conversation_id,
            "search_query": search_query,
            "max_results": max_results,
            "types": types,
            "mode": mode,
            "precision_level": precision_level,
            # PART OF THE KEY when "ranked": a by-type entry has no `items` and
            # must not answer a ranked fetch. Absent at the default, so every
            # existing key is the key it was.
            **({"response_shape": response_shape} if response_shape != "by_type" else {}),
            # ⚠ PART OF THE KEY, for the same reason scope_path is below: it
            # changes which items the server keeps, so two fetches differing
            # only in the date they name must not share one cached answer.
            "query_date": query_date,
            # ⚠ PART OF THE KEY when set: it decides which items fill the
            # response. Absent from the dict when unset, so the key of every
            # fetch that does not use it is the key it had before.
            **({"max_results_per_query": max_results_per_query} if max_results_per_query else {}),
            # Summary mode is a distinct cache key so it can never be served a
            # cached in-conversation items bundle (and vice-versa).
            "context_mode": context_mode,
            "include_profile": include_profile if summary_mode else None,
            "last_n_conversations": last_n_conversations if summary_mode else None,
            # ⚠ The rung this read is addressed to is PART OF THE KEY.
            #
            # `scope_path` reached the request body and nothing else, so two
            # fetches differing only in the rung they named hashed to one key
            # and whichever ran first served the other for the whole TTL —
            # without a request leaving the process, so no server log shows it.
            # Measured on production 2026-08-27: a customer-scope read for
            # practice "riverside" returned practice "high-street"'s equipment
            # facts, and clearing the cache between the two calls made both
            # correct. Same shape as the 0.4.3 defect where the key omitted
            # instance_id and two instances shared one database.
            "scope_path": scope_path,
            # ⚠ PART OF THE KEY when set (D120): they decide which items
            # answer. Absent when unset, so every existing key is unchanged.
            **doc_filters,
        }

        # Check anticipation cache first (bundles pre-fetched via gRPC stream).
        # Funnel scope: widen to customer-shared + client-shared bundles when
        # the request has those IDs available.
        # The rung this read is addressed to, in the same words the server
        # stamped on the bundles it pushed. A prefetched bundle is servable
        # only at the rung it was prefetched for; without this the cache
        # matched on entity and conversation alone and a bundle fetched for
        # one rung answered a caller standing at another, entirely inside this
        # process, so no server log shows it. `None` when no path was named,
        # which is every caller who has not turned nested scoping on, and that
        # case behaves exactly as it did.
        _rung = _rung_key(scope_path)

        # A prefetched bundle was assembled with no period restriction, so it
        # cannot answer a request that names one. Same class as the scope_path
        # defect described above: a bundle built for one question served to a
        # different one, entirely inside this process and invisible to every
        # server log. Skipping the cache costs one round trip; serving a bundle
        # that ignores the date costs the answer.
        #
        # Summary mode skips it too. It is a different read (a caller profile
        # and past-conversation summaries, assembled by the server), and a
        # prefetched bundle holds neither. With no search query the cache
        # answered it with the freshest user_summary bundle, so the call-start
        # read came back with profile=None and no request was sent.
        anticipated = None if (query_date or summary_mode) else None if _SKIP_ANTICIPATION.get() else self._sdk._anticipation_cache.lookup(
            search_query=search_query,
            entity_id=user_id,
            customer_id=customer_id,
            client_id=self._sdk._client_id,
            scope_rung=_rung,
            # The caller's own limits: a hit serves what a miss would.
            max_items=max_results,
            max_results_per_query=max_results_per_query,
            # Kind, type and id filters run in the cache, before the
            # per-query share (D120). as_of is never answered from it.
            filters=doc_filters or None,
        )
        # A borderline match races the server (semantic_match.race_deadline_ms):
        # its answer if it is in time, the cached one if not.
        raced = await _race_borderline(anticipated, lambda: self.fetch(user_id=user_id, conversation_id=conversation_id, search_query=search_query, max_results=max_results, max_results_per_query=max_results_per_query, types=types, mode=mode, precision_level=precision_level, customer_id=customer_id, context_mode=context_mode, include_profile=include_profile, last_n_conversations=last_n_conversations, scope_path=scope_path, response_shape=response_shape, **doc_filters))
        if raced is not None:
            return raced
        if anticipated:
            response = _build_anticipation_response(
                anticipated, correlation_id, start_time,
                scope="user", mode=mode,
                telemetry_collector=self._sdk._telemetry_collector,
                response_shape=response_shape,
            )
            asyncio.ensure_future(_emit_context_used_event(
                self._sdk,
                bundle_id=anticipated.get("bundle_id", ""),
                served_item_ids=_extract_served_item_ids(anticipated),
                scope="user",
                user_id=user_id,
                customer_id=customer_id or "",
                conversation_id=conversation_id or "",
                source_bundle_ids=anticipated.get("source_bundle_ids", []),
                search_query=search_query,
            ))
        else:
            # Check local cache
            cached = self._sdk._cache_manager.get(
                scope=CacheScope.USER,
                entity_id=user_id,
                context_type="context",
                query=cache_params,
            )

            if cached:
                cache_hit = True
                data = json.loads(cached)
                metadata = ResponseMetadata(
                    correlation_id=correlation_id,
                    ttl_seconds=0,
                    source="cache",
                    retrieved_at=datetime.now(timezone.utc),
                )
                response = ContextResponse.from_cloud_response(
                    data, metadata, response_shape=response_shape)
            else:
                auth_context = await self._sdk._get_auth_context(correlation_id)

                skip_server_st = _should_skip_server_st(self._sdk, conversation_id)
                body = {
                    "user_id": user_id,
                    "customer_id": customer_id,
                    "conversation_id": conversation_id,
                    "search_query": search_query,
                    "max_results": max_results,
                    "types": types or ["all"],
                    "mode": mode,
                }
                if precision_level != "high":
                    body["precision_level"] = precision_level
                if response_shape != "by_type":
                    body["response_shape"] = response_shape
                # Omitted at its default, like precision_level above. The golden
                # payloads in CONTRACT/conformance/request_payloads.json are
                # byte-for-byte, so an always-present key would break every
                # existing case and every caller who never sets it.
                if query_date:
                    body["query_date"] = query_date
                # Omitted when unset, like query_date above. A prefetched
                # bundle was not assembled under a share either, which is why
                # the lookup above is skipped when one is named.
                if max_results_per_query:
                    body["max_results_per_query"] = max_results_per_query
                if skip_server_st:
                    body["include_conversation_context"] = False
                # Nested scoping. Names each rung of the client's own ladder
                # down to the one this request is happening at, for example
                # {"customer": "acme", "team": "payments", "user": "d-42"}.
                #
                # Only sent when supplied, so a caller who does not use custom
                # levels sends exactly the body they sent before. The server
                # refuses a path that skips a rung and names the rung it wanted,
                # rather than guessing, because a wrong guess at or above the
                # tenant would cross a customer boundary.
                if scope_path:
                    body["scope"] = scope_path
                # Conditional body keys — only send the summary-mode params in
                # summary mode, so an in-conversation fetch is byte-identical to
                # today (zero regression).
                if summary_mode:
                    body["context_mode"] = context_mode
                    body["include_profile"] = include_profile
                    body["last_n_conversations"] = last_n_conversations
                # Document filters (D123): only when set, last.
                body.update(doc_filters)
                result = await self._sdk._http_transport.post(
                    "/v1/context/user/fetch",
                    auth_context=auth_context,
                    json=body,
                    correlation_id=correlation_id,
                )

                metadata = ResponseMetadata(
                    correlation_id=correlation_id,
                    ttl_seconds=result.get("ttl_seconds", 300),
                    source="cloud",
                    retrieved_at=datetime.now(timezone.utc),
                )
                context_data = result.get("context", {})
                if "conversation_context" in result:
                    context_data["conversation_context"] = result["conversation_context"]
                # Carried across for the same reason: `retrieval` is a SIBLING
                # of `context` in the body, so the factory never saw it and the
                # server's own failure signal was dropped by this SDK.
                if "retrieval" in result:
                    context_data["retrieval"] = result["retrieval"]
                # Splice the C4 summary siblings (profile / conversations) into
                # context_data so ContextResponse.from_cloud_response types them.
                for _summary_key in ("profile", "conversations"):
                    if _summary_key in result:
                        context_data[_summary_key] = result[_summary_key]
                response = ContextResponse.from_cloud_response(
                    context_data, metadata, response_shape=response_shape)
                # skip_server_st → server omits conversation_context; the local
                # ST block is spliced back on by _overlay_local_recent_turns in
                # the common tail below.

                # Cache (skip empty responses to avoid caching transient failures)
                if any(context_data.get(k) for k in ("facts", "preferences", "episodes", "emotions", "temporal_events", "items", "conversation_context")):
                    self._sdk._cache_manager.set(
                        scope=CacheScope.USER,
                        entity_id=user_id,
                        context_type="context",
                        value=json.dumps(context_data).encode(),
                        ttl_seconds=metadata.ttl_seconds,
                        query=cache_params,
                    )

            latency_ms = int((datetime.now(timezone.utc) - start_time).total_seconds() * 1000)
            cache_origin = "local_http_cache" if cache_hit else "cloud_fetch"
            emit_fetch_event(
                self._sdk._telemetry_collector,
                scope="user",
                correlation_id=correlation_id,
                latency_ms=latency_ms,
                cache_hit=cache_hit,
                mode=mode,
                cache_origin=cache_origin,
            )

        # Read-your-writes: overlay the SDK's local verbatim short-term tail
        # (see ConversationContextInterface.fetch). No-op when the local store
        # is cold; refreshes recent_turns when warm.
        _overlay_local_recent_turns(self._sdk, response, conversation_id)

        # Auto-emit context_fetch for server-side retrieval history
        items_count = len(response.facts) + len(response.preferences) + len(response.episodes) + len(response.emotions)
        asyncio.ensure_future(_emit_context_fetch_event(
            sdk=self._sdk,
            scope="user",
            search_query=search_query,
            types=types,
            mode=mode,
            source=response.metadata.source,
            items_count=items_count,
            conversation_id=conversation_id or "",
            user_id=user_id,
        ))

        asyncio.ensure_future(_emit_context_assembled_event(
            sdk=self._sdk,
            correlation_id=correlation_id,
            response=response,
            scope="user",
            start_time=start_time,
            conversation_id=conversation_id or "",
            user_id=user_id,
            customer_id=customer_id or "",
        ))

        # Periodic user summary injection
        turn = self._sdk._increment_turn(conversation_id)
        if self._sdk._should_inject_user_summary(conversation_id):
            summary = self._sdk._anticipation_cache.lookup_user_summary(
                entity_id=user_id, scope_rung=_rung,
            )
            if summary:
                response = _merge_user_summary_into_response(response, summary)
                logger.debug("Injected user summary at turn %d for user %s", turn, user_id)

        return response


class CustomerInterface:
    """Interface for customer-scoped operations."""

    def __init__(self, sdk: MaximemSynapSDK):
        self._sdk = sdk
        self.context = CustomerContextInterface(sdk)


class CustomerContextInterface:
    """Customer context operations."""

    def __init__(self, sdk: MaximemSynapSDK):
        self._sdk = sdk

    async def fetch(
        self,
        customer_id: str,
        conversation_id: Optional[str] = None,
        search_query: Optional[List[str]] = None,
        max_results: int = 10,
        types: Optional[List[str]] = None,
        mode: str = "fast",
        precision_level: str = "high",
        # The moment the question is being asked, so the server can resolve a
        # period the question names ("in March", "two months ago") instead of
        # counting back from now. Absent means now, which is what every
        # existing caller gets, byte-identical.
        #
        # Lenient on the server: "2023-03-11", "2023/03/11 21:26" and
        # "2023/03/11 (Sat) 21:26" all parse, and anything unreadable falls
        # back to now with a warning rather than failing the read.
        query_date: Optional[str] = None,
        # How many items each search query may contribute when `search_query`
        # holds more than one, so a query with many strong matches cannot take
        # every place. `max_results` stays the ceiling on the whole response.
        # Left out, or with one query, the response is the best `max_results`
        # overall, which is what every existing caller gets, byte-identical.
        max_results_per_query: Optional[int] = None,
        scope_path: Optional[Dict[str, str]] = None,
        # "by_type" (default): the five typed lists, as every earlier SDK
        # version got them. "ranked": also `response.items`, every item once in
        # the order the server ranked them across types, with chunks typed as
        # excerpts; the typed lists are then views of those items. Sent only
        # when "ranked", so a default fetch sends the body it always did.
        response_shape: str = "by_type",
        # Document filters (D123). Each is sent only when set, so a fetch
        # without them sends the body it always did; set, they are part of the
        # cache key and need a search_query (D185). See document_filters.
        kinds: Optional[List[str]] = None,
        document_types: Optional[List[str]] = None,
        document_ids: Optional[List[str]] = None,
        as_of: Optional[Union[str, datetime]] = None,
        # T54: tilts the source-kind weight (D122); one of the kinds values.
        source_kind_hint: Optional[str] = None,
    ) -> ContextResponse:
        """Fetch context for a customer (B2B)."""
        self._sdk._check_customer_id(customer_id, where="CustomerContextInterface.fetch")
        self._sdk._ensure_initialized()
        # See UserContextInterface.fetch: an empty id is refused, not sent.
        if not customer_id:
            raise InvalidInputError("customer_id is required")

        # Validate mode
        valid_modes = ("fast", "accurate")
        if mode not in valid_modes:
            raise InvalidInputError(f"Invalid mode '{mode}'. Must be one of: {valid_modes}")
        valid_precision = ("high", "medium")
        if precision_level not in valid_precision:
            raise InvalidInputError(
                f"Invalid precision_level '{precision_level}'. Must be one of: {valid_precision}"
            )
        if response_shape not in RESPONSE_SHAPES:
            raise InvalidInputError(
                f"Invalid response_shape '{response_shape}'. Must be one of: {RESPONSE_SHAPES}"
            )

        doc_filters = document_filters(
            search_query, kinds=kinds, document_types=document_types,
            document_ids=document_ids, as_of=as_of,
            source_kind_hint=source_kind_hint,
        )
        correlation_id = generate_correlation_id(self._sdk.instance_id)
        start_time = datetime.now(timezone.utc)
        cache_hit = False

        cache_params = {
            "conversation_id": conversation_id,
            "search_query": search_query,
            "max_results": max_results,
            "types": types,
            "mode": mode,
            "precision_level": precision_level,
            # PART OF THE KEY when "ranked": a by-type entry has no `items` and
            # must not answer a ranked fetch. Absent at the default, so every
            # existing key is the key it was.
            **({"response_shape": response_shape} if response_shape != "by_type" else {}),
            # ⚠ PART OF THE KEY, for the same reason scope_path is below: it
            # changes which items the server keeps, so two fetches differing
            # only in the date they name must not share one cached answer.
            "query_date": query_date,
            # ⚠ PART OF THE KEY when set: it decides which items fill the
            # response. Absent from the dict when unset, so the key of every
            # fetch that does not use it is the key it had before.
            **({"max_results_per_query": max_results_per_query} if max_results_per_query else {}),
            # ⚠ The rung this read is addressed to is PART OF THE KEY.
            #
            # `scope_path` reached the request body and nothing else, so two
            # fetches differing only in the rung they named hashed to one key
            # and whichever ran first served the other for the whole TTL —
            # without a request leaving the process, so no server log shows it.
            # Measured on production 2026-08-27: a customer-scope read for
            # practice "riverside" returned practice "high-street"'s equipment
            # facts, and clearing the cache between the two calls made both
            # correct. Same shape as the 0.4.3 defect where the key omitted
            # instance_id and two instances shared one database.
            "scope_path": scope_path,
            # ⚠ PART OF THE KEY when set (D120): they decide which items
            # answer. Absent when unset, so every existing key is unchanged.
            **doc_filters,
        }

        # Check anticipation cache first (bundles pre-fetched via gRPC stream).
        # Funnel scope: customer-scope requests widen to client-shared bundles
        # but explicitly DO NOT widen to user-scoped bundles (those would
        # leak one visitor's data into another visitor's customer fetch).
        # The rung this read is addressed to, in the same words the server
        # stamped on the bundles it pushed. A prefetched bundle is servable
        # only at the rung it was prefetched for; without this the cache
        # matched on entity and conversation alone and a bundle fetched for
        # one rung answered a caller standing at another, entirely inside this
        # process, so no server log shows it. `None` when no path was named,
        # which is every caller who has not turned nested scoping on, and that
        # case behaves exactly as it did.
        _rung = _rung_key(scope_path)

        # A prefetched bundle was assembled with no period restriction, so it
        # cannot answer a request that names one. Same class as the scope_path
        # defect described above: a bundle built for one question served to a
        # different one, entirely inside this process and invisible to every
        # server log. Skipping the cache costs one round trip; serving a bundle
        # that ignores the date costs the answer. Deliberately kept: only
        # benchmarks and evaluation tools send a date. A per-query share
        # (max_results_per_query) no longer skips: the hit applies it, by the
        # server's rule (anticipation_cache.reserve_per_query).
        anticipated = None if query_date else None if _SKIP_ANTICIPATION.get() else self._sdk._anticipation_cache.lookup(
            search_query=search_query,
            entity_id=customer_id,
            client_id=self._sdk._client_id,
            scope_rung=_rung,
            # The caller's own limits: a hit serves what a miss would.
            max_items=max_results,
            max_results_per_query=max_results_per_query,
            # Kind, type and id filters run in the cache, before the
            # per-query share (D120). as_of is never answered from it.
            filters=doc_filters or None,
        )
        # A borderline match races the server (semantic_match.race_deadline_ms):
        # its answer if it is in time, the cached one if not.
        raced = await _race_borderline(anticipated, lambda: self.fetch(customer_id=customer_id, conversation_id=conversation_id, search_query=search_query, max_results=max_results, max_results_per_query=max_results_per_query, types=types, mode=mode, precision_level=precision_level, scope_path=scope_path, response_shape=response_shape, **doc_filters))
        if raced is not None:
            return raced
        if anticipated:
            response = _build_anticipation_response(
                anticipated, correlation_id, start_time,
                scope="customer", mode=mode,
                telemetry_collector=self._sdk._telemetry_collector,
                response_shape=response_shape,
            )
            asyncio.ensure_future(_emit_context_used_event(
                self._sdk,
                bundle_id=anticipated.get("bundle_id", ""),
                served_item_ids=_extract_served_item_ids(anticipated),
                scope="customer",
                customer_id=customer_id,
                conversation_id=conversation_id or "",
                source_bundle_ids=anticipated.get("source_bundle_ids", []),
                search_query=search_query,
            ))
        else:
            cached = self._sdk._cache_manager.get(
                scope=CacheScope.CUSTOMER,
                entity_id=customer_id,
                context_type="context",
                query=cache_params,
            )

            if cached:
                cache_hit = True
                data = json.loads(cached)
                metadata = ResponseMetadata(
                    correlation_id=correlation_id,
                    ttl_seconds=0,
                    source="cache",
                    retrieved_at=datetime.now(timezone.utc),
                )
                response = ContextResponse.from_cloud_response(
                    data, metadata, response_shape=response_shape)
            else:
                auth_context = await self._sdk._get_auth_context(correlation_id)

                skip_server_st = _should_skip_server_st(self._sdk, conversation_id)
                body = {
                    "customer_id": customer_id,
                    "conversation_id": conversation_id,
                    "search_query": search_query,
                    "max_results": max_results,
                    "types": types or ["all"],
                    "mode": mode,
                }
                if precision_level != "high":
                    body["precision_level"] = precision_level
                if response_shape != "by_type":
                    body["response_shape"] = response_shape
                # Omitted at its default, like precision_level above. The golden
                # payloads in CONTRACT/conformance/request_payloads.json are
                # byte-for-byte, so an always-present key would break every
                # existing case and every caller who never sets it.
                if query_date:
                    body["query_date"] = query_date
                # Omitted when unset, like query_date above. A prefetched
                # bundle was not assembled under a share either, which is why
                # the lookup above is skipped when one is named.
                if max_results_per_query:
                    body["max_results_per_query"] = max_results_per_query
                if skip_server_st:
                    body["include_conversation_context"] = False
                # Nested scoping. Names each rung of the client's own ladder
                # down to the one this request is happening at, for example
                # {"customer": "acme", "team": "payments", "user": "d-42"}.
                #
                # Only sent when supplied, so a caller who does not use custom
                # levels sends exactly the body they sent before. The server
                # refuses a path that skips a rung and names the rung it wanted,
                # rather than guessing, because a wrong guess at or above the
                # tenant would cross a customer boundary.
                if scope_path:
                    body["scope"] = scope_path
                # Document filters (D123): only when set, last.
                body.update(doc_filters)
                result = await self._sdk._http_transport.post(
                    "/v1/context/customer/fetch",
                    auth_context=auth_context,
                    json=body,
                    correlation_id=correlation_id,
                )

                metadata = ResponseMetadata(
                    correlation_id=correlation_id,
                    ttl_seconds=result.get("ttl_seconds", 300),
                    source="cloud",
                    retrieved_at=datetime.now(timezone.utc),
                )
                context_data = result.get("context", {})
                if "conversation_context" in result:
                    context_data["conversation_context"] = result["conversation_context"]
                # Carried across for the same reason: `retrieval` is a SIBLING
                # of `context` in the body, so the factory never saw it and the
                # server's own failure signal was dropped by this SDK.
                if "retrieval" in result:
                    context_data["retrieval"] = result["retrieval"]
                response = ContextResponse.from_cloud_response(
                    context_data, metadata, response_shape=response_shape)

                # skip_server_st → server omits conversation_context; the local
                # ST block is spliced back on by _overlay_local_recent_turns in
                # the common tail below.

                # Skip caching empty responses to avoid caching transient failures
                if any(context_data.get(k) for k in ("facts", "preferences", "episodes", "emotions", "temporal_events", "items", "conversation_context")):
                    self._sdk._cache_manager.set(
                        scope=CacheScope.CUSTOMER,
                        entity_id=customer_id,
                        context_type="context",
                        value=json.dumps(context_data).encode(),
                        ttl_seconds=metadata.ttl_seconds,
                        query=cache_params,
                    )

            latency_ms = int((datetime.now(timezone.utc) - start_time).total_seconds() * 1000)
            cache_origin = "local_http_cache" if cache_hit else "cloud_fetch"
            emit_fetch_event(
                self._sdk._telemetry_collector,
                scope="customer",
                correlation_id=correlation_id,
                latency_ms=latency_ms,
                cache_hit=cache_hit,
                mode=mode,
                cache_origin=cache_origin,
            )

        # Read-your-writes: overlay the SDK's local verbatim short-term tail
        # (see ConversationContextInterface.fetch). No-op when the local store
        # is cold; refreshes recent_turns when warm.
        _overlay_local_recent_turns(self._sdk, response, conversation_id)

        # Auto-emit context_fetch for server-side retrieval history
        items_count = len(response.facts) + len(response.preferences) + len(response.episodes) + len(response.emotions)
        asyncio.ensure_future(_emit_context_fetch_event(
            sdk=self._sdk,
            scope="customer",
            search_query=search_query,
            types=types,
            mode=mode,
            source=response.metadata.source,
            items_count=items_count,
            conversation_id=conversation_id or "",
            customer_id=customer_id,
        ))

        asyncio.ensure_future(_emit_context_assembled_event(
            sdk=self._sdk,
            correlation_id=correlation_id,
            response=response,
            scope="customer",
            start_time=start_time,
            conversation_id=conversation_id or "",
            customer_id=customer_id,
        ))

        # Periodic user summary injection
        turn = self._sdk._increment_turn(conversation_id)
        if self._sdk._should_inject_user_summary(conversation_id):
            summary = self._sdk._anticipation_cache.lookup_user_summary(
                entity_id=customer_id, scope_rung=_rung,
            )
            if summary:
                response = _merge_user_summary_into_response(response, summary)
                logger.debug("Injected user summary at turn %d for customer %s", turn, customer_id)

        return response


class ClientInterface:
    """Interface for client (org) scoped operations."""

    def __init__(self, sdk: MaximemSynapSDK):
        self._sdk = sdk
        self.context = ClientContextInterface(sdk)


class ClientContextInterface:
    """Client/org context operations."""

    def __init__(self, sdk: MaximemSynapSDK):
        self._sdk = sdk

    async def fetch(
        self,
        conversation_id: Optional[str] = None,
        search_query: Optional[List[str]] = None,
        max_results: int = 10,
        types: Optional[List[str]] = None,
        mode: str = "fast",
        precision_level: str = "high",
        # The moment the question is being asked, so the server can resolve a
        # period the question names ("in March", "two months ago") instead of
        # counting back from now. Absent means now, which is what every
        # existing caller gets, byte-identical.
        #
        # Lenient on the server: "2023-03-11", "2023/03/11 21:26" and
        # "2023/03/11 (Sat) 21:26" all parse, and anything unreadable falls
        # back to now with a warning rather than failing the read.
        query_date: Optional[str] = None,
        # How many items each search query may contribute when `search_query`
        # holds more than one, so a query with many strong matches cannot take
        # every place. `max_results` stays the ceiling on the whole response.
        # Left out, or with one query, the response is the best `max_results`
        # overall, which is what every existing caller gets, byte-identical.
        max_results_per_query: Optional[int] = None,
        scope_path: Optional[Dict[str, str]] = None,
        # "by_type" (default): the five typed lists, as every earlier SDK
        # version got them. "ranked": also `response.items`, every item once in
        # the order the server ranked them across types, with chunks typed as
        # excerpts; the typed lists are then views of those items. Sent only
        # when "ranked", so a default fetch sends the body it always did.
        response_shape: str = "by_type",
        # Document filters (D123). Each is sent only when set, so a fetch
        # without them sends the body it always did; set, they are part of the
        # cache key and need a search_query (D185). See document_filters.
        kinds: Optional[List[str]] = None,
        document_types: Optional[List[str]] = None,
        document_ids: Optional[List[str]] = None,
        as_of: Optional[Union[str, datetime]] = None,
        # T54: tilts the source-kind weight (D122); one of the kinds values.
        source_kind_hint: Optional[str] = None,
    ) -> ContextResponse:
        """Fetch organizational context."""
        self._sdk._ensure_initialized()

        # Validate mode
        valid_modes = ("fast", "accurate")
        if mode not in valid_modes:
            raise InvalidInputError(f"Invalid mode '{mode}'. Must be one of: {valid_modes}")
        valid_precision = ("high", "medium")
        if precision_level not in valid_precision:
            raise InvalidInputError(
                f"Invalid precision_level '{precision_level}'. Must be one of: {valid_precision}"
            )
        if response_shape not in RESPONSE_SHAPES:
            raise InvalidInputError(
                f"Invalid response_shape '{response_shape}'. Must be one of: {RESPONSE_SHAPES}"
            )

        doc_filters = document_filters(
            search_query, kinds=kinds, document_types=document_types,
            document_ids=document_ids, as_of=as_of,
            source_kind_hint=source_kind_hint,
        )
        correlation_id = generate_correlation_id(self._sdk.instance_id)
        start_time = datetime.now(timezone.utc)
        cache_hit = False

        cache_params = {
            "conversation_id": conversation_id,
            "search_query": search_query,
            "max_results": max_results,
            "types": types,
            "mode": mode,
            "precision_level": precision_level,
            # PART OF THE KEY when "ranked": a by-type entry has no `items` and
            # must not answer a ranked fetch. Absent at the default, so every
            # existing key is the key it was.
            **({"response_shape": response_shape} if response_shape != "by_type" else {}),
            # ⚠ PART OF THE KEY, for the same reason scope_path is below: it
            # changes which items the server keeps, so two fetches differing
            # only in the date they name must not share one cached answer.
            "query_date": query_date,
            # ⚠ PART OF THE KEY when set: it decides which items fill the
            # response. Absent from the dict when unset, so the key of every
            # fetch that does not use it is the key it had before.
            **({"max_results_per_query": max_results_per_query} if max_results_per_query else {}),
            # ⚠ The rung this read is addressed to is PART OF THE KEY.
            #
            # `scope_path` reached the request body and nothing else, so two
            # fetches differing only in the rung they named hashed to one key
            # and whichever ran first served the other for the whole TTL —
            # without a request leaving the process, so no server log shows it.
            # Measured on production 2026-08-27: a customer-scope read for
            # practice "riverside" returned practice "high-street"'s equipment
            # facts, and clearing the cache between the two calls made both
            # correct. Same shape as the 0.4.3 defect where the key omitted
            # instance_id and two instances shared one database.
            "scope_path": scope_path,
            # ⚠ PART OF THE KEY when set (D120): they decide which items
            # answer. Absent when unset, so every existing key is unchanged.
            **doc_filters,
        }

        # Check anticipation cache first (bundles pre-fetched via gRPC stream).
        # Funnel scope: client-scope requests accept only client-keyed
        # bundles or the "_any" sentinel. The "_client" entity_id remains
        # to keep matching legacy bundles that were stored under that
        # sentinel before the client_id marker existed.
        # The rung this read is addressed to, in the same words the server
        # stamped on the bundles it pushed. A prefetched bundle is servable
        # only at the rung it was prefetched for; without this the cache
        # matched on entity and conversation alone and a bundle fetched for
        # one rung answered a caller standing at another, entirely inside this
        # process, so no server log shows it. `None` when no path was named,
        # which is every caller who has not turned nested scoping on, and that
        # case behaves exactly as it did.
        _rung = _rung_key(scope_path)

        # A prefetched bundle was assembled with no period restriction, so it
        # cannot answer a request that names one. Same class as the scope_path
        # defect described above: a bundle built for one question served to a
        # different one, entirely inside this process and invisible to every
        # server log. Skipping the cache costs one round trip; serving a bundle
        # that ignores the date costs the answer. Deliberately kept: only
        # benchmarks and evaluation tools send a date. A per-query share
        # (max_results_per_query) no longer skips: the hit applies it, by the
        # server's rule (anticipation_cache.reserve_per_query).
        anticipated = None if query_date else None if _SKIP_ANTICIPATION.get() else self._sdk._anticipation_cache.lookup(
            search_query=search_query,
            entity_id="_client",
            client_id=self._sdk._client_id,
            scope_rung=_rung,
            # The caller's own limits: a hit serves what a miss would.
            max_items=max_results,
            max_results_per_query=max_results_per_query,
            # Kind, type and id filters run in the cache, before the
            # per-query share (D120). as_of is never answered from it.
            filters=doc_filters or None,
        )
        # A borderline match races the server (semantic_match.race_deadline_ms):
        # its answer if it is in time, the cached one if not.
        raced = await _race_borderline(anticipated, lambda: self.fetch(conversation_id=conversation_id, search_query=search_query, max_results=max_results, max_results_per_query=max_results_per_query, types=types, mode=mode, precision_level=precision_level, scope_path=scope_path, response_shape=response_shape, **doc_filters))
        if raced is not None:
            return raced
        if anticipated:
            response = _build_anticipation_response(
                anticipated, correlation_id, start_time,
                scope="client", mode=mode,
                telemetry_collector=self._sdk._telemetry_collector,
                response_shape=response_shape,
            )
            asyncio.ensure_future(_emit_context_used_event(
                self._sdk,
                bundle_id=anticipated.get("bundle_id", ""),
                served_item_ids=_extract_served_item_ids(anticipated),
                scope="client",
                conversation_id=conversation_id or "",
                source_bundle_ids=anticipated.get("source_bundle_ids", []),
                search_query=search_query,
            ))
        else:
            cached = self._sdk._cache_manager.get(
                scope=CacheScope.CLIENT,
                entity_id=self._sdk._client_id,
                context_type="context",
                query=cache_params,
            )

            if cached:
                cache_hit = True
                data = json.loads(cached)
                metadata = ResponseMetadata(
                    correlation_id=correlation_id,
                    ttl_seconds=0,
                    source="cache",
                    retrieved_at=datetime.now(timezone.utc),
                )
                response = ContextResponse.from_cloud_response(
                    data, metadata, response_shape=response_shape)
            else:
                auth_context = await self._sdk._get_auth_context(correlation_id)

                skip_server_st = _should_skip_server_st(self._sdk, conversation_id)
                body = {
                    "conversation_id": conversation_id,
                    "search_query": search_query,
                    "max_results": max_results,
                    "types": types or ["all"],
                    "mode": mode,
                }
                if precision_level != "high":
                    body["precision_level"] = precision_level
                if response_shape != "by_type":
                    body["response_shape"] = response_shape
                # Omitted at its default, like precision_level above. The golden
                # payloads in CONTRACT/conformance/request_payloads.json are
                # byte-for-byte, so an always-present key would break every
                # existing case and every caller who never sets it.
                if query_date:
                    body["query_date"] = query_date
                # Omitted when unset, like query_date above. A prefetched
                # bundle was not assembled under a share either, which is why
                # the lookup above is skipped when one is named.
                if max_results_per_query:
                    body["max_results_per_query"] = max_results_per_query
                if skip_server_st:
                    body["include_conversation_context"] = False
                # Nested scoping. Names each rung of the client's own ladder
                # down to the one this request is happening at, for example
                # {"customer": "acme", "team": "payments", "user": "d-42"}.
                #
                # Only sent when supplied, so a caller who does not use custom
                # levels sends exactly the body they sent before. The server
                # refuses a path that skips a rung and names the rung it wanted,
                # rather than guessing, because a wrong guess at or above the
                # tenant would cross a customer boundary.
                if scope_path:
                    body["scope"] = scope_path
                # Document filters (D123): only when set, last.
                body.update(doc_filters)
                result = await self._sdk._http_transport.post(
                    "/v1/context/client/fetch",
                    auth_context=auth_context,
                    json=body,
                    correlation_id=correlation_id,
                )

                metadata = ResponseMetadata(
                    correlation_id=correlation_id,
                    ttl_seconds=result.get("ttl_seconds", 1800),  # 30 min for client
                    source="cloud",
                    retrieved_at=datetime.now(timezone.utc),
                )
                context_data = result.get("context", {})
                if "conversation_context" in result:
                    context_data["conversation_context"] = result["conversation_context"]
                # Carried across for the same reason: `retrieval` is a SIBLING
                # of `context` in the body, so the factory never saw it and the
                # server's own failure signal was dropped by this SDK.
                if "retrieval" in result:
                    context_data["retrieval"] = result["retrieval"]
                response = ContextResponse.from_cloud_response(
                    context_data, metadata, response_shape=response_shape)

                # skip_server_st → server omits conversation_context; the local
                # ST block is spliced back on by _overlay_local_recent_turns in
                # the common tail below.

                # Skip caching empty responses to avoid caching transient failures
                if any(context_data.get(k) for k in ("facts", "preferences", "episodes", "emotions", "temporal_events", "items", "conversation_context")):
                    self._sdk._cache_manager.set(
                        scope=CacheScope.CLIENT,
                        entity_id=self._sdk._client_id,
                        context_type="context",
                        value=json.dumps(context_data).encode(),
                        ttl_seconds=metadata.ttl_seconds,
                        query=cache_params,
                    )

            latency_ms = int((datetime.now(timezone.utc) - start_time).total_seconds() * 1000)
            cache_origin = "local_http_cache" if cache_hit else "cloud_fetch"
            emit_fetch_event(
                self._sdk._telemetry_collector,
                scope="client",
                correlation_id=correlation_id,
                latency_ms=latency_ms,
                cache_hit=cache_hit,
                mode=mode,
                cache_origin=cache_origin,
            )

        # Read-your-writes: overlay the SDK's local verbatim short-term tail
        # (see ConversationContextInterface.fetch). No-op when the local store
        # is cold; refreshes recent_turns when warm.
        _overlay_local_recent_turns(self._sdk, response, conversation_id)

        # Auto-emit context_fetch for server-side retrieval history
        items_count = len(response.facts) + len(response.preferences) + len(response.episodes) + len(response.emotions)
        asyncio.ensure_future(_emit_context_fetch_event(
            sdk=self._sdk,
            scope="client",
            search_query=search_query,
            types=types,
            mode=mode,
            source=response.metadata.source,
            items_count=items_count,
            conversation_id=conversation_id or "",
        ))

        asyncio.ensure_future(_emit_context_assembled_event(
            sdk=self._sdk,
            correlation_id=correlation_id,
            response=response,
            scope="client",
            start_time=start_time,
            conversation_id=conversation_id or "",
        ))

        # Periodic user summary injection
        turn = self._sdk._increment_turn(conversation_id)
        if self._sdk._should_inject_user_summary(conversation_id):
            summary = self._sdk._anticipation_cache.lookup_user_summary(
                entity_id="_client", scope_rung=_rung,
            )
            if summary:
                response = _merge_user_summary_into_response(response, summary)
                logger.debug("Injected user summary at turn %d for client scope", turn)

        return response


class InstanceInterface:
    """Interface for instance-level operations (listening).

    Wires SDK components into InstanceController and delegates.
    """

    def __init__(self, sdk: MaximemSynapSDK):
        self._sdk = sdk
        self._controller = InstanceController(
            transport_factory=self._create_transport,
            auth_provider=self._sdk._get_auth_context,
        )
        # conversation_id -> session_id, for conversations this stream has
        # already opened a session for. Cleared on reconnect: the session
        # belonged to the stream that carried it.
        self._open_sessions: Dict[str, str] = {}

    def _create_transport(self, **kwargs) -> GRPCTransport:
        """Factory that creates a GRPCTransport with SDK configuration."""
        # grpc_use_tls is Optional[bool]: None means "use transport default"
        # (TLS on). False means caller explicitly wants plaintext.
        cfg_tls = self._sdk._config.grpc_use_tls
        transport = GRPCTransport(
            instance_id=self._sdk.instance_id,
            host=self._sdk._config.grpc_host,
            port=self._sdk._config.grpc_port,
            use_tls=True if cfg_tls is None else cfg_tls,
            timeouts=self._sdk._config.timeouts,
            telemetry_callback=self._sdk._on_telemetry_event,
            # Where the outbox journal lives, so buffered events survive a
            # restart. Same root the cache uses; None means ~/.synap.
            storage_path=self._sdk._config.storage_path,
            # The server's message count after each streamed write, which is
            # how the ST store learns whether it holds the whole conversation.
            on_conversation_state=self._sdk._on_conversation_state,
            **kwargs,
        )
        self._sdk._grpc_transport = transport
        return transport

    async def listen(
        self,
        on_reconnect: Optional[Callable[[int], None]] = None,
        on_disconnect: Optional[Callable[[str], None]] = None,
        on_context: Optional[Callable[[Dict[str, Any]], None]] = None,
    ) -> None:
        """Start listening to agent activity.

        Establishes a bidirectional gRPC stream for real-time
        context anticipation.

        Args:
            on_reconnect: Callback when stream reconnects (receives attempt count)
            on_disconnect: Callback when stream disconnects (receives reason)
            on_context: Callback when an anticipated context bundle arrives.
                The bundle dict contains items_by_type, retrieval_mode, etc.
                Bundles are also stored in the SDK's anticipation cache
                automatically, so fetch() can find them without a round-trip.
        """
        self._sdk._ensure_initialized()
        if self._sdk._local_mode:
            raise SynapPermanentError(
                "Not available in the open-source server: listen() needs the gRPC "
                "stream and anticipation, which it does not have."
            )
        self._on_context_callback = on_context
        self._open_sessions.clear()

        def _forget_sessions_then(callback, arg):
            # A session belongs to the stream that opened it. After a
            # reconnect the server has a new stream with no memory of it, so
            # the next event on each conversation opens a fresh one. Without
            # this the client believes a session is open on a stream that
            # never saw it, and the warm-up never runs again for the rest of
            # the process.
            self._open_sessions.clear()
            if callback:
                try:
                    callback(arg)
                except Exception as e:  # noqa: BLE001 — caller's callback
                    logger.warning("listen callback error: %s", e)

        await self._controller.listen(
            on_reconnect=lambda attempt: _forget_sessions_then(on_reconnect, attempt),
            on_disconnect=lambda reason: _forget_sessions_then(on_disconnect, reason),
            on_message=self._handle_anticipated_bundle,
        )

    def _handle_anticipated_bundle(self, bundle_dict: Dict[str, Any]) -> None:
        """Handle a context bundle received over the gRPC stream."""
        bundle_type = bundle_dict.get("_bundle_type", "anticipation")

        if bundle_type != "reactive":
            self._sdk._anticipation_cache.store(bundle_dict)
        else:
            logger.debug(
                "Skipping reactive bundle: %s",
                bundle_dict.get("bundle_id"),
            )

        if bundle_type == "compaction_update":
            # Apply to the SDK-authoritative ST store so subsequent
            # get_compacted / get_context_for_prompt calls can serve from
            # cache. Safe to do unconditionally — the store is harmless
            # when the feature is off (just unused).
            try:
                self._sdk._st_store.apply_compaction(bundle_dict)
            except Exception as e:
                logger.warning("Failed to apply compaction to ST store: %s", e)

            conv_id = bundle_dict.get("_anticipation_conversation_id")
            if conv_id:
                self._sdk._invalidate_prompt_cache(conv_id, compaction_changed=True)
                logger.debug(
                    "Invalidated local compaction cache for conversation %s",
                    conv_id,
                )

                # Phase 4: dispatch to typed subscribers for this conversation.
                # Failures in user callbacks are swallowed and logged so a
                # bad listener can't break the stream-reader loop.
                _dispatch_compaction_subscribers(self._sdk, conv_id, bundle_dict)

        # Always invoke user callback regardless of type
        if hasattr(self, "_on_context_callback") and self._on_context_callback:
            try:
                if asyncio.iscoroutinefunction(self._on_context_callback):
                    asyncio.create_task(self._on_context_callback(bundle_dict))
                else:
                    self._on_context_callback(bundle_dict)
            except Exception as e:
                logger.warning(f"on_context callback error: {e}")

    async def stop_listening(self) -> None:
        """Stop listening to agent activity.

        Closes any session this stream opened first. A session that is never
        closed leaves the turn it was in the middle of uncommitted on the
        server: the telemetry row for a turn is written when the NEXT user
        message arrives, and for the last turn of a conversation there is no
        next one. ``session_end`` is what writes it.
        """
        for conversation_id in list(self._open_sessions):
            await self.end_session(conversation_id)
        await self._controller.stop()
        self._sdk._grpc_transport = None

    async def _ensure_session(
        self,
        conversation_id: str,
        user_id: str,
        customer_id: str,
    ) -> None:
        """Open a session for this conversation if the stream has not yet.

        The developer never calls this. ``session_start`` is what makes the
        server run its warm-up prefetch before the first message arrives, and
        asking every caller to remember a lifecycle call is how the first turn
        of every conversation stayed a cold fetch: neither SDK sent one, ever.

        Best effort by design. A session that cannot be opened must not stop
        the event that triggered it from being sent, so a failure here leaves
        the conversation unmarked and the next event tries again.
        """
        # Both ids, or no session. The server refuses a session_start with no
        # user_id, and `send_session_control` reports whether the message was
        # WRITTEN, not whether it was accepted — so opening one on an event
        # that has no user_id marked the conversation as open, never retried,
        # and left `session_end` referring to a session the server never had.
        # An event without the ids simply goes out on its own; the next one
        # that has them opens the session.
        if not conversation_id or not user_id:
            return
        if self._open_session_key(conversation_id) is not None:
            return
        session_id = str(uuid.uuid4())
        transport = getattr(self._controller, "_transport", None)
        if transport is None:
            return
        try:
            sent = await transport.send_session_control(
                action="start",
                session_id=session_id,
                conversation_id=conversation_id,
                user_id=user_id or "",
                customer_id=customer_id or "",
            )
        except Exception as e:  # noqa: BLE001 — never break the caller's turn
            logger.warning("session_start failed (non-fatal): %s", e)
            return
        if sent:
            self._open_sessions[conversation_id] = session_id

    def _open_session_key(self, conversation_id: Optional[str]) -> Optional[str]:
        """The key a session for this conversation was opened under, whichever
        spelling (raw id or the UUID derived from it) names it now. Keys stay
        as they were opened: the wire carries the id the caller used."""
        if not conversation_id:
            return None
        if conversation_id in self._open_sessions:
            return conversation_id
        wanted = normalize_conversation_id(conversation_id)
        for key in self._open_sessions:
            if normalize_conversation_id(key) == wanted:
                return key
        return None

    async def end_session(self, conversation_id: str) -> None:
        """Close the session for one conversation.

        Called for you on ``stop_listening``. Call it yourself when you know a
        conversation has ended and the process keeps running — the end of a
        voice call, a chat window closing — so the server can finalize the
        turn and release the conversation's state rather than waiting for it
        to expire.
        """
        opened_as = self._open_session_key(conversation_id)
        session_id = self._open_sessions.pop(opened_as, None) if opened_as is not None else None
        if session_id is None:
            return
        transport = getattr(self._controller, "_transport", None)
        if transport is None:
            return
        try:
            await transport.send_session_control(
                action="end",
                session_id=session_id,
                conversation_id=conversation_id,
            )
        except Exception as e:  # noqa: BLE001 — never break a teardown path
            logger.warning("session_end failed (non-fatal): %s", e)

    async def send_message(
        self,
        content: Union[str, List[Union[str, TextPart, FilePart]]],
        role: str = "user",
        conversation_id: Optional[str] = None,
        user_id: Optional[str] = None,
        customer_id: Optional[str] = None,
        session_id: Optional[str] = None,
        event_type: str = "user_message",
        metadata: Optional[Dict[str, str]] = None,
        tool_name: Optional[str] = None,
        tool_args: Optional[Dict[str, Any]] = None,
        tool_result: Optional[Any] = None,
        tool_call_id: Optional[str] = None,
        search_queries: Optional[List[str]] = None,
        context_types: Optional[List[str]] = None,
        model: Optional[str] = None,
        context_window: Optional[int] = None,
        scope_path: Optional[Dict[str, str]] = None,
    ) -> None:
        """Send a conversation message over the active gRPC stream.

        Args:
            content: Message content, or a list of strings, `TextPart` and
                `FilePart`. A list of text only is joined with newlines and
                sent exactly as that string. With files, the parts travel in
                ``metadata["synap_content_parts"]`` (images inline as base64)
                and ``content`` carries the text with each image as
                ``[image: <filename>]``, so a server that does not read parts
                still records the turn. The images in one event may total at
                most 2.5 MB; larger ones raise InvalidInputError, so send them
                with ``memories.create`` or ``conversation.record_message``.
                The on-disk outbox journal keeps the event without the image
                parts, so an event replayed after a process restart records
                the placeholder text only.
            role: "user" or "assistant"
            conversation_id: Conversation identifier
            user_id: User identifier
            customer_id: Customer identifier
            session_id: Session identifier
            event_type: Event type (user_message, assistant_message, tool_call, etc.)
            metadata: Additional string key-value metadata
            tool_name: For tool_call events — the tool the agent is invoking.
                The listening agent reads this when classifying TOOL_CALL signals
                and uses it to anticipate the agent's next data needs.
            tool_args: For tool_call events — JSON-encodable arguments dict.
                Serialized into the tool_args_json proto field.
            search_queries: For tool_call / context_request events — the
                retrieval queries the agent plans to run. Listening agent
                uses these as direct anticipation hints.
            context_types: For tool_call / context_request events — the
                memory categories the agent plans to fetch.
            model / context_window: The agent's model, as on
                ``conversation.record_message``.

        Raises:
            ListeningNotActiveError: If listen() has not been called.
        """
        self._sdk._check_customer_id(customer_id, where="InstanceInterface.send_message")
        metadata = with_agent_model(metadata, model=model, context_window=context_window,
                                    config=getattr(self._sdk, "_config", None), as_strings=True)
        from .models.errors import ListeningNotActiveError

        # A transport that exists but is mid-reconnect is not "not listening":
        # it buffers and replays. Raising there put OUR reconnect inside the
        # customer's agent loop, so a blip in our stream became an exception in
        # their turn unless they had wrapped every call. Only a stream that was
        # never started, or has been stopped, raises.
        transport = getattr(self._controller, "_transport", None)
        if transport is None:
            raise ListeningNotActiveError()

        if event_type not in KNOWN_EVENT_TYPES:
            # An unknown event_type used to travel to the server, where it fell
            # through every classifier into UNKNOWN and was silently ignored: a
            # typo cost the whole signal and nothing said so.
            # InvalidInputError, as every other refused input is and as the JS
            # SDK raises it. It was a plain ValueError (JS: a bare SynapError).
            raise InvalidInputError(
                f"unknown event_type {event_type!r}. Expected one of: "
                + ", ".join(sorted(KNOWN_EVENT_TYPES))
            )
        if content is None:
            raise InvalidInputError("content is required")

        # Only parts are unpacked; a string goes out exactly as it did.
        if _is_parts(content):
            parts = _to_parts(content, what="content")
            if _has_files(parts):
                resolved = await _resolve_files(
                    parts, max_total_bytes=MAX_STREAM_IMAGE_BYTES,
                )
                # Copied, never edited: the caller's dict is theirs.
                metadata = dict(metadata or {})
                metadata[STREAM_PARTS_METADATA_KEY] = _compact_json(
                    _inline_wire_parts(resolved)
                )
                content = _placeholder_text(parts)
            else:
                content = _join_text(parts)

        await self._ensure_session(
            conversation_id or "", user_id or "", customer_id or "",
        )

        payload = {
            "event_type": event_type,
            "content": content,
            "role": role,
            "conversation_id": conversation_id or "",
            "user_id": user_id or "",
            "customer_id": customer_id or "",
            "session_id": session_id or self._open_sessions.get(
                self._open_session_key(conversation_id) or "", ""
            ),
            "metadata": metadata or {},
        }
        if tool_name:
            payload["tool_name"] = tool_name
        if tool_args is not None:
            payload["tool_args_json"] = _json_or_text(tool_args)
        if tool_result is not None:
            # A string result travels as itself. json.dumps would wrap a tool's
            # plain-text answer in quotes and the agent would read the quotes
            # as part of the result.
            payload["tool_result_json"] = (
                tool_result if isinstance(tool_result, str)
                else _json_or_text(tool_result)
            )
        if tool_call_id:
            payload["tool_call_id"] = tool_call_id
        if search_queries:
            payload["search_queries"] = list(search_queries)
        if context_types:
            payload["context_types"] = list(context_types)
        # The proto's `scope` field, which the server stores as the
        # conversation's rung (the first one sent is kept). It was never sent,
        # so a client reporting turns only over the stream could not name one.
        if scope_path:
            payload["scope"] = dict(scope_path)

        await transport.send(payload)

        if event_type in ("user_message", "assistant_message"):
            # The cached prompt context ends at the turn before this one.
            self._sdk._invalidate_prompt_cache(conversation_id)

        # Mirror the turn into the local ST store (read-your-writes). The send
        # returns before the server has written the turn, so we treat the
        # successful write to the stream as confirmation. The server's message
        # count follows on the stream once the row exists (``ConversationState``,
        # handled by ``ShortTermContextStore.note_server_count``). Gated on
        # ``_st_store_active`` (overlay OR
        # authoritative) so the overlay captures the turn with the authoritative
        # flag off [C1] — this is the path the playground emits on. Only mirror
        # conversational events, not tool_call/context_request hints.
        if (
            self._sdk._st_store_active()
            and event_type in ("user_message", "assistant_message")
            and conversation_id
        ):
            try:
                self._sdk._st_store.append_turn(
                    conversation_id=conversation_id,
                    role=role,
                    content=content,
                )
            except Exception as e:
                logger.warning("Failed to append gRPC turn to ST store: %s", e)

    async def record_tool_call(
        self,
        tool_name: str,
        tool_args: Optional[Dict[str, Any]] = None,
        *,
        tool_call_id: Optional[str] = None,
        conversation_id: Optional[str] = None,
        user_id: Optional[str] = None,
        customer_id: Optional[str] = None,
        session_id: Optional[str] = None,
        metadata: Optional[Dict[str, str]] = None,
    ) -> None:
        """Report a tool your agent is about to call.

        Prefer this over ``send_message(event_type="tool_call", ...)``. The
        event carries both an ``event_type`` and a ``role``, and the two have
        to agree; getting the role wrong was silent, and our own published
        example got it wrong. Here you cannot: the method sets both.

        Args:
            tool_name: The tool being invoked.
            tool_args: JSON-encodable arguments.
            tool_call_id: Your id for this call, if your framework has one.
                Pass the same id to ``record_tool_result`` and the two are
                read as one exchange, which is what lets the anticipation
                agent follow a turn with several tools in flight.
        """
        self._sdk._check_customer_id(
            customer_id, where="InstanceInterface.record_tool_call",
        )
        await self.send_message(
            content="",
            role="assistant",
            event_type="tool_call",
            tool_name=tool_name,
            tool_args=tool_args,
            tool_call_id=tool_call_id,
            conversation_id=conversation_id,
            user_id=user_id,
            customer_id=customer_id,
            session_id=session_id,
            metadata=metadata,
        )

    async def record_tool_result(
        self,
        result: Any,
        *,
        tool_name: Optional[str] = None,
        tool_call_id: Optional[str] = None,
        conversation_id: Optional[str] = None,
        user_id: Optional[str] = None,
        customer_id: Optional[str] = None,
        session_id: Optional[str] = None,
        metadata: Optional[Dict[str, str]] = None,
    ) -> None:
        """Report what a tool returned.

        The result travels in its own field rather than in ``content``. It is
        not something a person said, and the field that carries what people say
        is read by everything that filters on messages.

        ⚠ A tool result is usually your customer's data: an order, an account,
        a record. It is used as an anticipation hint and is not written into
        long-term memory, but it does reach us. Send what the agent needs to be
        understood, not the whole row.

        Args:
            result: JSON-encodable, or a plain string. A string is sent as
                itself rather than as a quoted JSON string.
            tool_name: The tool that produced it.
            tool_call_id: The id you passed to ``record_tool_call``.
        """
        self._sdk._check_customer_id(
            customer_id, where="InstanceInterface.record_tool_result",
        )
        archive = getattr(self._sdk, "archive_tool_result", None)
        if conversation_id and callable(archive):
            archive(conversation_id, result, tool_name=tool_name)
        await self.send_message(
            content="",
            role="tool",
            event_type="tool_result",
            tool_result=result,
            tool_name=tool_name,
            tool_call_id=tool_call_id,
            conversation_id=conversation_id,
            user_id=user_id,
            customer_id=customer_id,
            session_id=session_id,
            metadata=metadata,
        )

    async def record_thinking(
        self,
        content: str,
        *,
        conversation_id: Optional[str] = None,
        user_id: Optional[str] = None,
        customer_id: Optional[str] = None,
        session_id: Optional[str] = None,
        step_index: Optional[int] = None,
        thought_type: Optional[str] = None,
        metadata: Optional[Dict[str, str]] = None,
    ) -> None:
        """Stream a reasoning step from the customer's agent to Synap.

        Sends an ``agent_thinking`` event over the active gRPC stream so
        the Synap Anticipation Agent can observe what the customer's
        agent is thinking between ``user_message`` and ``assistant_message``.
        This is how the anticipation pipeline gets visibility into the
        client agent's reasoning — without it, anticipation only sees the
        observable inputs (user msg, tool calls, fetches) and the final
        output (assistant msg), not the deliberation in between.

        Args:
            content: The reasoning text (a chain-of-thought step, a
                planned tool call, a self-correction, etc).
            conversation_id: Conversation this thought belongs to.
            user_id / customer_id: Identity for the conversation.
            session_id: Optional session identifier.
            step_index: Ordinal of this thought within the current turn,
                if the customer agent tracks them. Surfaces in the
                dashboard so operators can replay the reasoning timeline.
            thought_type: Optional category — e.g. ``"plan"``, ``"reflect"``,
                ``"tool_decision"``, ``"self_correction"``. The Synap
                anticipation agent treats different kinds differently
                when deciding whether to act.
            metadata: Extra string key/value pairs (forwarded as gRPC
                metadata).

        Raises:
            ListeningNotActiveError: If ``listen()`` has not been called.
        """
        self._sdk._check_customer_id(customer_id, where="InstanceInterface.record_thinking")
        # A caller's own entry of the same name wins. JS has always behaved
        # this way and the published changelog says so ("A caller-supplied
        # metadata entry of the same name is not overwritten"); Python
        # overwrote it, so the two SDKs disagreed on documented behaviour and
        # the docs described only one of them.
        md: Dict[str, str] = dict(metadata or {})
        if step_index is not None and "step_index" not in md:
            md["step_index"] = str(step_index)
        if thought_type and "thought_type" not in md:
            md["thought_type"] = thought_type

        await self.send_message(
            content=content,
            # Deliberately no role. A thought is not the assistant's reply to
            # the user, and this went out as role="assistant" from the day it
            # shipped: the server checked role before event_type, so every
            # reasoning step any client ever sent was filed as the final
            # answer and the reasoning path never ran once. The server now
            # checks the type first, and sending no role is correct against
            # both the fixed server and one that has not been updated yet.
            role="",
            conversation_id=conversation_id,
            user_id=user_id,
            customer_id=customer_id,
            session_id=session_id,
            event_type="agent_thinking",
            metadata=md,
        )

    @property
    def is_listening(self) -> bool:
        """Check if currently listening."""
        return self._controller.is_listening


class CacheInterface:
    """Interface for cache management."""

    def __init__(self, sdk: MaximemSynapSDK):
        self._sdk = sdk

    def clear(self) -> None:
        """Clear all cached data, including the turns kept for history search."""
        turns = getattr(self._sdk, "_turn_store", None)
        if turns is not None:
            turns.clear()
        if self._sdk._cache_manager:
            self._sdk._cache_manager.clear_all(
                keep=(turns.path.name,) if turns is not None and turns.on_disk else ())

    def clear_user(self, user_id: str) -> None:
        """Clear cached data for a specific user (GDPR)."""
        if self._sdk._cache_manager:
            self._sdk._cache_manager.clear_user(user_id)

    def clear_customer(self, customer_id: str) -> None:
        """Clear cached data for a specific customer."""
        self._sdk._check_customer_id(customer_id, where="CacheInterface.clear_customer")
        if self._sdk._cache_manager:
            self._sdk._cache_manager.clear_customer(customer_id)

    def stats(self) -> Dict[str, Any]:
        """Get cache statistics."""
        if self._sdk._cache_manager:
            return self._sdk._cache_manager.stats()
        return {"enabled": False}
