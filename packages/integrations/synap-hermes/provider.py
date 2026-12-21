"""``SynapMemoryProvider``: Maximem Synap as a Hermes Agent memory provider.

One instance serves one Hermes agent (Hermes builds a new one per agent through
``register(ctx)``). It owns its own SDK client, its own background writer thread and
its own settings, all bound in ``initialize()``; nothing lives at module level.

Failure policy: Synap problems never raise into a turn. Recall returns "" within
``recall_timeout_ms``; saves run on the writer thread; only explicit tool calls
report an error, as a JSON tool result the model can read.
"""

from __future__ import annotations

import asyncio
import json
import logging
import queue
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, List, Optional, Set, Tuple

from synap_integrations_common import coerce_conversation_id, run_blocking

from ._hermes import MemoryProvider, RecallStatus, get_secret, spawn_context_thread
from .config import (
    API_KEY_ENV, CUSTOMER_ID_ENV, USER_ID_ENV, SynapHermesConfig, config_schema, load_config,
)
from .config import save_config as _save_config_file
from .identity import (
    EQUALS_CUSTOMER, STRICT, IdentityConfigError, format_user_id, resolve_customer, session_fields,
)

logger = logging.getLogger("synap_hermes")

PROVIDER_NAME = "maximem-synap"
INIT_TIMEOUT_S = 5.0
TOOL_TIMEOUT_S = 15.0
WRITE_TIMEOUT_S = 15.0
FLUSH_TIMEOUT_S = 3.0
SHUTDOWN_FLUSH_S = 2.0
SHUTDOWN_CLOSE_S = 1.0
_CHARS_PER_TOKEN = 4
_ITEM_FIELDS = (("facts", "fact"), ("preferences", "preference"), ("episodes", "episode"),
                ("emotions", "emotion"), ("temporal_events", "event"))
_STOP = object()

SdkFactory = Callable[[str, Optional[str], bool], Any]


def _default_sdk_factory(api_key: str, storage_path: Optional[str], telemetry: bool = True) -> Any:
    from maximem_synap import MaximemSynapSDK
    from maximem_synap.models.config import SDKConfig

    # One client per provider instance (not the per-key process singleton), so one
    # agent's shutdown() never closes the client another agent is still using.
    # The SDK's local cache goes under this profile's HERMES_HOME, not ~/.synap, and
    # the optional local embedding model is never downloaded into a Hermes install.
    config = SDKConfig(history_search_model=None)
    # The switch exists from the SDK release after 0.9.1; older SDKs ignore it.
    if "telemetry" in getattr(SDKConfig, "model_fields", {}):
        config.telemetry = telemetry
    if storage_path:
        config.storage_path = storage_path
    return MaximemSynapSDK(api_key=api_key, config=config, _force_new=True)


def _item_text(item: Any) -> str:
    for attr in ("content", "summary", "context"):
        value = getattr(item, attr, None)
        if value:
            return str(value)
    return ""


class SynapMemoryProvider(MemoryProvider):
    """Per-user memory for agents that serve many people, backed by Synap."""

    def __init__(self, *, sdk_factory: Optional[SdkFactory] = None) -> None:
        self._sdk_factory: SdkFactory = sdk_factory or _default_sdk_factory
        self._cfg = SynapHermesConfig()
        self._sdk: Any = None
        self._mode: Optional[str] = None
        self._mode_known = False  # False until whoami answered (the mode itself may be None)
        self._enabled = False
        self._writes_enabled = True
        self._platform = ""
        self._chat_id = ""
        self._session_id = ""
        self._gateway_session_key = ""
        self._static_user = ""
        self._static_customer = ""
        self._session_user: Optional[str] = None
        self._active_user: Optional[str] = None
        self._customer_id: Optional[str] = None
        self._lock = threading.Lock()
        self._logged: Set[str] = set()
        self._seen_ids: Dict[str, Set[str]] = {}
        self._last_recall_count: Optional[int] = None
        # Background writer.
        self._queue: "queue.Queue[Any]" = queue.Queue()
        self._pending = 0
        self._pending_cv = threading.Condition()
        self._writer: Optional[threading.Thread] = None

    # ------------------------------------------------------------------ identity
    @property
    def name(self) -> str:
        return PROVIDER_NAME

    def is_available(self) -> bool:
        """True when an API key is configured. Reads config only; no network."""
        return bool(get_secret(API_KEY_ENV))

    def unavailable_reason(self) -> str:
        return f"Set {API_KEY_ENV} (a Synap API key) to use Synap memory."

    # ------------------------------------------------------------------ helpers
    def _log_once(self, key: str, level: int, msg: str, *args: Any) -> None:
        with self._lock:
            if key in self._logged:
                return
            self._logged.add(key)
        logger.log(level, msg, *args)

    def _run(self, make: Callable[[], Awaitable[Any]], timeout: float) -> Any:
        """Run an SDK coroutine on the shared background loop, bounded by ``timeout``."""
        async def bounded() -> Any:
            return await asyncio.wait_for(make(), timeout)

        return run_blocking(bounded())

    def _conversation_id(self, session_id: str = "") -> str:
        raw = self._gateway_session_key or session_id or self._session_id or ""
        return coerce_conversation_id(raw) if raw else ""

    def _user_for(self, author_id: Any) -> Optional[str]:
        if self._static_user:
            return self._static_user
        return format_user_id(self._cfg.user_id_template, platform=self._platform,
                              user_id=author_id, chat_id=self._chat_id)

    def _ids(self, user_id: str) -> Dict[str, str]:
        out = {"user_id": user_id}
        if self._customer_id and self._mode != EQUALS_CUSTOMER:
            out["customer_id"] = self._customer_id
        return out

    # ------------------------------------------------------------------ lifecycle
    def initialize(self, session_id: str, **kwargs: Any) -> None:
        """Read settings and key, create the SDK client, read the account mode once, resolve ids."""
        self._enabled = False
        self._cfg = load_config(kwargs.get("hermes_home"))
        f = session_fields(kwargs)
        self._platform, self._chat_id = f["platform"], f["chat_id"]
        self._session_id = session_id or ""
        self._gateway_session_key = f["gateway_session_key"]
        self._writes_enabled = f["agent_context"] == "primary"
        self._static_user = get_secret(USER_ID_ENV)
        self._static_customer = get_secret(CUSTOMER_ID_ENV) or self._cfg.customer_id

        self._session_user = self._user_for(f["user_id"])
        self._active_user = self._session_user
        if not self._session_user:
            self._log_once("no-user", logging.INFO,
                           "synap: no user id for this session (platform=%s); memory is skipped. "
                           "Set %s for single-user or CLI setups.", self._platform or "?", USER_ID_ENV)

        api_key = get_secret(API_KEY_ENV)
        if not api_key:
            logger.warning("synap: %s is not set; memory is off", API_KEY_ENV)
            return
        try:
            home = kwargs.get("hermes_home")
            storage = str(Path(home) / "maximem-synap" / "cache") if home else None
            self._sdk = self._sdk_factory(api_key, storage, self._cfg.telemetry)
        except Exception as exc:  # noqa: BLE001
            logger.warning("synap: could not create the Synap client (%s); memory is off", exc)
            return
        self._mode_known, self._mode = self._read_mode()
        self._apply_customer_plan()  # raises IdentityConfigError on a strict misconfiguration
        self._enabled = True

    def _read_mode(self) -> Tuple[bool, Optional[str]]:
        """``(answered, mode)``: the account's isolation mode, read once per process via whoami.
        ``answered`` is False when Synap could not be reached."""
        sdk = self._sdk

        async def read() -> Optional[str]:
            await sdk.initialize()
            ladder = None
            getter = getattr(sdk, "get_scope_ladder", None)
            if callable(getter):
                ladder = await getter()  # raises when whoami cannot be read
            if ladder is not None:
                return EQUALS_CUSTOMER if getattr(ladder, "b2c", False) else STRICT
            raw = getattr(sdk, "_user_context_isolation", None)
            return raw if raw in (STRICT, EQUALS_CUSTOMER) else None

        try:
            mode = self._run(read, INIT_TIMEOUT_S)
        except Exception as exc:  # noqa: BLE001
            logger.warning("synap: could not reach Synap (%s: %s); recall is skipped and saves retry",
                           type(exc).__name__, exc)
            return False, None
        if mode is None:
            logger.warning("synap: the account did not report its isolation mode; ids are sent as configured")
        return True, mode

    def _apply_customer_plan(self) -> None:
        try:
            plan = resolve_customer(mode=self._mode, source=self._cfg.customer_id_source,
                                    static_id=self._static_customer, platform=self._platform,
                                    chat_id=self._chat_id)
        except IdentityConfigError as exc:
            self._enabled = False
            logger.error("synap: memory is off for this agent: %s", exc)
            raise
        if plan.dropped_reason:
            self._log_once("drop-customer", logging.WARNING, "synap: %s", plan.dropped_reason)
        self._customer_id = plan.customer_id

    def _ensure_mode(self) -> bool:
        """Retry reading the mode when startup could not reach Synap. False = still unknown/off."""
        if self._mode_known:
            return True
        known, mode = self._read_mode()
        if not known:
            return False
        self._mode_known, self._mode = True, mode
        try:
            self._apply_customer_plan()
        except IdentityConfigError:
            return False
        return True

    def on_turn_start(self, turn_number: int, message: str, **kwargs: Any) -> None:
        """Group chats: the active user follows whoever wrote this turn."""
        author_id = kwargs.get("author_id")
        if author_id and not kwargs.get("author_is_bot"):
            user = self._user_for(author_id)
            if user:
                self._active_user = user
        elif author_id is None:
            self._active_user = self._session_user

    def on_session_switch(self, new_session_id: str, *, parent_session_id: str = "",
                          reset: bool = False, rewound: bool = False, **kwargs: Any) -> None:
        if reset:
            self._flush(FLUSH_TIMEOUT_S)
        self._session_id = new_session_id or self._session_id

    # ------------------------------------------------------------------ recall
    def system_prompt_block(self) -> str:
        if not self._enabled or not self._session_user:
            return ""
        tools = "synap_search to look up what this person told you before and synap_remember to save something they want kept"
        if self._cfg.enable_forget:
            tools += "; synap_forget deletes a memory by the id synap_search returned"
        return f"You have long-term memory about the person you are talking to, from Synap: use {tools}."

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        """A compact recalled block for this turn's user, or "" (never raises, never exceeds the timeout)."""
        self._last_recall_count = None
        user = self._active_user
        if not (self._enabled and self._cfg.auto_recall and user and self._mode_known and (query or "").strip()):
            return ""
        started = time.monotonic()
        timeout = self._cfg.recall_timeout_ms / 1000.0
        sdk, conv, ids = self._sdk, self._conversation_id(session_id), self._ids(user)
        try:
            resp = self._run(lambda: sdk.fetch(conversation_id=conv or None, search_query=[query],
                                               max_results=10, mode="fast", **ids), timeout)
        except Exception as exc:  # noqa: BLE001 - timeouts included
            logger.info("synap: recall skipped after %.0f ms (%s)",
                        (time.monotonic() - started) * 1000, type(exc).__name__)
            return ""
        items = self._remember_ids(user, resp)
        text = (getattr(resp, "formatted_context", None) or "").strip()
        if not text and items:
            text = "\n".join(f"- {t}" for _, _, t in items)
        if not text:
            return ""
        budget = self._cfg.max_context_tokens * _CHARS_PER_TOKEN
        header = "## What you remember about this person (Synap)\n"
        if len(header) + len(text) > budget:
            text = text[: max(0, budget - len(header) - 1)].rstrip() + "…"
        self._last_recall_count = len(items)
        return header + text

    def queue_prefetch(self, query: str, *, session_id: str = "") -> None:
        """No-op: recall runs inside ``prefetch`` within its timeout. Synap's anticipation
        cache is fed by the SDK's streaming connection, which this plugin does not open."""

    def recall_status(self) -> Any:
        if RecallStatus is None or not self._last_recall_count:
            return None
        return RecallStatus(provider_label="Synap", count=self._last_recall_count)

    def _remember_ids(self, user: str, resp: Any) -> List[Tuple[str, str, str]]:
        items: List[Tuple[str, str, str]] = []
        for attr, kind in _ITEM_FIELDS:
            for item in getattr(resp, attr, None) or []:
                item_id = str(getattr(item, "id", "") or "")
                text = _item_text(item)
                if text:
                    items.append((item_id, kind, text))
        with self._lock:
            seen = self._seen_ids.setdefault(user, set())
            seen.update(i for i, _, _ in items if i)
        return items

    # ------------------------------------------------------------------ save
    def sync_turn(self, user_content: str, assistant_content: str, *, session_id: str = "",
                  messages: Optional[list] = None, turn_author: Optional[dict] = None) -> None:
        """Queue the turn for the background writer; returns at once."""
        if not (self._enabled and self._cfg.auto_save and self._writes_enabled):
            return
        user = None
        if isinstance(turn_author, dict) and turn_author.get("id") and not turn_author.get("is_bot"):
            user = self._user_for(turn_author.get("id"))
        user = user or self._active_user
        if not user:
            self._log_once("no-user-save", logging.INFO, "synap: turn not saved: no user id for it")
            return
        conv = self._conversation_id(session_id)
        if not conv:
            return
        rows = [(r, c) for r, c in (("user", user_content), ("assistant", assistant_content)) if (c or "").strip()]
        if not rows:
            return
        self._enqueue((user, conv, rows))

    def _enqueue(self, job: Any) -> None:
        with self._pending_cv:
            self._pending += 1
        self._queue.put(job)
        with self._lock:
            if self._writer is None or not self._writer.is_alive():
                self._writer = spawn_context_thread(self._writer_loop, name="synap-hermes-writer")
                self._writer.start()

    def _writer_loop(self) -> None:
        while True:
            job = self._queue.get()
            if job is _STOP:
                return
            try:
                self._write(job)
            except Exception as exc:  # noqa: BLE001
                logger.warning("synap: saving a turn failed (%s); continuing", exc)
            finally:
                with self._pending_cv:
                    self._pending -= 1
                    self._pending_cv.notify_all()

    def _write(self, job: Tuple[str, str, List[Tuple[str, str]]]) -> None:
        user, conv, rows = job
        if not self._ensure_mode():
            logger.info("synap: turn not saved: Synap unreachable or account mode unknown")
            return
        sdk, ids = self._sdk, self._ids(user)
        for role, content in rows:
            self._run(lambda r=role, c=content: sdk.conversation.record_message(
                conversation_id=conv, role=r, content=c, **ids), WRITE_TIMEOUT_S)

    def _flush(self, timeout: float) -> bool:
        deadline = time.monotonic() + timeout
        with self._pending_cv:
            while self._pending > 0:
                left = deadline - time.monotonic()
                if left <= 0:
                    logger.info("synap: %d save(s) still pending after %.1fs", self._pending, timeout)
                    return False
                self._pending_cv.wait(left)
        return True

    def on_session_end(self, messages: list) -> None:
        """Flush pending saves, waiting at most 3 seconds."""
        self._flush(FLUSH_TIMEOUT_S)

    def shutdown(self) -> None:
        """Flush (2 s) and close the client (1 s): at most 3 s in all, under Hermes' 5 s drain."""
        self._flush(SHUTDOWN_FLUSH_S)
        writer = self._writer
        if writer is not None and writer.is_alive():
            self._queue.put(_STOP)
        sdk, self._sdk, self._enabled = self._sdk, None, False
        if sdk is not None and callable(getattr(sdk, "shutdown", None)):
            try:
                self._run(sdk.shutdown, SHUTDOWN_CLOSE_S)
            except Exception as exc:  # noqa: BLE001
                logger.debug("synap: client shutdown: %s", exc)

    # ------------------------------------------------------------------ tools
    def get_tool_schemas(self) -> List[Dict[str, Any]]:
        tools = [
            {"name": "synap_search",
             "description": "Search long-term memory about the person you are talking to "
                            "(facts, preferences, past events they mentioned).",
             "parameters": {"type": "object", "properties": {
                 "query": {"type": "string", "description": "What to look for, in plain words."},
                 "max_results": {"type": "integer", "description": "At most this many results (1-20).",
                                 "minimum": 1, "maximum": 20}},
                 "required": ["query"]}},
            {"name": "synap_remember",
             "description": "Save something about the person you are talking to so it is remembered "
                            "in later conversations. Use for facts or preferences they want kept.",
             "parameters": {"type": "object", "properties": {
                 "text": {"type": "string", "description": "The fact to remember, as a full sentence."}},
                 "required": ["text"]}},
        ]
        if self._cfg.enable_forget:
            tools.append(
                {"name": "synap_forget",
                 "description": "Delete one memory about the person you are talking to, by the id "
                                "synap_search returned. Use only when they ask you to forget something.",
                 "parameters": {"type": "object", "properties": {
                     "memory_id": {"type": "string", "description": "The id from synap_search."}},
                     "required": ["memory_id"]}})
        return tools

    def handle_tool_call(self, tool_name: str, args: Dict[str, Any], **kwargs: Any) -> str:
        args = args or {}
        try:
            if tool_name not in {t["name"] for t in self.get_tool_schemas()}:
                return self._tool_error(f"unknown tool {tool_name}")
            if not self._enabled:
                return self._tool_error("Synap memory is not configured for this agent")
            user = self._active_user
            if not user:
                return self._tool_error("no user id for this conversation, so there is no memory to use")
            if not self._ensure_mode():
                return self._tool_error("Synap is unreachable right now")
            if tool_name == "synap_search":
                return self._tool_search(user, args)
            if tool_name == "synap_remember":
                return self._tool_remember(user, args)
            return self._tool_forget(user, args)
        except Exception as exc:  # noqa: BLE001
            logger.warning("synap: tool %s failed: %s", tool_name, exc)
            return self._tool_error(f"Synap {tool_name} failed: {type(exc).__name__}: {exc}")

    @staticmethod
    def _tool_error(message: str) -> str:
        return json.dumps({"error": message})

    def _tool_search(self, user: str, args: Dict[str, Any]) -> str:
        query = str(args.get("query") or "").strip()
        if not query:
            return self._tool_error("query is required")
        try:
            limit = max(1, min(20, int(args.get("max_results") or 8)))
        except (TypeError, ValueError):
            limit = 8
        sdk, ids, conv = self._sdk, self._ids(user), self._conversation_id()
        resp = self._run(lambda: sdk.fetch(conversation_id=conv or None, search_query=[query],
                                           max_results=limit, mode="fast", **ids), TOOL_TIMEOUT_S)
        items = self._remember_ids(user, resp)[:limit]
        return json.dumps({"results": [{"id": i, "type": k, "content": t} for i, k, t in items],
                           "count": len(items)})

    def _tool_remember(self, user: str, args: Dict[str, Any]) -> str:
        text = str(args.get("text") or "").strip()
        if not text:
            return self._tool_error("text is required")
        sdk, ids = self._sdk, self._ids(user)
        resp = self._run(lambda: sdk.memories.create(document=text, **ids), TOOL_TIMEOUT_S)
        return json.dumps({"status": "saved", "ingestion_id": str(getattr(resp, "ingestion_id", "") or "")})

    def _tool_forget(self, user: str, args: Dict[str, Any]) -> str:
        memory_id = str(args.get("memory_id") or "").strip()
        try:
            parsed = uuid.UUID(memory_id)
        except ValueError:
            return self._tool_error("memory_id must be an id returned by synap_search")
        with self._lock:
            allowed = memory_id in self._seen_ids.get(user, set())
        if not allowed:
            # Delete takes only an id, so it is limited to ids recalled for THIS user.
            return self._tool_error("that id was not returned by synap_search for this person; search first")
        sdk = self._sdk
        resp = self._run(lambda: sdk.memories.delete(parsed), TOOL_TIMEOUT_S)
        with self._lock:
            self._seen_ids.get(user, set()).discard(memory_id)
        status = resp.get("status") if isinstance(resp, dict) else None
        return json.dumps({"status": "deleted", "memory_id": memory_id, "detail": status})

    # ------------------------------------------------------------------ config
    def get_config_schema(self) -> List[Dict[str, Any]]:
        return config_schema()

    def save_config(self, values: Dict[str, Any], hermes_home: str) -> None:
        _save_config_file(values, hermes_home)


__all__ = ["PROVIDER_NAME", "SynapMemoryProvider"]
