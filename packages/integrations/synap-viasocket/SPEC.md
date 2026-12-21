# viaSocket plug: Maximem Synap

viaSocket's Plug Builder is hosted, so nothing deploys from this repo. This file is the build sheet: what to click and type in the builder, so the plug can be rebuilt or reviewed. The behaviour rules are in `integrations/nocode/README.md` and `modules.json`. `nocode-ops.json` next to this file keeps the plug in the CI drift check.

Who builds: an engineer with the viaSocket account **[Anish creates it]**. When: the spike now; the build after the spike; the listing after prod is up.

## Step 0: auth spike (half a day, before anything else)

viaSocket documents OAuth, Basic and No Auth. Synap needs `Authorization: Bearer <key>`, and our API doesn't accept Basic.

1. In the Plug Builder, create a plug "Maximem Synap" and open Authentication.
2. Try, in order:
   - **a.** A custom or API-key auth type, if the builder offers one now. One field, `api_key` (secret), sent as the header `Authorization: Bearer {{api_key}}`.
   - **b.** No Auth, plus a connection field `api_key` (secret) that each request maps into the `Authorization` header.
3. Test with a staging key: `GET https://api-staging.maximem.ai/v1/me` must return 200, and a wrong key must show an error.
4. If neither works, stop and email viaSocket support. Ask how Mem0's and Supermemory's plugs send their keys (both are listed). Don't build the rest until auth works.

Write the result here under "Spike result".

### Spike result

_Not run yet._

## Connection

- **Field:** `api_key`, labelled "API key", secret. Help: "Create a key at https://synap.maximem.ai."
- **Test request:** `GET /v1/me`.
- **Connection label:** `{{instance_id}}`.
- **Base URL:** `https://api.maximem.ai`. Use `https://api-staging.maximem.ai` while testing.

## Actions and triggers

Every action that takes a user has these two fields:
- `user_id`: required. Help: "Your end user's stable id."
- `customer_id`: optional. Help: "Required for company accounts. Leave blank on individual-user accounts."

Writes send the header `Idempotency-Key`. If the builder can run a code step, use the sha256 rule in `integrations/nocode/README.md`. If it can't, leave the header out and note it here. The API still works; platform retries may then save a memory twice.

### Trigger: New Memory (polling, at most every 15 min)
- **Request:** `GET /v1/memories?limit=50`. Optional query: `user_id`, `customer_id`, `type`.
- **Items:** `response.items`. Dedupe key: `id`. Newest first. Never send `since`.
- **Sample:** `integrations/nocode/fixtures/memories_list.json`, first item.

### Action: Add Memory (uses credits)
- **Request:** `POST /v1/memories`. JSON body: `document` (text, required), `user_id`, `customer_id`, `conversation_id` (optional), `document_type` (optional, default `ai-chat-conversation`), `metadata` (optional JSON).
- **Help:** "Synap extracts memories in the background. They appear in New Memory and Search Memory within minutes."

### Action: Log Conversation Message (uses credits)
- **Request:** `POST /v1/conversations/messages`. Body: `conversation_id` (required), `role` (`user` or `assistant`), `content` (required), `user_id`, `customer_id`, `session_id` (optional).
- **Message time** (optional), sent as `timestamp`. Help: "Map the source message's time." Send `Idempotency-Key` only when it's set, with the content part `role|timestamp|content`. A conversation can repeat the same short message, so without a timestamp there's no key.

### Action: Upload Document (uses credits)
- **Request:** `POST /v1/memories/upload`, multipart. Parts:
  - `file`;
  - `user_id`;
  - `customer_id`;
  - `relationship_type`: `b2b` when `customer_id` is set, else `b2c`;
  - `document_type` (optional).
- If the builder can't send multipart files, leave this action out and note it here. Add Memory covers plain text.

### Action: Search Memory (uses credits)
- **Request:** `POST /v1/context/user/fetch`. Use `/v1/context/customer/fetch` when the "Search scope" dropdown is "Whole company".
- **Body:** `search_query` (array with one string, from the "Query" field), `user_id`, `customer_id`, `max_results` (default 10), `response_shape: "ranked"`.
- **Output:** `context.items`. If the builder has a response transform, also add:
  - `context_text`: each item's `content` prefixed with `- `, one per line;
  - `count`.

### Action: Get Memory
- **Request:** `GET /v1/memories/{memory_id}`.

### Action: Delete Memory
- **Request:** `DELETE /v1/memories/{memory_id}`.

### Action: Delete User's Data
- **Request:** `POST /v1/data/delete`. Body: `scope: "user"`, `user_id`, `customer_id`, `confirm` (a required field labelled "Type the User ID again to confirm").
- If the response has `continue: true`, the delete isn't finished, so run the action again with the same input. Say this in the help text if the builder can't loop.
- **Help:** "Soft delete: restorable until the date in purge_after. Needs a key with delete access."

## Errors

Map these in the builder's error handling, or show the API's `message`, which is already readable:
- **401:** "Your Synap API key is invalid or revoked. Reconnect."
- **402:** "Your Synap account is out of credits. Top up at https://synap.maximem.ai."
- **400** `customer_id_not_accepted_on_b2c`: "This is an individual-user account: leave Customer ID blank."
- **400/422** whose message contains "customer_id is required": "This is a company account: fill in Customer ID."

## Live test (staging, then prod)

Run every trigger and action with a B2C key, then with a B2B key, using a synthetic user id such as `viasocket-test-1`. Then run the error cases: a revoked key, and `customer_id` on the B2C key.

## Listing

1. In the builder, choose **List your app** (marketplace submission).
2. Listing copy:
   - **Name:** Maximem Synap.
   - **Description:** "Synap is a memory layer for AI agents. It extracts facts and preferences from conversations and documents, and returns the relevant ones for each user when your agent needs them."
   - **Logo:** the transparent PNG.
   - **Homepage:** https://maximem.ai. **Docs:** https://docs.maximem.ai/http-api/overview.
3. The review process isn't documented, so ask at submission how long it takes. Record the answer here.
