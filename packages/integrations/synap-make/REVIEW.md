# Make review packet: Maximem Synap

Everything needed to submit the Maximem Synap custom app for Make's review. Make's checklist is at https://developers.make.com/custom-apps-documentation/app-review/prerequisites (checked 15 Dec 2026). The submit steps are at https://developers.make.com/custom-apps-documentation/app-review/request-app-review.

**Who:** Anish builds the scenarios and submits. Gaurav OKs the rights declaration. The support contact is support@maximem.ai.
**When:** only after `api.maximem.ai` is live in prod (handoff steps 3–4). Make reviews against the production API.

> **Backlog warning.** Make publishes no review time. Community reports range from a few weeks to seven months, and Make built Mem0's and Zep's apps itself. Submit as soon as prod is up. The app keeps working privately (invite link) while it waits. If there's no answer after 8 weeks, ask Make whether they'd take the app over, as they did for Mem0 and Zep (`PHASE2_SPEC.md` section 12).

## 1. Prerequisites checklist

### App functionality

| Make's requirement | Status | Where |
|---|---|---|
| Uses a web service Make doesn't integrate yet | Yes. No Synap app in Make. | — |
| Modules connect to the service's API; nothing duplicates iterators, aggregators or other Make tools | Yes. Each module calls one Synap endpoint. `context_text` is a field of the search response, not a separate tool. | `modules/*/api.json` |
| No API that depends on, or redirects to, another API | Yes. `api.maximem.ai` is Synap's own API. | `base.json` |
| API on its own domain, not a Heroku/AWS domain | Yes. `api.maximem.ai`. | `base.json` |
| Asks only for the credentials the service needs | Yes. One field: the Synap API key. | `connection/parameters.json` |
| Scraper naming rule | Not a scraper. | — |

### App code

| Make's requirement | Status | Where |
|---|---|---|
| Base and connection sanitise sensitive data | Yes. `log.sanitize: ["request.headers.authorization"]` in both. | `base.json`, `connection/api.json` |
| Base and connection have error handling | Yes. Base: every status in `modules.json`'s table, with a message and an error type. Connection: 401, 403 and a general message. | `base.json`, `functions/errorMessage`, `functions/errorType`, `connection/api.json` |
| Base and connection use an endpoint of the app's API | Yes. Base `https://api.maximem.ai`; connection `GET https://api.maximem.ai/v1/me`. | |
| Connection uses a correct URL; wrong credentials give an error | Yes. `/v1/me` needs a valid key and returns 401 otherwise, shown as "Your Synap API key is invalid or revoked." | `connection/api.json` |
| Module labels and descriptions follow Make's conventions | Yes. "Watch new memories", "Add a memory", "Search memories", "Make an API call"…; descriptions start with the result and say whether credits are used. | `app.json` |
| Has a universal module | Yes. **Make an API call**, a REST universal module with a path relative to `https://api.maximem.ai`. | `modules/makeApiCall` |
| Each module has the right interface for its output | Yes. Triggers output one bundle per memory; actions output one bundle. | `modules/*/interface.json` |
| Dates are formatted or parsed in mappable parameters and interface | Interface date fields use type `date` (`created_at`, `queued_at`, `recorded_at`, `deleted_at`, `purge_after`, `updated_at`). No module takes a date as input. | |
| Search modules, triggers and RPCs have a `limit` | Trigger: **Limit** (last field, required). **Search memories**: **Limit** (`max_results`). The RPC returns at most one field, so it has no list to limit. | `modules/watchNewMemories/parameters.json`, `modules/searchMemories/expect.json` |
| Pagination where the API supports it | Trigger pages with `cursor` while `has_more`. The context fetch has no pages: `max_results` sets the size. | `modules/watchNewMemories/api.json` |

### Testing

| Make's requirement | Status |
|---|---|
| Every module used in at least one test scenario | Scenario A below |
| All modules in one scenario if possible, run without errors | Scenario A |
| Search and list modules at the end of separate routes | Scenario A, routes 2 and 3 |
| Search/list runs show pagination in the logs | Scenario A, trigger run with **All** and Limit above 50 (step A5) |
| A separate scenario that produces an error | Scenario B |
| No personal or sensitive data in scenarios or logs | Synthetic ids and text only (below) |
| Run right before submitting, and after every fix (logs expire) | Run both within the week before submitting |

## 2. Test scenarios (build on prod, on Anish's Make account)

Use these synthetic values only. No real names, emails or customer data.

| Value | Use |
|---|---|
| `make-review-user-1` | User ID |
| `make-review-co-1` | Customer ID (company account only) |
| `make-review-conv-1` | Conversation ID |
| "The test user prefers morning meetings and works on the Atlas project." | Memory text |
| `review-note.txt` with "Atlas project kickoff is on Monday." | File for upload |

Connections: **Synap B2C review** (a key for an individual-users instance) and **Synap B2B review** (a key for a companies instance), both on the reviewer's free Starter plan (`PHASE2_SPEC.md` section 2).

### Scenario A: "Maximem Synap: all modules" (B2C connection)

Route 1 (writes, in order):
1. **Make an API call**: `GET /v1/me`.
2. **Add a memory**: Text above, User ID `make-review-user-1`, Conversation ID `make-review-conv-1`.
3. **Log a conversation message**: Conversation ID `make-review-conv-1`, Role User, Message "Please book my meetings before 11am.", Message time `{{now}}`, User ID `make-review-user-1`.
4. **HTTP > Get a file** (or **Tools > Set variable** with a text-to-binary step) producing `review-note.txt`, then **Upload a document** with that file, User ID `make-review-user-1`.

Route 2 (ends with a search):
5. **Search memories**: Query "meeting preferences", User ID `make-review-user-1`, Limit 5.

Route 3 (memory by id, then deletes):
6. **Get a memory**: Memory ID mapped from step 5's first item `id`.
7. **Delete a memory**: the same Memory ID.
8. **Delete a user's data**: User ID `make-review-user-1`, Confirm user ID `make-review-user-1`.

Separate trigger scenario, **"Maximem Synap: watch new memories"**:
- A5. **Watch new memories** (User ID `make-review-user-1`, Limit 60), Epoch **All**. Before running, add 55+ memories with a short loop (Repeater + **Add a memory**) so the run fetches a second page. Run it once a few minutes after the writes, since extraction runs in the background. Then set Epoch to **From now on**, add one memory, wait, and run again to show only the new one.

Order the runs so steps 6 and 7 have a memory: run route 1, wait about 5 minutes, then routes 2 and 3. Run the trigger scenario before step 8 deletes the user's data.

Repeat steps 2, 3 and 5 once with the **Synap B2B review** connection and Customer ID `make-review-co-1`, so the log shows both account modes (and the Customer ID field shown only for B2B).

### Scenario B: "Maximem Synap: API errors"

Two modules, each expected to fail with a readable message:
1. **Search memories** on a connection whose key has been **revoked** in the Synap dashboard. Expected: `[401] Your Synap API key is invalid or revoked. Reconnect your Maximem Synap account.`
2. **Make an API call** on the **Synap B2C review** connection: `POST /v1/memories`, body `{"document": "test", "user_id": "make-review-user-1", "customer_id": "make-review-co-1"}`. Expected: `[400] This is an individual-user account: leave Customer ID blank.` (On B2C the module forms hide Customer ID, so the universal module is the way to send it.)

Put module 2 on its own route, or run the scenario twice, since the first error stops the run. Revoke the key used in step 1 only, never the review keys.

## 3. Submission form (Custom Apps > Maximem Synap > Review (New))

| Field | Value |
|---|---|
| Publish app | Click **Publish app** first (creates the invite link; not catalog approval) |
| Author name | Maximem |
| Relationship to the vendor | We are the vendor (Maximem builds Synap) |
| Company name (ISV) | Maximem |
| Company logo | PNG or SVG, transparent background, darker opaque pixels. Source: `synap/docs/devdocs/logo/light.svg` (Synap brand assets; Anish to export a 512×512 PNG). The app icon in Make is set separately and must be a 512×512 PNG. |
| Support contact: name and email | Maximem Support, support@maximem.ai (confirmed by Gaurav, 16 Dec) |
| Test scenarios | Links to Scenario A and the trigger scenario |
| Scenario with an API error | Link to Scenario B |
| API documentation link | https://docs.maximem.ai/http-api/overview |
| Software homepage | https://maximem.ai |
| Categories | AI (subcategory: the closest AI tools / AI agents option offered), Productivity (subcategory: the closest option offered). Make lists the subcategories in the form. |
| Rights and compliance | Both declarations. **Owner: Anish, with Gaurav's OK** before ticking. |

Help page to link in the app's description or docs: https://docs.maximem.ai/integrations/nocode/make.

## 4. Before clicking "Submit for review"

- [ ] Custom IML functions are enabled for the organization (Make support ticket), and the app works with them.
- [ ] `./push.sh check` prints "All sections match git." (no unpulled web-editor edits).
- [ ] `node --test integrations/synap-make/test/*.test.mjs` and `python3 scripts/integration_api/check_nocode_ops.py` pass.
- [ ] Scenario A, the trigger scenario and Scenario B have runs from the last 7 days.
- [ ] The run logs contain only the synthetic values above, and no API key (Make shows the authorization header sanitised).
- [ ] Disposable test modules or components are removed from the app.
- [ ] Gaurav has OK'd the rights declarations.
- [ ] The review checklist on the right of the form says **Ready to submit**.

After submitting, track status under **Review history**. Make emails required changes; fix them in git, `./push.sh push`, re-run both scenarios, and resubmit.
