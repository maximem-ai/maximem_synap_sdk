"""Environment-driven settings. No secrets live here — the end user's Synap key
arrives per-request as a Bearer token (see context.py)."""

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    synap_api_url: str = os.getenv("SYNAP_API_URL", "http://synap-cloud:8000")
    port: int = int(os.getenv("MCP_PORT", "8090"))
    recall_timeout_s: float = float(os.getenv("MCP_RECALL_TIMEOUT_S", "10"))
    ingest_timeout_s: float = float(os.getenv("MCP_INGEST_TIMEOUT_S", "8"))
    default_max_results: int = int(os.getenv("MCP_DEFAULT_MAX_RESULTS", "10"))
    # A knowledge query may run for the server's own 5 s limit; leave room for it.
    navigation_timeout_s: float = float(os.getenv("MCP_NAVIGATION_TIMEOUT_S", "15"))
    # Also report a logged exchange as a conversation turn on the anticipation
    # path (POST /v1/events/batch), so the anticipation agent sees the turn and
    # not only the extracted memory. See stream.py for what this costs.
    #
    # ⚠ OFF by default, deliberately. Turning it on adds a second backend call
    # per log_exchange, writes the turn to conversation history in ADDITION to
    # the long-range document, and runs the anticipation agent, which bills
    # model calls. That is a behaviour and cost change for every no-code
    # caller on this hosted server, so it is a deployment's decision and not a
    # default. Nothing else about log_exchange changes either way.
    stream_events: bool = os.getenv("MCP_STREAM_EVENTS", "false").lower() in (
        "1", "true", "yes",
    )
    # Reporting the turn is best effort and sits on the write path, so it gets
    # a tighter budget than the write it follows.
    events_timeout_s: float = float(os.getenv("MCP_EVENTS_TIMEOUT_S", "4"))
    # D165-D167, T95, T98: synap_describe and synap_query are registered only where the
    # deployment sets SYNAP_KNOWLEDGE_QUERY, synap_document_index and
    # synap_document_read only where it sets SYNAP_DOCS_NAVIGATION: the names of the
    # cloud flags they sit behind. Both OFF by default. This server holds no
    # per-instance flags (the API's are SYNAP_*_INSTANCES), so the switch is the
    # deployment's; the API stays authoritative per instance (a 404 from it is
    # reported as "not enabled for this instance", naming the flag).
    knowledge_query: bool = os.getenv("SYNAP_KNOWLEDGE_QUERY", "false").lower() in (
        "1", "true", "yes",
    )
    docs_navigation: bool = os.getenv("SYNAP_DOCS_NAVIGATION", "false").lower() in (
        "1", "true", "yes",
    )
    # Sign-in (OAuth) settings are read in oauth.py on each call, not frozen here:
    # SYNAP_MCP_OAUTH_ENABLED (default off), SYNAP_OAUTH_ISSUER, SYNAP_MCP_RESOURCE,
    # SYNAP_OAUTH_JWKS_URL. See the README.
    log_level: str = os.getenv("LOG_LEVEL", "INFO")
    environment: str = os.getenv("ENVIRONMENT", "production")
    # Browser origins allowed to call the MCP endpoint directly (the dashboard's
    # in-app "Test my memory"). Server-to-server callers (Gumloop/n8n) are unaffected.
    # Default is dev-only; production/staging MUST inject the real dashboard origins via
    # MCP_CORS_ALLOW_ORIGINS (see docker-compose*.yml), mirroring the backend CORS_ORIGINS
    # pattern — no deployment hostnames are baked into this open-source source.
    cors_allow_origins: tuple = tuple(
        o.strip()
        for o in os.getenv(
            "MCP_CORS_ALLOW_ORIGINS",
            "http://localhost:3000,http://localhost:3001,http://localhost:5173",
        ).split(",")
        if o.strip()
    )
    # DNS-rebinding protection. Enabled by default with an allowlist of the public
    # Host(s) this server answers on. The endpoint sits behind Cloudflare -> nginx ->
    # container, so allowed_hosts MUST include whatever Host the proxy forwards (the
    # public domain). If the proxy can't be made to forward a matching Host, set
    # MCP_DNS_REBINDING_PROTECTION=false to fall back to the previous behavior rather
    # than 400-ing every /mcp request. allowed_origins reuses the CORS allowlist.
    dns_rebinding_protection: bool = (
        os.getenv("MCP_DNS_REBINDING_PROTECTION", "true").lower()
        not in ("0", "false", "no")
    )
    allowed_hosts: tuple = tuple(
        h.strip()
        for h in os.getenv(
            "MCP_ALLOWED_HOSTS",
            "synap-mcp.maximem.ai,localhost,localhost:8090,127.0.0.1,127.0.0.1:8090",
        ).split(",")
        if h.strip()
    )


settings = Settings()
