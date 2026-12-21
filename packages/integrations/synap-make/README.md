# Maximem Synap for Make

The Make custom app "Maximem Synap", kept as files. **Git is the source of truth**: `push.sh` uploads these files to Make with the Make CLI. If anyone edits the app in Make's web editor, pull those edits back into git before the next push or before review.

It implements the shared no-code contract in `../nocode/` (`PHASE2_SPEC.md` section 3 and section 5). Make's review packet is in [REVIEW.md](REVIEW.md). The user help page is `synap/docs/devdocs/integrations/nocode/make.mdx` (https://docs.maximem.ai/integrations/nocode/make).

## Layout

| Path | Make component | Notes |
|---|---|---|
| `app.json` | App metadata and component index | Label, description, connection type, and each module's name, type id, label and description. `push.sh` reads it. |
| `base.json` | Base (`base` section) | `baseUrl` `https://api.maximem.ai`, `Authorization: Bearer` from the connection, error handling, `log.sanitize`. |
| `connection/api.json`, `connection/parameters.json` | Connection (`apikey`) | One `password` field `apiKey`. Checked with `GET /v1/me`. The label shows the instance id and the mode ("individual users" or "companies"). |
| `functions/<name>/code.js`, `test.js` | Custom IML functions | `sha256Hex`, `idempotencyKey`, `logMessageHeaders`, `contextText`, `errorMessage`, `errorType`. `test.js` is Make's IML test format (`it` + `assert`). |
| `rpcs/customerIdField/` | RPC (`api`, `parameters`) | Calls `GET /v1/me`. Adds the **Customer ID** field, except on individual-user (B2C) accounts. |
| `modules/<name>/<section>.json` | Module sections | `api` (communication), `parameters` (static), `expect` (mappable), `interface`, `samples`, `epoch` (trigger only). |
| `nocode-ops.json` | Drift manifest | Operations and fields each module sends. `scripts/integration_api/check_nocode_ops.py` checks it against `openapi.json`. |
| `push.sh` | Upload / download | `init`, `push`, `pull`, `check`. |
| `test/` | Local tests | `node --test`, no dependencies. |

### Modules

| Module (Make label) | Name | Type | Catalog key | API call | Credits |
|---|---|---|---|---|---|
| Watch new memories | `watchNewMemories` | Polling trigger (1) | `new_memory` | `GET /v1/memories?limit=50` | No |
| Add a memory | `addMemory` | Action (4) | `add_memory` | `POST /v1/memories` | Yes |
| Log a conversation message | `logMessage` | Action (4) | `log_message` | `POST /v1/conversations/messages` | Yes |
| Upload a document | `uploadDocument` | Action (4) | `upload_document` | `POST /v1/memories/upload` (multipart) | Yes |
| Search memories | `searchMemories` | Action (4) | `search_memory` | `POST /v1/context/user/fetch` or `/customer/fetch`, `response_shape: "ranked"` | Yes |
| Get a memory | `getMemory` | Action (4) | `get_memory` | `GET /v1/memories/{memory_id}` | No |
| Delete a memory | `deleteMemory` | Action (4) | `delete_memory` | `DELETE /v1/memories/{memory_id}` | No |
| Delete a user's data | `deleteUserData` | Action (4) | `delete_user_data` | `POST /v1/data/delete`, `scope: "user"` | No |
| Make an API call | `makeApiCall` | Universal (12) | `api_request` | Any path on `https://api.maximem.ai` | Depends |

Labels follow Make's naming rules (sentence case, "verb + item"), so they differ from the catalog labels in `modules.json`. The catalog key ties them together.

### How the contract maps to Make

- **New memories:** a `date` trigger on `created_at` with `id`, `order: "desc"`. The API pages newest first (`created_at DESC, id DESC`, keyset cursor), and memory ids are UUIDs, so an `id` trigger would compare ids that carry no order. The `date` type gives the Epoch choices **From now on**, **Since specific date**, **All** and **Choose where to start**. Pagination follows `next_cursor` while `has_more`. `since` is never sent.
- **Search memories** returns **one bundle**: `context_text` (from `contextText`), `count`, `items` (ranked) and the rest of the response. It's an action rather than a search module so a following AI step runs once with the whole text, not once per memory. `max_results` is labelled **Limit**.
- **Idempotency key:** `idempotencyKey('make', <module key>, user_id, customer_id, conversation_id, content)`, the sha256 hex of the parts joined by `|`. Uploads use `sha256Hex(file bytes)` as the content. Make's built-in `sha256()` is documented for text only, so file bytes need the custom `sha256Hex`; `idempotencyKey` uses it too, so the same code is tested against the shared vector.
- **Log a conversation message** is the exception (README rule 5): it sends `Idempotency-Key` only when the optional **Message time** field (`timestamp`) is set, and the content part is `role|timestamp|content`. `logMessageHeaders` returns `{}` or the key, and the module merges it into the headers with Make's `"{{...}}"` syntax, so the base's authorization header stays.
- **Delete a user's data** uses Make's `repeat` directive: it calls again while the response has `continue: true`, up to 10 repeats, 1 second apart. Make limits a module run to 40 seconds. If `continue` is still `true` in the output, run the module again.
- **Errors** are mapped in the base by `errorMessage` and `errorType` per the table in `modules.json`: 401 `InvalidAccessTokenError` (Make asks the user to reconnect), 402 and 403 `InvalidConfigurationError` (scenario stops, user notified), 400/422 `DataError`, 409 in progress `ConnectionError` (retried later), 409 reused `DataError`, 429 `RateLimitError` (Make's own delay; Make can't read `Retry-After`), 5xx `ConnectionError` with the API's message.
- **Customer ID** is optional everywhere and comes from the `customerIdField` RPC, which leaves it out when `/v1/me` reports `equals_customer`. If the RPC can't run, the error messages still tell the user what to do.

## Before the first push

1. **Custom IML functions must be enabled** for the Make organization that owns the app. Make turns them off by default: ask Make support through https://www.make.com/en/ticket. The base, the write modules and Search memories call them.
2. A Make API token with `sdk-apps:read` and `sdk-apps:write`, and your zone (for example `eu2.make.com`).
3. The Make CLI: `npm i -g @makehq/cli` (verified against 1.4.0), or set `MAKE_CLI="npx -y @makehq/cli@1.4.0"`.

## Push

```bash
export MAKE_API_KEY=...            # never commit or echo it
export MAKE_ZONE=eu2.make.com
export MAKE_APP_NAME=maximem-synap
export MAKE_APP_VERSION=1

MAKE_APP_AUDIENCE=<value> ./push.sh init   # once: creates the private app
./push.sh push                             # uploads everything, then reads every section back
./push.sh check                            # read-back only; non-zero exit if Make differs from git
```

`push` uploads the base, the connection, the functions (code and tests), the RPC and every module section, binds the connection to each module and the RPC, then reads each section back and compares it with git. It prints component names, never section contents or credentials. The API key is passed to the CLI only through the environment, and any CLI error output is masked.

To test against staging without touching git, push to a separate private app with `SYNAP_BASE_URL=https://api-staging.maximem.ai MAKE_APP_NAME=maximem-synap-staging ./push.sh push`. Only the pushed copy points at staging.

## Pull (after edits in Make's web editor)

```bash
./push.sh pull
git diff integrations/synap-make
node --test integrations/synap-make/test/*.test.mjs
python3 scripts/integration_api/check_nocode_ops.py
```

`pull` overwrites the local files with Make's current sections, pretty-printed the same way as in git, so an unchanged app produces no diff. It pulls the components listed in `app.json`. If someone added a module in the editor, add it to `app.json` first. `check` reports modules in Make that git doesn't know about.

GitHub binding (Make's **Custom Apps > GitHub**) is the fallback if the CLI route fails. Its file layout is Make's, not this folder's, so pick one route per app.

## Tests

```bash
node --test integrations/synap-make/test/*.test.mjs
python3 scripts/integration_api/check_nocode_ops.py
```

- `test/functions.test.mjs` runs each function's `test.js` in a sandbox shaped like Make's runtime (built-ins, `Buffer`, `iml.*`). It also checks `sha256Hex` against `node:crypto`, the shared idempotency vector, `contextText` on the ranked fixture, and the error mapping against every error fixture and the `modules.json` table.
- `test/structure.test.mjs` parses every JSON file and checks: the sections each module type needs; `rpc://` and function references resolve; base and connection sanitise the authorization header; the API key appears only there; trigger, search, upload and delete rules; samples match interfaces; and every field each module sends matches `nocode-ops.json`.

These are local checks. They don't prove Make accepts the sections or that the IML runs: that's what the private test below is for.

## Test privately before review

1. Push to a private app (staging copy first, then the prod app).
2. In Make, create two connections: one with a B2C (individual users) key and one with a B2B (companies) key. Check each connection's label shows the instance id and the mode, and that a wrong key fails with the 401 message.
3. Open each module with each connection. **Customer ID** should be hidden for the B2C connection and shown for B2B.
4. Run every module once in each mode with synthetic ids (`test-user-1`, `test-company-1`). Use a small text file for **Upload a document**.
5. Wait a few minutes after **Add a memory**, then run **Watch new memories** with **All** and with **From now on**, and **Search memories**.
6. Run the error cases: a revoked key, and a B2C connection with **Customer ID** filled in through the universal module or by mapping it.
7. Share the private app with Anish's Make account if needed (Make's invite link), then follow [REVIEW.md](REVIEW.md).
