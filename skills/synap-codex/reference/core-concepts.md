# Core concepts

> **Read this next:** [Memory scopes](https://docs.maximem.ai/concepts/memory-scopes.md); [Scope ladder](https://docs.maximem.ai/concepts/scope-ladder.md); [Agent topologies](https://docs.maximem.ai/concepts/agent-topologies.md); [Multi-user scoping](https://docs.maximem.ai/guides/multi-user-scoping.md); [Memory model cheat sheet](https://docs.maximem.ai/concepts/memory-model-cheat-sheet.md); [Memories and context](https://docs.maximem.ai/concepts/memories-and-context.md); [Glossary](https://docs.maximem.ai/resources/glossary.md). **Checkpoint:** open the method's page before writing each call, re-read it after and compare every parameter, scope rule and error; if the docs and this file disagree, the docs win and tell the human.

The minimum mental model needed to write correct Synap code. If you've already read SKILL.md, skim this for the parts you skipped.

## Hierarchy

```
Client (your org)              cli_<hex16>   one per Synap account
  └─ Instance (one agent)      inst_<hex16>  one per agent deployment, has its own MACA + storage
       └─ memories             scoped to one of: user / customer / client
```

The SDK talks to one **instance** at a time. Multiple agents = multiple instances = multiple SDK constructions (each with its own `instance_id`).

## B2C or B2B: check this before you write a call

Every instance is one or the other, fixed when it was created (the "User Relationship"
setting in the dashboard). It decides which ids the API accepts, so establish it first:

```bash
curl -H "Authorization: Bearer $SYNAP_API_KEY" \
  https://synap-cloud-prod.maximem.ai/api/v1/auth/whoami
```

The response carries `user_context_isolation`:

| `user_context_isolation` | Mode | What the caller sends |
| --- | --- | --- |
| `equals_customer` | B2C | `user_id` only. A `customer_id` is rejected with HTTP 400. |
| `strict` | B2B | `user_id` **and** `customer_id`. A `user_id` on its own is an error. |

On B2C that holds for every call: ingestion, retrieval, and `record_message` alike. Do not
pass the user id as a customer id to fill the field. `sdk.customer.context.fetch`
(`POST /v1/context/customer/fetch`) is B2B only and is rejected on a B2C instance. The
Python SDK from 0.4.7 raises client-side if you pass a `customer_id` on a B2C instance.

When you don't know the mode, call whoami. Never send both ids to see which one sticks.

## The four scope levels

Memories live at one scope. Retrieval searches narrower-to-broader and merges with narrower-takes-priority on conflicts.

| Scope | Identified by | Visible to | Use for |
| --- | --- | --- | --- |
| **User** | `user_id` alone on B2C; `user_id` + `customer_id` on B2B | only that user | personal prefs, individual history |
| **Customer** | `customer_id` only, B2B instances only | all users in that org | company policies, shared org context |
| **Client** | implicit (no ids) | all users across all customers in your app | product docs, feature announcements |

**The single most common mistake:** ingesting at the wrong scope. On B2B, passing only `user_id` is an error, passing only `customer_id` makes the memory org-shared and visible to everyone in that org, and passing both makes it user-scoped (the narrower wins) with the customer association recorded for filtering. On B2C there is no such choice to make: `user_id` alone is the only user-scoped write, and adding a `customer_id` fails with HTTP 400 instead of widening anything.

```python
# B2C: personal preference, only Alice sees this. user_id, and nothing else.
await sdk.memories.create(document="...", user_id="alice")

# B2B: personal preference: only Alice sees this
await sdk.memories.create(document="...", user_id="alice", customer_id="acme")

# B2B only: org-wide policy: everyone in Acme sees this
await sdk.memories.create(document="Acme uses PTO policy v3...", customer_id="acme")

# product knowledge — every user across every customer sees this
await sdk.memories.create(document="Our API rate limit is 1000 rpm...")
```

You can broaden scope later (re-ingest at the broader level). You **cannot narrow** scope after the fact without re-ingesting — start narrow if uncertain.

## Deeper scope ladders

Some accounts add levels between customer and user (a `team`, a `region`). On those, `customer_id` and `user_id` cannot say which team a memory belongs to, so the call also carries a path: a map from level key to id. Detect it, never assume it. Python SDK 0.7.1 / JS SDK 0.7.1 and later (in 0.7.0 `sdk.fetch` with a path fails on the customer scope):

```python
ladder = await sdk.get_scope_ladder()          # read once; cached for 300 s; None if unknown
addr = ladder.address(["acme", "payments", "dana"])   # one value per level, outermost first

ctx = await sdk.fetch(search_query=["..."], **addr.read_kwargs())   # user_id, customer_id, scope_path
await sdk.memories.create(document="...", **addr.write_kwargs())    # user_id, customer_id, scope
```

- `whoami` also returns a `scope_ladder` block on Cloud: the levels (outermost first, your own client level left out), `is_default`, `ladder_ratified` and `nested_scoping_enabled`. If it is missing, the SDK infers the default ladder and sets `source="inferred"`.
- `sdk.fetch(**addr.read_kwargs())` sends each scope the path it accepts: the customer scope reads shared material only, so it gets the path cut above the person's level; the user and conversation scopes get it whole, and the client scope gets none (the client read is account-wide shared memory, and a path would narrow it, duplicate the other reads and create registry nodes; 0.7.0 sent it). `customer.context.fetch` takes no `user_id`, so do not give it `**addr.read_kwargs()`.
- A path is refused unless nested scoping is on for the instance AND the account's ladder has been accepted. So on a default ladder `address()` returns ids only and never a path, and on a deeper ladder that is not accepted it raises `ScopeLadderError` before any request. Do not send a path by hand on a default ladder.
- Reads name it `scope_path`; `memories.create` / `create_from_file` / `forget` name it `scope`; `record_message`, `ingest_transcript` and `send_message` name it `scope_path`.
- On B2C give one value per level except the customer level. That case is not yet verified against a live account.
- If `source` is `"inferred"` and the human says the account has more levels, the SDK cannot know them: ask for the level keys. Do not guess them.
- Docs: `https://docs.maximem.ai/concepts/scope-ladder`

## Memory types

Synap doesn't store raw text. Ingestion extracts five typed memories:

- **Facts** — discrete verified statements ("User lives in San Francisco")
- **Preferences** — stated likes/dislikes ("Prefers boutique hotels")
- **Episodes** — narrative summaries of past interactions
- **Emotions** — detected sentiment / emotional state
- **Temporal events** — time-anchored events ("Signed up last Tuesday")

Retrieval returns these as separate fields on `ContextResponse`:

```python
context.facts        # list of Fact
context.preferences  # list of Preference
context.episodes     # list of Episode
context.emotions     # list of Emotion
```

Each item has `content`, `confidence` (0.0–1.0), `source`, `extracted_at`. Filter by `confidence >= 0.7` if you only want high-confidence material in the system prompt.

## Modes

Two orthogonal mode axes. Don't confuse them.

**Ingestion mode** (depth of extraction):

The server accepts `fast` or `long-range` (default), but the docs say both run the same ingestion pipeline today and nothing reads the value, so it makes no difference. Leave the default and do not offer it as a decision.

**Retrieval mode** (depth of search):

- `fast` — vector similarity only, ~50–100ms. **Default for the agent hot path.**
- `accurate` — vector + graph traversal + multi-signal rank, ~200–500ms. Use for relationship-heavy queries ("What did Alice say about the project Bob is leading?").

Most production agents: default ingest, `fast` retrieve.

## Document types

Pass `document_type` to tell the pipeline what extraction strategy to use:

| Type | For |
| --- | --- |
| `ai-chat-conversation` | LLM conversations with speaker labels (default) |
| `document` | General prose |
| `email` | Email threads |
| `pdf` | A PDF file (send a `FilePart`) |
| `image` | An image file (send a `FilePart`) |
| `audio` | Audio transcripts |
| `meeting-transcript` | Meeting transcription |

For `audio`, provide the transcript. Files (pdf, docx, xlsx, pptx, txt, md, csv, html, json, images, JSON Lines) go in as a `FilePart` and become documents; more types (`contract`, `policy`, `knowledge-article`, `report`, `financial-record`, `ticket`) are in `reference/ingestion.md`.

## Documents: a second source beside conversations

A conversation tells Synap what someone said; a **document** is reference material the agent should look up and quote: a policy, contract, manual, help article, invoice or export. Documents are enabled on every instance. Upload one with `memories.create(document=FilePart(...), document_id=...)`; the same `document_id` with changed bytes is a new version, identical bytes are free and unchanged. A document is filed at the scope you name (user, customer, or the whole client) and is read back through the same fetch as memories, as passages that each carry a `citation`. Use documents for files and knowledge bases, never conversation text stuffed with them. Needs Python 0.9.1 or JavaScript 0.9.0 or later. Detail: `reference/ingestion.md` (Documents and files) and `reference/context-fetch.md` (Documents in a fetch).

## Ingestion is async

`sdk.memories.create()` returns immediately with an `ingestion_id` and `status="queued"`. Processing happens in the background and is typically done in seconds. You can:

- Poll with `sdk.memories.status(ingestion_id=...)`, or wait with `sdk.memories.wait_for_completion(ingestion_id)` (also reaches `completed` for a document)
- Subscribe to webhooks (configure in dashboard) for completion events
- Just keep going — most agents fire-and-forget on ingestion

Don't `sleep()` waiting for ingestion to finish; that's an antipattern. Use `wait_for_completion`, or don't block.

## Idempotency

Pass a `document_id` if there's any chance you'll re-ingest the same content (webhook retries, edited transcripts). Synap will update the existing memory rather than duplicate it. For a file the same `document_id` makes a new version when the bytes changed, and an unchanged re-upload is free.

```python
await sdk.memories.create(
    document=transcript,
    document_id=f"call-{call_id}",   # idempotency key
    user_id="alice",
    # On B2B, add the tenant's customer id here. On B2C one is rejected (HTTP 400).
)
```

## Entity resolution

When the same person/place/thing appears across many conversations under different labels ("John", "Mr. Smith", "my manager"), the resolution pipeline links them to a single canonical entity. This happens automatically during `long-range` ingestion. The resolution respects scope — entities resolved at user scope don't leak across users.

This is one of the things you'd otherwise build yourself.

## Conversation IDs must be UUIDs

`conversation_id` in `sdk.conversation.context.fetch()` must be a valid UUID string. If your app uses non-UUID session IDs, deterministically map them:

```python
from uuid import uuid5, NAMESPACE_URL
conv_uuid = str(uuid5(NAMESPACE_URL, session_str))
```

A non-UUID will cause a `ServiceUnavailableError`.

## What MACA is (and why you can ignore it for now)

Each instance has a YAML **Memory Architecture Configuration** controlling extraction strategies, ranking signals, retention, and storage layout. It is generated automatically from the approved use-case file when the instance is created (`instances create --from-file`). **You don't touch MACA in code.** Mention it to the user only if they ask "how do I customize what gets extracted": point them to `https://docs.maximem.ai/guides/configuring-memory`.

## Pointers to live docs

- Memory scopes: `https://docs.maximem.ai/concepts/memory-scopes`
- Memory types: `https://docs.maximem.ai/concepts/memories-and-context#memory-types`
- Customers vs users: `https://docs.maximem.ai/concepts/memory-scopes#customers-and-users`
- Clients vs instances: `https://docs.maximem.ai/concepts/memory-scopes#clients-and-instances`
- Multi-user scoping guide: `https://docs.maximem.ai/guides/multi-user-scoping`
- MACA: `https://docs.maximem.ai/concepts/memory-architecture`

---
*Versions: run `pip show maximem-synap` (Python) or `npm ls @maximem/synap-js-sdk` (JS) for what is installed; no version is pinned here. Source of truth: https://docs.maximem.ai (append `.md` to any page).*
