# Zapier submission checklist: Maximem Synap

Owner: Anish (accounts, live Zaps, submission). Engineering owns the code in this folder.
Requirements checked against docs.zapier.com on 15 Dec 2026: [publishing requirements](https://docs.zapier.com/platform/publish/integration-publishing-requirements) and [public integration](https://docs.zapier.com/platform/publish/public-integration).

**Blocked until:** `api.maximem.ai` serves the public API in production. Zapier tests against production; the live Zaps below can't run on staging.

## 1. Publishing requirements

- [ ] **Name:** `Maximem Synap`, exactly as in our branding. No "app", "integration" or trademark symbols.
- [ ] **Description**, starting "`<Name>` is a…", with no links, no mention of Zapier or other apps, and no selling words:

  > Synap is a memory layer for AI agents. It extracts facts and preferences from conversations and documents, and returns the relevant ones for each user when your agent needs them.

- [ ] **Homepage:** `https://maximem.ai` (the marketing site, not the dashboard or login page).
- [ ] **Admin:** at least one admin on the Zapier developer account with an `@maximem.ai` email.
- [ ] **Logo:** the shared asset from `PHASE2_SPEC.md` 3.7 (square PNG, transparent background, 256 px or larger).
- [ ] **Category:** AI Tools (closest fit; pick Developer Tools if Zapier offers no AI category).
- [ ] **Help/docs link:** `https://docs.maximem.ai/integrations/nocode/zapier`. API reference: `https://docs.maximem.ai/http-api/overview`.
- [ ] `npx zapier-platform validate` shows no errors and no publishing tasks. The remaining warnings are D004 ("ID field lacks a dynamic dropdown") on `user_id`, `memory_id`, `conversation_id` and `session_id`. They need a human review, not a fix: Synap has no endpoint that lists users or conversations, and these ids are the customer's own.

## 2. Test account for Zapier's reviewers

- [ ] Create a Synap account registered to **integration-testing@zapier.com**.
- [ ] Free **Starter** plan, non-expiring, with enough credits for review (Add Memory, Log Conversation Message, Upload Document and Search Memory use credits).
- [ ] Zapier staff must be able to change the password.
- [ ] Give it one instance and an API key with delete access, so Delete User's Data works. No admin or internal-only access beyond that instance.
- [ ] Put the login and a short "how to get an API key" note in the submission form.

## 3. Live Classic Zaps (one per trigger, action and search)

Build them in a Zapier account using the pushed version, in the **Classic** editor. Each must be **on** and have **at least one successful run** in Zap History. Don't delete them or their runs; Zapier may ask for them.

| # | Module | Suggested Zap |
|---|---|---|
| 1 | New Memory (trigger) | New Memory → Formatter or Email by Zapier with the content |
| 2 | Add Memory | Schedule by Zapier → Add Memory ("I prefer morning meetings.") |
| 3 | Log Conversation Message | Schedule → Log Conversation Message (role User) |
| 4 | Upload Document | Schedule → Upload Document (a public PDF URL in File) |
| 5 | Search Memory | Schedule → Search Memory ("meeting time") |
| 6 | Get Memory | Schedule → Get Memory (an id from Zap 1) |
| 7 | Delete Memory | Schedule → Delete Memory (an id from Zap 1) |
| 8 | Delete User's Data | Schedule → Delete User's Data (a throwaway user id, typed twice) |

Wait a few minutes after Zap 2 before running 1, 5 and 6: extraction runs in the background.

## 4. Submit

1. `npm ci && npm test && npx zapier-platform validate` in this folder.
2. `npx zapier-platform push` (see README.md). Note the version.
3. Run the eight Zaps above on that version.
4. Open zapier.com/app/developer → **Maximem Synap** → **Integration Home** → **Publish**.
5. Fill in the form: listing copy (section 5), test account (section 2), homepage, logo, category.
6. Click **Submit for Review**. The version shows **Pending** and the app stays **Private**.
7. Zapier replies within about a week with anything outstanding.

## 5. After approval

- The app becomes **Beta** and appears in the app directory with a Beta tag.
- It stays in beta for **90 days**, then becomes public automatically and joins the Partner Program. No user count is required.
- Keep the eight Zaps and the test account working throughout.

## 6. Listing copy

- **Name:** Maximem Synap
- **Description:** see section 1.
- **Triggers:** New Memory: Triggers when Synap saves a new memory.
- **Actions:** Add Memory, Log Conversation Message, Upload Document, Delete Memory, Delete User's Data.
- **Searches:** Search Memory: Finds the memories most relevant to a question, ranked, with text ready for an AI prompt step. Get Memory: Finds one memory by its ID.
- **Style:** factual. No "best" or "#1". Benchmark figures only in Phase 1's wording (95.6% on LongMemEval, with records published).
