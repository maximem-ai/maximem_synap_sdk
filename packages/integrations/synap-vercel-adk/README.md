# @maximem/synap-vercel-adk

Maximem Synap memory for the [Vercel AI SDK](https://ai-sdk.dev) 7. Synap stores what your users tell your agent and gives it back on later turns, per user, across sessions.

Two pieces, which work together or alone:

- **`memory.model(m)`** wraps any AI SDK model. Before each call it recalls relevant memories for the user and adds them to the prompt; after the call it saves the new turn in the background.
- **`memory.tools()`** gives the model `synap_search` and `synap_store`, so it can look things up and save facts on purpose.

```bash
pnpm add @maximem/synap-vercel-adk
# or: npm install @maximem/synap-vercel-adk
```

Requires `ai` 7 or later and Node.js 22 or later (the AI SDK 7 minimum). Get an API key from the [Synap dashboard](https://synap.maximem.ai). On AI SDK 4, stay on `0.x`; see [MIGRATING.md](./MIGRATING.md).

## Quick start

```ts
import { ToolLoopAgent } from 'ai';
import { openai } from '@ai-sdk/openai';
import { synapMemory } from '@maximem/synap-vercel-adk';

const memory = synapMemory({
  apiKey: process.env.SYNAP_API_KEY,
  userId: 'user_123',
});

const agent = new ToolLoopAgent({
  model: memory.model(openai('gpt-5.1')), // recalls before each call, saves after
  tools: memory.tools(), // synap_search, synap_store
});

await agent.generate({ prompt: 'Remember that my favorite editor is Neovim' });
```

It works the same with `generateText` and `streamText`:

```ts
import { streamText } from 'ai';

const result = streamText({
  model: memory.model(openai('gpt-5.1')),
  prompt: 'Which editor do I use?',
});
```

**Credits:** each saved turn uses Synap credits. Set `autoSave: false` to save only through the `synap_store` tool.

**What leaves your server:** the conversation text (the user's message and the model's reply, plus what the tools store or search for) is sent to Synap Cloud. See [Security & Trust](https://docs.maximem.ai/resources/security-trust).

## How it behaves

| | |
|---|---|
| Recall | Before each model call, within 1.5 s (`recallTimeoutMs`). On a timeout or an error, the call goes ahead without Synap context and one line is logged. |
| Save | After the model answers: the new user message and the reply, in the background. A save never delays the reply and never throws into your code. |
| Errors | Synap being slow or down never fails a model call. The tools report errors to the model as tool errors: `synap_search` returns `available: false`, `synap_store` raises. |
| Runtime | HTTP only by default, so it runs on Node.js serverless and Vercel Edge. No gRPC is loaded unless you turn on streaming anticipation. |
| API key | From `apiKey` or the `SYNAP_API_KEY` env var. Never logged. |

## Users and customers

Synap has two ids: `userId` (the person) and `customerId` (the company they belong to). Which ones you need depends on your Synap account:

- **Individual-user account** (`user_context_isolation: equals_customer`): send `userId` only. A configured `customerId` is dropped, with one warning.
- **Company account** (`strict`): `customerId` is required. Without one, the first call fails with a `SynapConfigError` that says to set `customerId`. Call `await memory.ready()` at startup to find out sooner.

The account's mode is read once per process, on first use.

`userId` is required. Creating one `synapMemory()` per request is cheap, or override per call:

```ts
await generateText({
  model: memory.model(openai('gpt-5.1')),
  prompt,
  providerOptions: {
    synap: { userId: 'slack:U123', customerId: 'acme', conversationId: 'thread-42' },
  },
});
```

`providerOptions.synap` also takes `recall: false` and `save: false` for one call. Namespace ids that come from different channels yourself (`slack:U123`, `telegram:42`) so they cannot collide.

**Conversations.** Turns are saved to a conversation. Without a `conversationId`, each user gets one per `synapMemory()` instance. Pass `conversationId` (in the config, in `memory.model(m, { conversationId })` or per call) to keep threads apart. With a named conversation, once Synap has compacted it, the model sees Synap's compaction in place of the earlier turns you resend.

## Options

```ts
synapMemory({
  apiKey,                 // or SYNAP_API_KEY
  userId,                 // required
  customerId,             // company accounts only
  conversationId,         // default: one per user per instance
  autoRecall: true,       // recall before each call
  autoSave: true,         // save each turn after the call
  recallTimeoutMs: 1500,
  maxContextResults: 10,
  enableForget: false,    // adds a synap_forget tool, which deletes memories
  waitUntil,              // e.g. waitUntil from '@vercel/functions'
  baseUrl,                // or SYNAP_BASE_URL
});

memory.model(model, { save: false });    // recall only, for this model
memory.model(model, { recall: false });  // save only
memory.tools({ userId: 'other-user' });  // tools acting for another user
await memory.flush();                    // wait for pending saves
```

**Serverless.** Saves run after the response. On platforms that freeze a function once it returns, pass `waitUntil` (Vercel: `import { waitUntil } from '@vercel/functions'`), or `await memory.flush()` before returning.

## Tools

| Tool | What it does | Default |
|---|---|---|
| `synap_search` | Searches the user's memory for a query and returns the matches as text. | on |
| `synap_store` | Saves a fact, preference or note for the user. | on |
| `synap_forget` | Forgets the memories matching a description. | off: set `enableForget: true` |

## Streaming anticipation (optional, Node.js only)

With streaming anticipation, the first call opens a gRPC stream to Synap. Turns, tool calls and reasoning go on it, and Synap pushes context it expects the next call to need, so recall can answer from memory with no round trip. It needs a long-lived Node.js process.

```ts
import { synapMemory } from '@maximem/synap-vercel-adk';
import { synapAnticipation } from '@maximem/synap-vercel-adk/anticipation';

const memory = synapMemory({ apiKey, userId, anticipation: synapAnticipation() });
// ...
await memory.close(); // on shutdown
```

`@grpc/grpc-js` is loaded only from this entry point, on the first call. When the stream cannot open, everything falls back to HTTP.

## Lower-level API

`createSynapMiddleware()` returns the `LanguageModelV4Middleware` that `memory.model()` uses, for `wrapLanguageModel` directly. `createSynapTools()`, `fetchContext()`, `recordTurn()`, `fetchShortTermContext()` and the prompt helpers are exported too.

## Results

Synap scores 95.6% on LongMemEval, with all 500 per-question records published. See [the benchmark write-up](https://www.maximem.ai/blog/synap-benchmark-results).

## Links

- [Docs: Vercel AI SDK integration](https://docs.maximem.ai/integrations/vercel-ai-sdk)
- [Maximem Synap](https://www.maximem.ai/synap)
- [Migrating from 0.x](./MIGRATING.md)

## License

MIT
