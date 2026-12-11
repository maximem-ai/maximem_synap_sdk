# Install the Synap MCP server (for Cline)

Synap gives your agent persistent memory across conversations. This file is enough to set it up.

Synap runs as a hosted remote MCP server over Streamable HTTP. There is nothing to install or run locally.

- Server URL: `https://synap-mcp.maximem.ai/mcp`
- Auth: an `Authorization: Bearer <your Synap API key>` header on every request

## Step 1: get a Synap API key

The user creates a key themselves, in the Synap dashboard at https://synap.maximem.ai. Plans and sign-up are at https://www.maximem.ai/synap, and the free plan needs no card.

Do not ask the user to paste the key into this chat. Tell them to put it in the config file in step 2 themselves, and wait until they say it is done.

## Step 2: add the server to Cline

Open Cline's MCP settings file, `cline_mcp_settings.json` (in Cline, choose MCP Servers, then Configure MCP Servers). Add this entry under `mcpServers`, keeping any servers already there:

```json
{
  "mcpServers": {
    "synap": {
      "type": "streamableHttp",
      "url": "https://synap-mcp.maximem.ai/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_SYNAP_API_KEY"
      },
      "disabled": false
    }
  }
}
```

Tell the user to replace `YOUR_SYNAP_API_KEY` with their own key, saving the file themselves. Leave the `Bearer ` prefix in place. Do not write a real key into the file on their behalf.

## Step 3: check that it works

After the user saves the file, the `synap` server should show as connected in Cline's MCP Servers panel with these tools:

- `log_exchange`: store a user message and the assistant reply; extraction decides what is kept
- `recall_context`: fetch stored memory relevant to a query
- `list_recent_memories`: list recent memories, for checking what was stored
- `check_memory_status`: check whether a `log_exchange` write has finished processing, using its `ingestion_id`

A good test: call `log_exchange` with a short fact and a `user_id`, then call `recall_context` with the same `user_id` and a question about that fact. Pass the same `user_id` on writes and reads so both address the same person. Details on scoping are in the [server README](packages/mcps/synap-mcp-server/README.md).

If the server does not connect, the usual causes are a missing or mistyped key and a missing `Bearer ` prefix. The health check at https://synap-mcp.maximem.ai/health should answer `{"status":"ok",...}`.

## Local stdio is not available

The PyPI package `maximem-synap-mcp-server` is the source of this hosted adapter. It is a Streamable HTTP web app (`uvicorn synap_mcp_server.server:app`), has no stdio entry point, and needs `SYNAP_API_URL` pointing at a Synap API. Use the hosted URL above with Cline.

## More

- Docs: https://docs.maximem.ai/integrations/mcp
- Server source: [packages/mcps/synap-mcp-server](packages/mcps/synap-mcp-server/)
