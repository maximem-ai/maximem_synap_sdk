# synap-mcp-server

[![Maximem Synap MCP connector – tool definition quality and endpoint health on Glama](https://glama.ai/mcp/connectors/ai.maximem/synap/badges/score.svg)](https://glama.ai/mcp/connectors/ai.maximem/synap)

Hosted remote **MCP server** (Streamable HTTP) that re-fronts the existing Synap public
REST operations as MCP tools, so no-code platforms (Gumloop, n8n) can give their agents
persistent memory with nothing but a pasted **MCP URL** and a **Bearer token**.

It is a **stateless adapter** — no new backend, storage, or pipeline. Each tool call maps
to one existing REST operation, and the incoming `Bearer synap_<key>` token is forwarded
verbatim to `synap-cloud`, which owns auth.

- Public endpoint (prod): `https://synap-mcp.maximem.ai/mcp`
- Health: `https://synap-mcp.maximem.ai/health`

## Sign in (OAuth)

With `SYNAP_MCP_OAUTH_ENABLED=true`, a client can connect with the URL alone: Claude,
ChatGPT, Cursor, n8n and Vercel Connect send the user to Synap's sign-in, the user
picks the account and instance and approves, and the client gets a token. Pasted
`synap_` keys keep working exactly as before. With the flag off (the default), none
of this exists and the server behaves as it always has.

How the server takes part (it is the resource server; the authorization server is
synap-cloud at `SYNAP_OAUTH_ISSUER`):

- `/mcp` with no `Authorization` header answers `401` with
  `WWW-Authenticate: Bearer scope="memory:read memory:write", resource_metadata="https://synap-mcp.maximem.ai/.well-known/oauth-protected-resource/mcp"`.
  That challenge is what starts sign-in in the client.
- `GET /.well-known/oauth-protected-resource/mcp` (and `/.well-known/oauth-protected-resource`)
  returns the RFC 9728 metadata: `resource` (exactly `SYNAP_MCP_RESOURCE`),
  `authorization_servers`, `scopes_supported`. No token needed.
- `Bearer synap_...` passes straight through. Any other Bearer must be an RS256 access
  token signed by a key in `{issuer}/.well-known/jwks.json`, with the right `iss`,
  `aud` (= `SYNAP_MCP_RESOURCE`) and an unexpired `exp`; otherwise `401
  error="invalid_token"`. The JWKS is cached for 10 minutes and refetched (at most
  once a minute) when a token names an unknown `kid`.
- Either way the `Authorization` header is forwarded to synap-cloud unchanged, and
  the backend checks the token again and maps it to the credential the sign-in
  created. Billing, rate limits and revocation stay on the existing path.
- Scopes: `memory:read` for every read tool, `memory:write` for `log_exchange`. A
  token without `memory:write` doesn't see `log_exchange` in `tools/list`, and
  calling it gets `403` with `error="insufficient_scope"`.

Every tool carries a `title` and explicit annotations (`readOnlyHint`,
`destructiveHint`, `idempotentHint`, `openWorldHint`). Only `log_exchange` writes, it
only adds, and there are no delete tools.

## Tools

| Tool | REST operation | Notes |
|---|---|---|
| `log_exchange` | `POST /api/v1/memories/create` (`mode=long-range`) | Forward every turn; extraction decides what persists. `user_id` scopes per end-user, `customer_id` is B2B only (see Scoping); optional `conversation_id`. |
| `recall_context` | `POST /v1/context/{client\|user\|customer}/fetch` (`mode=fast`) | Hot path; no IDs ⇒ client scope. `customer` scope is B2B only. |
| `list_recent_memories` | `GET /api/v1/memories` | Extracted memories, newest first (not a search). Optional `user_id`, `customer_id` (B2B only), `memory_type`; `max_results` 1 to 100. Debug / "what did Synap learn lately". Same scoping rules. |
| `check_memory_status` | `GET /api/v1/memories/status/{id}` | Takes no scope ids: the `ingestion_id` already identifies the write. |

### Agent query and navigation tools (off by default)

Four more tools in two pairs, each listed only on a deployment that switches its flag on: `synap_describe` and `synap_query` with `SYNAP_KNOWLEDGE_QUERY=true`, `synap_document_index` and `synap_document_read` with `SYNAP_DOCS_NAVIGATION=true`. They need a Pro plan or above.

**This switch is the deployment's, and it is separate from the API's per-instance flags** (`SYNAP_KNOWLEDGE_QUERY_INSTANCES`, `SYNAP_DOCS_NAVIGATION_INSTANCES`), which this server cannot see. Turn a pair on here only where the API has the matching flag on, or the tools are listed and every call fails. A `404` from the API is reported to the agent as "not enabled for this instance", naming the flag. `recall_context` stays the search tool.

| Tool | REST operation | Notes |
|---|---|---|
| `synap_describe` | `GET /api/v1/knowledge/describe` | Call first: sources, document counts, the entity and fact types a query accepts. |
| `synap_query` | `POST /api/v1/knowledge/query` | Structured request, never query text. Answers carry `total`, `complete` and `coverage`; the description tells the agent to report coverage. |
| `synap_document_index` | `GET /api/v1/documents/{key}/index` | Title, summary and section tree. |
| `synap_document_read` | `GET /api/v1/documents/{key}/read` | One `section_key` or `pages` (`3-5`), at most 20 pages or 8,000 tokens. |

All four take `user_id`, `customer_id` and `scope` under the same contract below; a document the caller cannot see is a 404.

## Scoping: one contract, two modes

The REST API enforces this. It is not advice, and it has been live on production
since 2026-08-26 07:07 UTC.

| Instance mode (`user_context_isolation`) | What to send | What happens otherwise |
|---|---|---|
| `equals_customer` (**B2C**) | `user_id` and nothing else. The user id is the whole identity. | Any `customer_id` is rejected with **HTTP 400**. `/v1/context/customer/fetch` is not available at all. |
| `strict` (**B2B**) | `customer_id` is **required**, alongside `user_id`. | A `user_id` on its own is an error. Unchanged by this contract. |

`GET /api/v1/auth/whoami` reports the mode as `user_context_isolation`. This server
reads it once per token and refuses a `customer_id` locally on a B2C instance, so a
model gets a sentence telling it what to send instead of a status code it cannot act
on. If the mode cannot be read, nothing is refused and the API stays authoritative.

Pass no IDs at all ⇒ **client scope** (shared per credential), which is valid in
both modes. Note: client-scope writes are not surfaced on the dashboard Memories page
(relational), so per-user scoping is recommended when dashboard visibility matters.
Fill `user_id` from an n8n expression / Gumloop input, and pass the same value on
`log_exchange` and `recall_context` so writes and reads address the same person.

**Host header.** The MCP transport's DNS-rebinding check is on (`MCP_DNS_REBINDING_PROTECTION`, default `true`): `/mcp` answers only a `Host` on `MCP_ALLOWED_HOSTS`. A reverse proxy must forward the real public `Host` (for example `synap-mcp.maximem.ai`), not rewrite it. The `/.well-known/` and `/health` routes are outside `/mcp` and not subject to the check.

## Run locally

```bash
pip install -e ".[dev]"
SYNAP_API_URL=http://localhost:8000 uvicorn synap_mcp_server.server:app --port 8090
curl http://localhost:8090/health        # {"status":"ok",...}
```

## Reporting the turn to the anticipation agent

An MCP server is not an agent. It exposes tools to somebody else's agent and
is handed one stateless HTTP call at a time, so most of what an agent does is
invisible here: the caller's tool calls, its tool results and its reasoning
never reach this process, and nothing tells a stateless server that a
conversation has ended. Those are not reported, because there is nothing to
report.

The turn does exist. `log_exchange` is handed the user's message and the
assistant's reply as arguments. Set `MCP_STREAM_EVENTS=true` and each logged
exchange is also reported as a conversation turn on `POST /v1/events/batch`,
the HTTP door onto the same listening path the gRPC stream feeds, so the
anticipation agent sees the turn and not only the memory extracted from it.
This server does not use the SDK's gRPC stream, as the other integrations do:
it holds no SDK, keeps no state between requests, and every request can carry a
different tenant's key, so a stream per key would be an unbounded pool of
connections that nothing closes. Moving it onto the SDK would be a rewrite of
its transport for a caller that has no use for what the stream brings back.

Nor does it replace anything of Synap's compaction: the caller's agent keeps
its own history and no tool here returns a conversation.

It is **off by default**, on purpose. Turning it on adds a second backend call
per `log_exchange`, writes the turn to conversation history in addition to the
long-range document, and runs the anticipation agent, which bills model calls.

It is not on by default for a second reason. Synap extracts from a conversation
when it is compacted, which starts once ten messages have been recorded.
Recording every exchange as turns *instead of* the long-range document would
hold the memory back until then (the next `recall_context` finds nothing, and
there is no `ingestion_id` to check); recording them *as well* extracts each
exchange twice.

What does not change either way: `log_exchange` still queues the long-range
document and still returns the `ingestion_id` that `check_memory_status` and
`wait_for_processing` are built on. A turn report is best effort and can never
alter what a tool answers. A turn with no `user_id` or no `conversation_id` is
not reported at all, because the events route requires both.

## Test

```bash
pip install -e ".[dev]"
pytest -q
```

## Config (env)

| Var | Default | Meaning |
|---|---|---|
| `SYNAP_API_URL` | `http://synap-cloud:8000` | Backing REST API base URL (internal docker hostname in prod). |
| `MCP_PORT` | `8090` | Listen port. |
| `MCP_RECALL_TIMEOUT_S` | `10` | Recall (read) timeout. |
| `MCP_INGEST_TIMEOUT_S` | `8` | Log/ingest (write) timeout. |
| `MCP_DEFAULT_MAX_RESULTS` | `10` | Default recall result count. |
| `MCP_STREAM_EVENTS` | `false` | Also report a logged exchange as a conversation turn for anticipation. See above before enabling. |
| `MCP_EVENTS_TIMEOUT_S` | `4` | Turn-report timeout. Best effort; a miss never changes a tool's answer. |
| `SYNAP_MCP_OAUTH_ENABLED` | `false` | Sign-in (OAuth). Off: no challenge, no metadata routes, no token checks, all tools listed: today's behaviour. |
| `SYNAP_OAUTH_ISSUER` | `https://api.maximem.ai` | Authorization server (token `iss`, and the one entry in `authorization_servers`). |
| `SYNAP_MCP_RESOURCE` | `https://synap-mcp.maximem.ai/mcp` | This server's public MCP URL: the token `aud` and the metadata `resource`. Must match what clients add, exactly. |
| `SYNAP_OAUTH_JWKS_URL` | `{issuer}/.well-known/jwks.json` | Override for where signing keys are fetched (e.g. an internal URL). |
| `MCP_DNS_REBINDING_PROTECTION` | `true` | Host/Origin allowlist on `/mcp`. |
| `MCP_ALLOWED_HOSTS` | `synap-mcp.maximem.ai,localhost,...` | Hosts `/mcp` answers. |
| `LOG_LEVEL` | `INFO` | Log level. |
| `ENVIRONMENT` | `production` | Reported in `/health`. |

No Synap API key or signing secret is configured on the server: the end user's key or
access token arrives per request as a Bearer token, and only the issuer's public keys
are fetched.

See the [Synap MCP documentation](https://docs.maximem.ai/integrations/mcp) for platform setup guides
(Gumloop, n8n) and deployment details.
