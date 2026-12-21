# n8n verified community node: submission checklist

Owner: Anish (accounts, secrets, the publish run, submission). Engineering owns the code in this folder.
Rules checked on 15 Dec 2026 against n8n's [verification guidelines](https://docs.n8n.io/integrations/creating-nodes/build/reference/verification-guidelines/), [Submit community nodes](https://docs.n8n.io/integrations/creating-nodes/deploy/submit-community-nodes/), and npm's [trusted publishing](https://docs.npmjs.com/trusted-publishers) and [provenance](https://docs.npmjs.com/generating-provenance-statements) pages.

**Blocked until:** the package is published to npm with provenance from the public repo (README.md, "Publishing"). n8n reviewers also run the node against the live API, so `api.maximem.ai` should serve the public API in production first.

## 1. Verified-node rules

| Rule (n8n) | Status |
|---|---|
| Package name `n8n-nodes-*` or `@scope/n8n-nodes-*` | `@maximem/n8n-nodes-synap` |
| Keyword `n8n-community-node-package` | In `package.json` |
| No runtime dependencies | `dependencies` is empty; `n8n-workflow` is a peer. Hashing uses Node's built-in `crypto`, the upload body is built by hand. |
| MIT licence | `LICENSE`, `"license": "MIT"` |
| TypeScript, built with the `n8n-node` tool (`@n8n/node-cli` 0.23 or later) | `@n8n/node-cli` ^1.6.3 |
| Linter passes (`npm run lint`, strict mode) | Passes, no warnings |
| `npx @n8n/scan-community-package` passes | Local scan (`npx @n8n/scan-community-package .`) passes; provenance and source checks run only on the published package. Re-run on the published version. |
| Published from GitHub Actions with npm provenance (from 1 May 2026) | `publish/publish-n8n.yml`, run in `maximem-ai/maximem_synap_sdk` |
| No environment variables, no file reads or writes | None. Base URL comes from the credential. |
| English only: UI, README, errors | Yes |
| One third-party service per package; not a logic or flow-control node | Synap only |
| Trigger uses the programmatic style | `SynapTrigger.node.ts` uses `poll()` |
| README with usage and example workflows | `README.md`, `templates/` |

- [ ] Version on npm shows a **provenance** badge, linked to `maximem-ai/maximem_synap_sdk`.
- [ ] `npx @n8n/scan-community-package @maximem/n8n-nodes-synap` passes on the published version.
- [ ] Installs on a self-hosted n8n (Settings / Instance settings → Community nodes → Install) and each operation runs once on a B2C and a B2B test account: the credential test, Add, Search, Get, Delete, Log Message (with and without Message Time), Upload (a PDF from a Read Binary File or HTTP Request step), User Data Delete, and the trigger (manual test shows the latest memory; an active workflow emits only new ones).
- [ ] The AI Agent can call Memory > Search and Memory > Add as tools (User ID set by expression).

## 2. Submit at creators.n8n.io

1. Sign up at [creators.n8n.io](https://creators.n8n.io) with an `@maximem.ai` address, or log in.
2. Open **Nodes** and submit `@maximem/n8n-nodes-synap`.
3. Tick **I am an official representative of this integration.** It's optional for unofficial nodes; we are the service owner. Evidence n8n weighs (it says not every point is needed):
   - the creator account's **@maximem.ai** email;
   - the official npm scope **`@maximem`**;
   - provenance from the **`maximem-ai`** GitHub org's public repo;
   - our docs listing the node: `https://docs.maximem.ai/integrations/nocode/n8n`.
4. Fill in the listing:
   - **Name:** Maximem Synap.
   - **Description:** "Synap is a memory layer for AI agents. It extracts facts and preferences from conversations and documents, and returns the relevant ones for each user when your agent needs them."
   - **Docs:** `https://docs.maximem.ai/integrations/nocode/n8n`. **Homepage:** `https://maximem.ai`. **Support:** support@maximem.ai.
   - **Test account** for the reviewer: a free Starter Synap account with credits and an API key with delete access (the same reviewer accounts as in `PHASE2_SPEC.md` section 10).
5. Wait. Review takes up to four weeks; n8n emails as the submission moves through review.

Official nodes get an integrations page on n8n.io and access to n8n's Verified Node Marketing Hub.

## 3. After verification

- [ ] Submit template 2 (`templates/new-synap-memory-to-crm-note.json`), see `templates/SUBMIT.md`.
- [ ] Update the docs page: n8n Cloud install is live.
- [ ] Revisit a Synap memory sub-node for the AI Agent's Memory slot (`PHASE2_SPEC.md` 7.4).

## 4. Updates

Every new version goes through the same workflow (provenance required). n8n re-checks updates of verified nodes; keep `npm run lint` and the scan clean before each release.
