# Maximem Synap for Zapier

The Zapier app for Maximem Synap, built with the Zapier Platform CLI (`zapier-platform-cli` 19.4.0, `zapier-platform-core` 19.4.0, Node 22). It follows the shared no-code contract in [`../nocode/README.md`](../nocode/README.md) and `PHASE2_SPEC.md` sections 3 and 4.

The app is private to Zapier and isn't published to npm.

## What's in it

| Zapier key | Kind | API call | Credits |
|---|---|---|---|
| `new_memory` | Polling trigger | `GET /v1/memories?limit=50` | No |
| `add_memory` | Create | `POST /v1/memories` | Yes |
| `log_message` | Create | `POST /v1/conversations/messages` | Yes |
| `upload_document` | Create | `POST /v1/memories/upload` (multipart) | Yes |
| `delete_memory` | Create | `DELETE /v1/memories/{memory_id}` | No |
| `delete_user_data` | Create | `POST /v1/data/delete` (`scope: "user"`, loops on `continue`, max 10) | No |
| `search_memory` | Search | `POST /v1/context/user/fetch`, or `/v1/context/customer/fetch` for "Whole company" | Yes |
| `get_memory` | Search | `GET /v1/memories/{memory_id}` | No |

- **Auth:** custom, one `api_key` password field. The test calls `GET /v1/me`. The connection label is `<instance_id> (individual users)` or `<instance_id> (companies)`.
- **Middleware** (`lib/middleware.js`, `lib/errors.js`): adds `Authorization: Bearer` to Synap requests only (never to the file host in Upload Document), and maps errors per `modules.json`.
- **Dynamic fields** (`lib/fields.js`): every module that takes a user calls `/v1/me` and hides Customer ID (and Search Scope) on individual-user accounts. On any error the field stays.
- **Idempotency** (`lib/config.js`): writes send `Idempotency-Key` = sha256 of `zapier|module|user_id|customer_id|conversation_id|content`; uploads use the file's sha256 as content.
- **Drift manifest:** `nocode-ops.json`, checked by `python3 scripts/integration_api/check_nocode_ops.py` from the repo root.

## Setup

```bash
cd integrations/synap-zapier
npm ci
```

The CLI is a devDependency. Run it with `npx zapier-platform ...`. Don't install it globally. The command is `zapier-platform`; the old `zapier` command was removed in CLI 19.

## Local tests

```bash
npm test                         # jest + nock, uses ../nocode/fixtures
npx zapier-platform validate     # schema + integration checks, works offline
```

Tests never touch the network: nock intercepts every request, and `SYNAP_BASE_URL` is set to `https://synap.test` in `test/helpers.js`.

To try a module against staging with a real key:

```bash
export SYNAP_BASE_URL=https://api-staging.maximem.ai
npx zapier-platform invoke auth start      # paste a staging API key
npx zapier-platform invoke auth test
npx zapier-platform invoke search search_memory
```

`invoke auth start` saves the key to `.env`, which is git-ignored.

## Environment variables

| Name | Default | Purpose |
|---|---|---|
| `SYNAP_BASE_URL` | `https://api.maximem.ai` | API host. Set it for tests and staging only. |

In Zapier, a version's environment is set with `zapier-platform env:set <version> KEY=VALUE` and read as `process.env` at run time. Zapier uppercases the names. The production app needs no environment variables; don't set `SYNAP_BASE_URL` on a version users can reach.

## Pushing (Anish)

One-time, from this folder, logged in with the Maximem Zapier developer account:

```bash
npx zapier-platform login
npx zapier-platform register "Maximem Synap"   # creates the app and .zapierapprc (git-ignored)
```

Each release:

```bash
npm ci && npm test && npx zapier-platform validate
npx zapier-platform push
```

Bump `version` in `package.json` before pushing a new version. Promote and migrate users with `npx zapier-platform promote <version>` and `npx zapier-platform migrate <from> <to>`. For staging tests on a private version: `npx zapier-platform env:set <version> SYNAP_BASE_URL=https://api-staging.maximem.ai`, and unset it with `npx zapier-platform env:unset <version> SYNAP_BASE_URL` before promoting.

Submission steps are in [`SUBMISSION.md`](SUBMISSION.md).
