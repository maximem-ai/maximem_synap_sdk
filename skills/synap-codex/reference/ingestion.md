# Ingestion — `sdk.memories.create()` and friends

> **Read this next:** [Ingestion (SDK)](https://docs.maximem.ai/sdk/ingestion.md); [How ingestion works](https://docs.maximem.ai/concepts/how-ingestion-works.md); [memories.create](https://docs.maximem.ai/sdk-reference/memories/create.md); [batch-create](https://docs.maximem.ai/sdk-reference/memories/batch-create.md); [create-from-file](https://docs.maximem.ai/sdk-reference/memories/create-from-file.md); [status](https://docs.maximem.ai/sdk-reference/memories/status.md); [wait-for-completion](https://docs.maximem.ai/sdk-reference/memories/wait-for-completion.md); [Documents](https://docs.maximem.ai/concepts/documents.md); [Files](https://docs.maximem.ai/capture/files.md); [Import memory records](https://docs.maximem.ai/guides/import-memory-records.md); [record-message](https://docs.maximem.ai/sdk-reference/conversation/record-message.md); [record-messages-batch](https://docs.maximem.ai/sdk-reference/conversation/record-messages-batch.md); [ingest-transcript](https://docs.maximem.ai/sdk-reference/conversation/ingest-transcript.md); [Errors](https://docs.maximem.ai/sdk-reference/errors.md). **Checkpoint:** open the method's page before writing each call, re-read it after and compare every parameter, scope rule and error; if the docs and this file disagree, the docs win and tell the human.

The write side. Use this when no integration package fits, or when you need a primitive the integration doesn't expose.

## The single most common call

```python
response = await sdk.memories.create(
    document="User: I'm vegetarian.\nAssistant: Got it.",
    document_type="ai-chat-conversation",
    user_id="alice",
    customer_id="acme",          # B2B only: required there, rejected on B2C
    mode="long-range",           # "fast" or "long-range"
    metadata={"session_id": "..."},  # opaque, not indexed
)
print(response.ingestion_id)     # uuid
print(response.status)           # always "queued" initially
```

Returns immediately. Processing happens in the background.

## Parameters

| Param | Type | Notes |
| --- | --- | --- |
| `document` | `str`, or a list of strings and parts | Required. Raw content. For chat, include speaker labels. A list may hold images; see below. |
| `document_type` | `str` | Default `"ai-chat-conversation"`. Drives extraction strategy. See list below. |
| `user_id` | `str` | Required for user-scoped memories, in both modes. |
| `customer_id` | `str` | **B2B only.** Required on B2B for user-scoped and customer-scoped memories. On B2C it is rejected with HTTP 400. |
| `mode` | `str` | `"long-range"` (default) or `"fast"`. |
| `document_id` | `str` | Idempotency key. Same id → updates, doesn't duplicate. For a file it names the document: a repeat with changed bytes is a new version (see Documents and files). |
| `document_created_at` | `datetime` | Original creation time. Improves temporal reasoning during retrieval. |
| `metadata` | `dict` | Stored but not indexed. Use for your bookkeeping. |

Which ids you send is not a judgement call, the instance settles it. B2C (`user_context_isolation = "equals_customer"`) takes `user_id` alone and rejects a `customer_id` with HTTP 400; B2B (`strict`) requires `customer_id` and errors on a `user_id` sent by itself. When in doubt, call `GET /api/v1/auth/whoami` and read `user_context_isolation`. Do not pass both to cover yourself, and never reuse the user id as the customer id.

**Deeper ladders.** If the account has levels between customer and user, a write also names the level with a path: `scope=` on `memories.create` / `create_from_file` / `forget`, `scope_path=` on `record_message`, `ingest_transcript` and `send_message`. Python SDK 0.7.0 / JS SDK 0.7.0 build it: `addr = (await sdk.get_scope_ladder()).address([customer, team, user])`, then `sdk.memories.create(document=..., **addr.write_kwargs())`. On a default ladder send ids only; the server refuses a path unless nested scoping is on and the ladder has been accepted. See `reference/core-concepts.md` (Deeper scope ladders).

## Document types

| Type | Optimized for |
| --- | --- |
| `ai-chat-conversation` | Multi-turn LLM convos, speaker turns, intent + preference detection |
| `document` | Generic prose, paragraph chunking |
| `email` | Sender/recipient extraction, action items, thread context |
| `pdf` | Section-aware chunking. Send the file itself as a `FilePart` (see Documents and files) |
| `image` | Send the image as a `FilePart`; Synap reads it |
| `audio` | Pass transcript, not raw audio |
| `meeting-transcript` | Multi-speaker extraction, action items, decisions |

For audio, transcribe upstream and pass the transcript. Files, including images, go in as `FilePart` (next sections). Other document types for files (`contract`, `policy`, `knowledge-article`, `report`, `financial-record`, `ticket`) are in Documents and files.

## Images in conversations

An image shared in a conversation can go in as it is. Put a `FilePart` where it sits; Synap reads it and stores a description in its place.

```python
from maximem_synap import FilePart

response = await sdk.memories.create(
    document=["User: here's the receipt", FilePart(path="receipt.png")],
    user_id="alice",
)
response.attachments   # one per file: filename, media_type, status ("read" | "failed"), error

# The same list works as `content` here:
await sdk.conversation.record_message(conversation_id=cid, role="user",
    content=["here's the receipt", FilePart(path="receipt.png")], user_id="alice")
await sdk.instance.send_message(content=["here's the receipt", FilePart(data=png_bytes,
    filename="receipt.png")], conversation_id=cid, user_id="alice")
```

JS: `filePart({ path | data | url })` and `textPart(text)` from `@maximem/synap-js-sdk`.

- `FilePart` takes exactly one of `data`, `path` or `url`. The SDK fetches a `url`; the server never does.
- In a conversation list, images only (png, jpeg, webp), up to 10 per call, 10 MB each. Other files are documents: see Documents and files. `create_from_file` is deprecated; use `memories.create` with a `FilePart`.
- A list of text only is joined with `"\n"` and sent as that string, byte for byte.
- `send_message` caps the images in one event at 2.5 MB (the stream message limit is 4 MB). Use `record_message` or `memories.create` for larger ones.
- `objective=` (optional) on `memories.create`: `"conversation"`, `"bootstrap"`, `"knowledge-base"`, `"record"`, `"profile"` or free text. Stored only; nothing acts on it yet.
- Needs an SDK and server with file parts. An older server makes `memories.create` raise `InvalidInputError` asking to upgrade the server.

## Documents and files

Documents are enabled on every instance. When the app has files, URLs, manuals, contracts, policies, help articles or a knowledge base, send them as documents so Synap keeps the original, makes the text searchable and returns passages with a citation. Do not paste their text into conversations or memories: it is chunked as chat, loses its source, and cannot be versioned. Needs Python `maximem-synap` 0.9.1 or later, or JavaScript `@maximem/synap-js-sdk` 0.9.0 or later; check the installed version first. Read the key from `SYNAP_API_KEY`; never ask the human to paste it, and never upload a file that holds secrets or credentials.

- **Upload.** `memories.create(document=FilePart(path=...), document_id=..., document_type=...)` plus the scope ids the instance needs (`user_id` on B2C; `customer_id`, with `user_id` for one person, on B2B; none at all files it for the whole client). A `FilePart` takes one of `path`, `data` (bytes, with a `filename` that has the right extension) or `url` (the SDK fetches it; Synap never does). TypeScript: `filePart({ path | data | url })`. `document_type` is optional (Synap detects it); useful values are `contract`, `policy`, `knowledge-article`, `report`, `financial-record`, `ticket`. Text you pass as a string (not a file) with no `document_type` is a conversation, so non-chat text always needs one.
- **Formats.** pdf, docx, xlsx, pptx, txt, md, csv, html, json, png, jpeg, webp, caption files (vtt, srt, read as a call transcript) and JSON Lines. 10 MB per file, 10 files per call; use `memories.batch_create` for many.
- **Ids and versions.** Pass a `document_id` for anything that will change, and use one stable `document_id` per document, never a new id per upload. The same `document_id` with changed bytes is a new version (the old one stays current until the new one is searchable); identical bytes are `unchanged` and free. Without a `document_id` the content is the identity, so an edited file becomes a separate document. Send `document_created_at` for backfills. A document stored before an improvement to reading keeps its old sections, passages and citation pages: to refresh it send a new version with the same `document_id` and changed content (identical bytes, or a changed file with identical text, reprocess nothing), or ask support for a reprocess.
- **Conversations as files.** An email, support conversation, or call or meeting transcript sent as a file is also searchable as passages with citations, next to the memories extracted from it (files ingested from now on).
- **JSON Lines.** `.jsonl` or `.ndjson`, one record per line, becomes one document per line (text from `content`, `text`, `body`, `markdown` or `page_content`; id from `id` and similar). A bad line refuses the whole file with 415 and stores nothing; over 1,000 records in a request is 413. Keep the extension in TypeScript. `result.attachments` has one entry per document.
- **Progress.** The call returns at once with an `ingestion_id` and `processing_stage` (`accepted`, `searchable`, `processed`, `failed`). Call `await sdk.memories.wait_for_completion(ingestion_id)` (default 2 s polls, 300 s; Python raises `TimeoutError`, JavaScript returns the last status) or `memories.status`, which now reaches `completed` for a document. `searchable` means it can already be fetched; `documents.get` shows `processing_stage`. No sleep loops.
- **Errors.** 415 `UnsupportedFormatError` (unknown format or bad JSON Lines line), 413 `FileTooLargeError`, 402 `InsufficientCreditsForDocumentError` (Python; `estimate_credits` and `balance_credits` on it; a subclass of `InsufficientCreditsError`, which is what JavaScript catches; nothing was stored), and a trial account refused with `RateLimitError`. Catch these, tell the human what happened (402: top up credits or enable overages), never retry in a loop.
- **Credits.** Documents cost credits (parsing per page, extraction, storage above the plan allowance); an unchanged re-upload is free. Rates are on the pricing page; do not copy numbers into code or reports.
- **Not here.** Do not also send a document's text as a conversation turn. To import memories you already qualified, use `document_type="memory-record"` (`https://docs.maximem.ai/guides/import-memory-records.md`).

```python
import os
from maximem_synap import FilePart, MaximemSynapSDK, InsufficientCreditsForDocumentError

sdk = MaximemSynapSDK()            # reads SYNAP_API_KEY from the environment
await sdk.initialize()
try:
    result = await sdk.memories.create(
        document=FilePart(path="policies/refunds.pdf"),
        document_id="refund-policy", document_type="policy",
        customer_id="acme",        # B2B; on B2C pass user_id instead
    )
except InsufficientCreditsForDocumentError as e:
    print(f"needs {e.estimate_credits} credits, balance {e.balance_credits}")  # tell the human
else:
    final = await sdk.memories.wait_for_completion(result.ingestion_id)
    print(result.document_key, result.version, final.status)
```

```typescript
import { SynapClient, filePart } from "@maximem/synap-js-sdk";

const sdk = new SynapClient();     // reads SYNAP_API_KEY from the environment
await sdk.initialize();
const result = await sdk.memories.create({
  document: filePart({ path: "policies/refunds.pdf" }),
  document_id: "refund-policy", document_type: "policy",
  customer_id: "acme",             // B2B; on B2C pass user_id instead
});
const final = await sdk.memories.wait_for_completion(result.ingestion_id);
console.log(result.document_key, result.version, final.status);
```

Reading them back, with citations: `context-fetch.md` (Documents in a fetch). Runnable shapes: `examples/documents-minimal.py` and `.ts`.

## Speaker labels matter

For `ai-chat-conversation`, **always** prefix turns with speaker labels (`User:`, `Assistant:`, or actual names). The pipeline uses these to attribute preferences to the right participant. Without them, "I prefer X" gets ambiguously attributed.

```python
# good
document = """User: I prefer concise answers.
Assistant: Understood, I'll keep responses tight."""

# bad
document = """I prefer concise answers.
Understood, I'll keep responses tight."""
```

## Modes

The server accepts `long-range` (default) or `fast`, but per the docs both run the same pipeline today and nothing downstream reads the value, so the choice does not change what is extracted or how fast. Do not choose by workload and do not offer it as a decision (`https://docs.maximem.ai/concepts/retrieval-modes.md`). The retrieval `mode` (`fast` or `accurate`) does change results. 

## Batch ingestion

For backfills, migrations, or bulk imports:

```python
from maximem_synap import CreateMemoryRequest

documents = [
    CreateMemoryRequest(
        document="...",
        document_type="ai-chat-conversation",
        user_id="alice",          # B2C shape; on B2B add customer_id="acme"
        mode="long-range",
    ),
    CreateMemoryRequest(
        document="Sprint planning notes...",
        document_type="meeting-transcript",
        customer_id="acme",       # customer scope: B2B instances only
        mode="fast",
    ),
]

batch = await sdk.memories.batch_create(documents=documents, fail_fast=False)
print(f"submitted={batch.total} ok={batch.succeeded} failed={batch.failed}")
```

`fail_fast=False` (default): bad documents are rejected individually; valid ones go through. `fail_fast=True`: any validation failure aborts the entire batch.

## Status polling (conversations and documents)

```python
status = await sdk.memories.status(ingestion_id=response.ingestion_id)
# status.status: queued | processing | completed | failed | partial_success
# status.memory_ids on completed
# status.error_message on failed
```

Don't busy-poll in your own loop. Use `wait_for_completion` when you need the result, or move on without waiting.

## Updating memories

```python
await sdk.memories.update(
    memory_id=memory_id,
    document="updated transcript...",
    merge_strategy="smart-merge",   # "replace" | "append" | "smart-merge"
    metadata={"reason": "new turns"},
)
```

- `replace` — drop and re-extract from new content.
- `append` — add to end; extractions only from appended part.
- `smart-merge` — dedup overlapping content, prefer newer for conflicts.

## Deletion

```python
await sdk.memories.delete(memory_id=memory_id)
```

**Permanent. Irreversible.** All extractions, entity associations, and graph edges derived from the memory are removed. There is no undelete.

## Best practices

- **Stable user/customer IDs.** Inconsistent IDs fragment a user's memory. Pick a deterministic identifier and stick to it.
- **Idempotency for retried sources.** Webhook-driven ingestion? Pass `document_id`.
- **Backfilled data needs `document_created_at`.** Otherwise temporal reasoning thinks everything happened today.
- **The ingestion `mode` makes no difference today**; leave the default.
- **Don't `sleep()` for ingestion to complete.** Use `wait_for_completion` (or `memories.status`) or fire-and-forget.

## Live doc

`https://docs.maximem.ai/sdk/ingestion`

---
*Versions: run `pip show maximem-synap` (Python) or `npm ls @maximem/synap-js-sdk` (JS) for what is installed; no version is pinned here. Source of truth: https://docs.maximem.ai (append `.md` to any page).*

> While a new instance is still building, writes get HTTP 409 `instance_not_ready`: retry later, see `sdk-setup.md`.
