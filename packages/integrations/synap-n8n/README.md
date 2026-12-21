# @maximem/n8n-nodes-synap

n8n community nodes for **Maximem Synap**. Synap is a memory layer for AI agents. It extracts facts and preferences from conversations and documents, and returns the relevant ones for each user when your agent needs them.

[n8n](https://n8n.io/) is a fair-code licensed workflow automation platform.

- [Installation](#installation)
- [Operations](#operations)
- [Credentials](#credentials)
- [Compatibility](#compatibility)
- [Usage](#usage)
- [Example workflows](#example-workflows)
- [Resources](#resources)

## Installation

- **n8n Cloud** (once the node is verified): open the nodes panel, search for **Maximem Synap** and install it.
- **Self-hosted:** go to **Settings → Community nodes** (called **Instance settings → Community nodes** in recent versions; owners and admins only), select **Install**, enter `@maximem/n8n-nodes-synap`, accept the risk notice and install. See n8n's [installation guide](https://docs.n8n.io/integrations/community-nodes/installation/).

## Operations

**Maximem Synap** (action node, also usable as an AI Agent tool):

| Resource | Operation | API call | Uses credits |
|---|---|---|---|
| Memory | Add | `POST /v1/memories` | Yes |
| Memory | Get | `GET /v1/memories/{id}` | No |
| Memory | Delete | `DELETE /v1/memories/{id}` | No |
| Memory | Search | `POST /v1/context/{user or customer}/fetch`, ranked | Yes |
| Conversation | Log Message | `POST /v1/conversations/messages` | Yes |
| Document | Upload | `POST /v1/memories/upload` (file from n8n binary data) | Yes |
| User Data | Delete | `POST /v1/data/delete` | No |

**Maximem Synap Trigger** (polling): **New Memory**, from `GET /v1/memories?limit=50`, with optional User ID, Customer ID and Memory Type filters. Polling doesn't use credits.

## Credentials

Create an API key in the [Synap dashboard](https://synap.maximem.ai) under **API Keys** (it starts with `synap_`). In n8n, create a **Maximem Synap API** credential and paste it. **Base URL** stays `https://api.maximem.ai`; change it only to test against staging. The credential test calls `GET /v1/me`.

## Compatibility

Built with `@n8n/node-cli` 1.6 and tested against `n8n-workflow` 3.6. No runtime dependencies.

## Usage

- **User ID** is required on every operation that involves a person. Use a stable id from your app, such as an account id, CRM contact id or email.
- **Customer ID** (under Additional Fields) is for company accounts, where each of your customers is a company with several users. It's required there and must stay blank on individual-user accounts. A wrong choice fails with a plain message telling you which.
- **Memory > Search** returns the API response plus `context_text` (one memory per line, starting with `- `, ready for a prompt) and `count`.
- **Add**, **Log Message** and **Upload** queue the content: memories show up in Search and the trigger within a few minutes, not instantly.
- **Retries:** these three send an `Idempotency-Key` built from the operation, the ids and the content (the file's hash for uploads), so the same write within 24 hours is saved once. **Log Message** only sends a key when you map **Message Time** (the source message's time), so a real repeated "yes" is still logged.
- **User Data > Delete** needs a key with delete access. Type the User ID again in **Type the User ID Again to Confirm**; if the two differ, nothing is deleted. It's a soft delete: data can be restored until `purge_after`.
- **As an AI Agent tool:** the node has `usableAsTool`, so the AI Agent can call Search and Add. Set User ID with an expression from the workflow (not `$fromAI`) so the model can't pick another user's id.

## Example workflows

See [`templates/`](templates/):

- `chat-agent-with-synap-memory-mcp.json`: a chat agent using Synap's hosted MCP server (no install needed).
- `new-synap-memory-to-crm-note.json`: the trigger writes each new memory to a HubSpot contact as a note.

## Resources

- [Synap n8n guide](https://docs.maximem.ai/integrations/nocode/n8n)
- [Synap HTTP API](https://docs.maximem.ai/http-api/overview)
- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)

---

## Development (Maximem)

This package lives in the private monorepo at `integrations/synap-n8n/` and is mirrored to the public repo `maximem-ai/maximem_synap_sdk` at `packages/integrations/synap-n8n/` by `scripts/sync_to_public.sh`.

```bash
npm install
npm run lint      # n8n-node lint (strict, n8n Cloud rules)
npm run build     # n8n-node build
npm test          # vitest
npx @n8n/scan-community-package .   # n8n's pre-publish scan, local mode
python3 ../../scripts/integration_api/check_nocode_ops.py   # drift check vs the OpenAPI (monorepo only)
```

- **Contract:** `integrations/nocode/README.md` and `modules.json`. `nocode-ops.json` lists what this package sends, for the drift check.
- **Fixtures:** `test/fixtures/` is a copy of `integrations/nocode/fixtures/` plus `modules.json`, because the public mirror carries only this package. `test/contract-sync.test.ts` fails in the monorepo if the copy drifts; refresh it with `cp ../nocode/fixtures/*.json test/fixtures/ && cp ../nocode/modules.json test/fixtures/`.
- **Why programmatic, not declarative:** six of the eight operations need code that `routing` can't express (content hashing for `Idempotency-Key`, a hand-built multipart body, the `continue` loop on User Data > Delete, and `context_text`). n8n doesn't mix `routing` and `execute` in one node, so the whole node is programmatic. The trigger has to be programmatic anyway.
- **Licence:** MIT, because n8n requires it for verified community nodes. The other Synap packages are Apache-2.0.

### Publishing

n8n only verifies packages published from GitHub Actions with npm provenance, and npm can't generate provenance from a private repo. So the workflow runs in the public mirror.

**One-time setup (Anish):**

1. Copy `publish/publish-n8n.yml` to `.github/workflows/publish-n8n.yml` in `maximem-ai/maximem_synap_sdk` by hand. The sync script doesn't carry workflow files, on purpose.
2. Add the `NPM_TOKEN` secret to that repo: a granular npm token with publish access to the `@maximem` scope.
3. After the first release, switch to npm trusted publishing (npm's recommendation): on npmjs.com open `@maximem/n8n-nodes-synap` → Settings → Trusted Publisher → GitHub Actions, owner `maximem-ai`, repo `maximem_synap_sdk`, workflow `publish-n8n.yml`. Then delete `NPM_TOKEN`. Trusted publishing can only be set up on a package that already exists.

**Each release:**

1. Bump `version` in `package.json` and add a `CHANGELOG.md` entry here; merge.
2. Run `scripts/sync_to_public.sh` and push the public repo.
3. In the public repo, run **Actions → Publish n8n node** (`workflow_dispatch`). Tick **dry_run** first if unsure.
4. Check the provenance badge on npmjs.com, then run `npx @n8n/scan-community-package @maximem/n8n-nodes-synap` against the published version.

Submission steps for n8n verification are in [`SUBMISSION.md`](SUBMISSION.md).
