# Migrating from 0.x to 1.0

`1.0` targets AI SDK 7 (`LanguageModelV4`). `0.x` targets AI SDK 4 (`LanguageModelV1`) and gets no new features.

**Staying on AI SDK 4?** Pin the old line: `npm install @maximem/synap-vercel-adk@^0.3`.

## Requirements

| | 0.x | 1.0 |
|---|---|---|
| `ai` | 3 or 4 | 7 or later |
| Node.js | 18 | 22 (the AI SDK 7 minimum) |
| Default transport | gRPC stream opened on the first call, REST as fallback | HTTP only; gRPC is opt-in |

## The API

| 0.x | 1.0 |
|---|---|
| `const synap = await createSynap({ apiKey })` | `const memory = synapMemory({ apiKey, userId })` (synchronous) |
| `synap.wrap(model, { userId, customerId, conversationId })` | `memory.model(model)`; ids go in `synapMemory({...})`, in `memory.model(model, { conversationId })`, or per call in `providerOptions.synap` |
| `wrap(model, { writeMemory: false })` | `memory.model(model, { save: false })` or `autoSave: false` |
| `wrap(model, { injectContext: false })` | `memory.model(model, { recall: false })` or `autoRecall: false` |
| no tools | `memory.tools()`: `synap_search`, `synap_store` (and `synap_forget` with `enableForget: true`) |
| `synap.listen()`, `autoListen`, `SYNAP_AUTO_LISTEN` | `synapMemory({ anticipation: synapAnticipation() })` from `@maximem/synap-vercel-adk/anticipation` |
| `synap.stopListening()` | `memory.close()` |
| `createSynapMiddleware(...)` returned `LanguageModelV1Middleware` | returns `LanguageModelV4Middleware` |
| `CredentialManager`, `StreamManager`, `AnticipationCache` exports | removed from the main entry; `StreamManager` and `AnticipationCache` are exported from `/anticipation` |
| bootstrap tokens and a credentials file | removed; pass `apiKey` or set `SYNAP_API_KEY` |

### Before

```ts
import { createSynap } from '@maximem/synap-vercel-adk';
import { generateText } from 'ai';

const synap = await createSynap({ apiKey: process.env.SYNAP_API_KEY! });

const { text } = await generateText({
  model: synap.wrap(anthropic('claude-sonnet-4-6'), { userId, conversationId }),
  messages,
});
```

### After

```ts
import { synapMemory } from '@maximem/synap-vercel-adk';
import { generateText } from 'ai';

const memory = synapMemory({ apiKey: process.env.SYNAP_API_KEY, userId, conversationId });

const { text } = await generateText({
  model: memory.model(anthropic('claude-sonnet-4-6')),
  messages,
});
```

## Behaviour changes

- **Recall is bounded.** Recall waits at most `recallTimeoutMs` (1.5 s by default), then the call goes ahead without Synap context. In 0.x a slow context fetch held the call up for as long as it took.
- **Saves run after the call, in the background.** In 0.x the user turn was written before the model was called. In 1.0 both turns are written after the reply, user first, and the reply is returned without waiting. On serverless, pass `waitUntil` or `await memory.flush()`.
- **A conversation is always named.** In 0.x, turns without a `conversationId` were written only when the gRPC stream was open. In 1.0, without a `conversationId`, each user gets one conversation per `synapMemory()` instance, so turns are always saved.
- **Identity follows your account's mode.** On an individual-user account a `customerId` is dropped with one warning. On a company account a missing `customerId` fails the first call with `SynapConfigError` (or `memory.ready()`). In 0.x both went to the server as given.
- **No gRPC by default.** Turns, tool calls and reasoning went on the gRPC stream by default in 0.x. In 1.0 they go over HTTP unless you pass `anticipation: synapAnticipation()`. Tool calls and reasoning are sent only on the stream, as before.
- **`userId` is required.** `synapMemory()` throws without one. In 0.x `wrap()` accepted any one of `userId`, `customerId` or `conversationId`.
