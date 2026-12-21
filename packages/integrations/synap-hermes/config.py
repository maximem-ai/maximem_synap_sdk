"""Settings for the Synap memory provider: defaults, the setup schema, load and save.

Non-secret settings live in ``$HERMES_HOME/maximem-synap.json`` (one file per Hermes
profile). The API key is a secret and is only ever read through Hermes' secret
lookup (``SYNAP_API_KEY``). ``SYNAP_USER_ID`` and ``SYNAP_CUSTOMER_ID`` are read the
same way and override the file.
"""

from __future__ import annotations

import json
import logging
import os
import tempfile
from dataclasses import asdict, dataclass, fields
from pathlib import Path
from typing import Any, Dict, List

logger = logging.getLogger(__name__)

CONFIG_FILENAME = "maximem-synap.json"
API_KEY_ENV = "SYNAP_API_KEY"
USER_ID_ENV = "SYNAP_USER_ID"
CUSTOMER_ID_ENV = "SYNAP_CUSTOMER_ID"

CUSTOMER_SOURCES = ("none", "static", "chat")


@dataclass
class SynapHermesConfig:
    auto_recall: bool = True
    auto_save: bool = True
    recall_timeout_ms: int = 1500
    max_context_tokens: int = 1200
    user_id_template: str = "{platform}:{user_id}"
    customer_id_source: str = "none"
    customer_id: str = ""  # used when customer_id_source is "static"; SYNAP_CUSTOMER_ID overrides
    enable_forget: bool = False
    telemetry: bool = True  # Synap SDK usage telemetry; False sends none (SYNAP_TELEMETRY=0 also works)

    @classmethod
    def from_mapping(cls, raw: Dict[str, Any]) -> "SynapHermesConfig":
        cfg = cls()
        for f in fields(cls):
            if f.name not in raw or raw[f.name] is None:
                continue
            value = raw[f.name]
            default = getattr(cfg, f.name)
            try:
                if isinstance(default, bool):
                    value = _to_bool(value)
                elif isinstance(default, int):
                    value = int(value)
                else:
                    value = str(value)
            except (TypeError, ValueError):
                logger.warning("synap: ignoring invalid value for %s", f.name)
                continue
            setattr(cfg, f.name, value)
        cfg.customer_id_source = cfg.customer_id_source.strip().lower() or "none"
        if cfg.customer_id_source not in CUSTOMER_SOURCES:
            logger.warning(
                "synap: customer_id_source=%r is not one of %s; using 'none'",
                cfg.customer_id_source, ", ".join(CUSTOMER_SOURCES))
            cfg.customer_id_source = "none"
        if cfg.recall_timeout_ms <= 0:
            cfg.recall_timeout_ms = 1500
        if cfg.max_context_tokens <= 0:
            cfg.max_context_tokens = 1200
        return cfg

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


def _to_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


def config_path(hermes_home: str) -> Path:
    return Path(hermes_home) / CONFIG_FILENAME


def load_config(hermes_home: str | None) -> SynapHermesConfig:
    """Read the profile's settings file; defaults when it is missing or unreadable."""
    if not hermes_home:
        return SynapHermesConfig()
    path = config_path(hermes_home)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return SynapHermesConfig()
    except (OSError, ValueError) as exc:
        logger.warning("synap: could not read %s (%s); using defaults", path, exc)
        return SynapHermesConfig()
    if not isinstance(raw, dict):
        return SynapHermesConfig()
    return SynapHermesConfig.from_mapping(raw)


def save_config(values: Dict[str, Any], hermes_home: str) -> None:
    """Merge the known non-secret ``values`` into the settings file, atomically."""
    known = {f.name for f in fields(SynapHermesConfig)}
    current = load_config(hermes_home).to_dict()
    current.update({k: v for k, v in (values or {}).items() if k in known})
    cleaned = SynapHermesConfig.from_mapping(current).to_dict()
    path = config_path(hermes_home)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".maximem-synap.", suffix=".json", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(cleaned, fh, indent=2, sort_keys=True)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def config_schema() -> List[Dict[str, Any]]:
    """Fields for ``hermes memory setup`` (Hermes' ``get_config_schema`` format)."""
    d = SynapHermesConfig()
    return [
        {"key": "api_key", "description": "Synap API key (starts with synap_)", "secret": True,
         "required": True, "env_var": API_KEY_ENV, "url": "https://synap.maximem.ai"},
        {"key": "auto_recall", "description": "Recall memory for the user before each turn",
         "type": "boolean", "default": d.auto_recall},
        {"key": "auto_save", "description": "Save each turn to Synap (each saved turn uses Synap credits)",
         "type": "boolean", "default": d.auto_save},
        {"key": "recall_timeout_ms", "description": "Longest a recall may take before the turn goes ahead without it",
         "type": "integer", "default": d.recall_timeout_ms, "minimum": 100, "maximum": 10000},
        {"key": "max_context_tokens", "description": "Size limit of the recalled block added to a turn",
         "type": "integer", "default": d.max_context_tokens, "minimum": 100, "maximum": 8000},
        {"key": "user_id_template", "description": "How a Hermes user becomes a Synap user id "
         "(placeholders: {platform}, {user_id}, {chat_id})", "default": d.user_id_template},
        {"key": "customer_id_source", "description": "Company (B2B) accounts only: where the customer id "
         "comes from. static = SYNAP_CUSTOMER_ID / customer_id; chat = the group or workspace",
         "default": d.customer_id_source, "choices": list(CUSTOMER_SOURCES)},
        {"key": "customer_id", "description": "Customer id when customer_id_source is static "
         "(SYNAP_CUSTOMER_ID overrides it)", "default": d.customer_id},
        {"key": "enable_forget", "description": "Give the model a synap_forget tool (deletes memories)",
         "type": "boolean", "default": d.enable_forget},
        {"key": "telemetry", "description": "Send Synap SDK usage telemetry (call types, timings, "
         "status codes; no content or user ids). false sends none",
         "type": "boolean", "default": d.telemetry},
    ]


__all__ = [
    "API_KEY_ENV", "CONFIG_FILENAME", "CUSTOMER_ID_ENV", "CUSTOMER_SOURCES", "USER_ID_ENV",
    "SynapHermesConfig", "config_path", "config_schema", "load_config", "save_config",
]
