# OpenClaw identity spike

What the plugin can rely on to tell people apart, established by reading the
published `openclaw` package. Paths below are relative to the installed
package root (`node_modules/openclaw/`).

- **Version read:** `openclaw@2026.12.11` (npm `latest` on 15 Dec 2026). Engines: Node `>=24.16.0 <25 || >=26.1.0`.
- **Method:** source and type reading only. The package was installed with
  `--ignore-scripts` into a scratch directory with a temporary `HOME`. No
  gateway was run: the machine used has Node 22, below OpenClaw's engine floor,
  and the synthetic QA channel (`@openclaw/qa-channel`) is "source checkout
  only" (`docs/plugins/reference/qa-channel.md`). The live check is F-T3.
- Reference plugins read: `@openclaw/memory-lancedb@2026.12.12` (official) and
  `@honcho-ai/openclaw-honcho@1.8.0`.

## 1. `registerMemoryCapability`

- Signature: `registerMemoryCapability: (capability: MemoryPluginCapability) => void`
  (`dist/channel-core-Dl4fV63M.d.ts:66315`).
- `MemoryPluginCapability` (same file, `:41274`): all fields optional —
  `promptBuilder`, `flushPlanResolver`, `providerFlushPlanResolver`, `runtime`,
  `providerRuntime`, `publicArtifacts`, `recallToolNames`,
  `deterministicRecallToolName`, `supportsPrivateTranscriptRecall`.
- "A selected memory plugin may omit `capability.runtime`, including when it
  handles memory through its own hooks" (`docs/plugins/sdk-overview/memory-and-context.md:41`).
- `promptBuilder(params) => string[]`, where params carry `availableTools: Set<string>` (`d.ts:41058`).
- memory-lancedb registers `{ publicArtifacts, providerRuntime }` and its own
  tools and hooks (`@openclaw/memory-lancedb/dist/index.js:164`).

**Used:** `{ recallToolNames: ["memory_search"], promptBuilder }`. No
`providerRuntime`: its caller authority carries a session or an audience, never
a sender (section 4), so it cannot pick a Synap user without rebuilding identity
from session keys, which the docs forbid.

## 2. Hook context (`before_prompt_build`, `agent_end`)

Both hooks get `(event, ctx)` with `ctx: PluginHookAgentContext` (`d.ts:22889`).
Fields that matter:

| Field | Line | Meaning |
|---|---|---|
| `senderId` | `:22917` | "Sender identity for channel-originated runs when available" |
| `channel` | `:22911` | Channel/plugin id, e.g. `telegram`, `discord` |
| `messageProvider` | `:22909` | Provider surface; same value as `channel` on channel runs |
| `chatId` | `:22915` | Conversation target id (Telegram `chat_id`, Discord channel id) |
| `accountId` | `:22913` | Channel account when several are configured |
| `memoryAudience` | `:22897` | Host-resolved memory partition (section 4) |
| `trigger` | `:22918` | `user`, or a system trigger such as `cron`, `heartbeat`, `memory` |
| `channelContext.sender.id` | `:22946` | Same value as `senderId` |

- The builder drops every identity field when `trigger` is set and is not
  `user` (`dist/hook-agent-context-DcrT3PfJ.mjs:3`, `buildAgentHookContextIdentityFields`).
  Cron, heartbeat and memory-flush runs therefore have no sender.
- Docs: "`ctx.senderId` - channel-scoped sender ID (e.g. Feishu `open_id`,
  Discord user ID). Populated when the run originates from a user message with
  known sender metadata." and "absent for system-originated runs"
  (`docs/plugins/hooks/prompt-and-session.md:330`, `:375`).
- `before_prompt_build` event: `prompt`, `currentUserMessage` (the request
  before history projection), `messages` (`d.ts:25388`). Result fields include
  `prependContext` (`d.ts:25404`). Host default handler timeout 15 s
  (`docs/plugins/hooks/reference.md:96`).
- `agent_end` event: `messages`, `success`, `error`, `durationMs` (`d.ts:25312`).
  It is an observation hook; channel paths run it fire-and-forget, 30 s default
  timeout (`docs/plugins/hooks/prompt-and-session.md:409`).
- Honcho 1.8.0 reads the same field: `ctx.senderId`, with a prompt-parse
  fallback "only for OpenClaw < 2026.8" (`@honcho-ai/openclaw-honcho/dist/hooks/context.js:50`).

**Tool context** (`OpenClawPluginToolContextBase`, `d.ts:44782`) uses
different names for the same facts: `requesterSenderId` (`:44855`, "Trusted
sender id from inbound context"), `messageChannel` (`:44835`),
`nativeChannelId` (`:44853`), `agentAccountId` (`:44836`), `senderIsOwner`
(`:44861`), `memoryAudience` (`:44863`). Honcho maps them the same way
(`dist/session-name.js:89`).

### Is the sender id stable across sessions?

Yes, by construction: it is the channel's own user id (Telegram user id,
Discord user id, Slack member id), not anything OpenClaw mints. Sessions are
what change: `sessionId` is "regenerated on /new and /reset" (`d.ts:44796`, tool
context `sessionId` comment), and `sessionKey` depends on `session.dmScope`
(`dist/session-key-BLwW0WlZ.mjs:11`, `buildAgentPeerSessionKey`):

| `dmScope` | DM session key |
|---|---|
| `main` (default) | `agent:<agent>:main` — every DM shares it |
| `per-peer` | `agent:<agent>:direct:<peer>` |
| `per-channel-peer` | `agent:<agent>:<channel>:direct:<peer>` |
| `per-account-channel-peer` | `agent:<agent>:<channel>:<account>:direct:<peer>` |

So the plugin keys memory on `channel` + `senderId`, never on the session.
The ids are channel-scoped (Telegram `12345` and Discord `12345` are different
people), hence the `{channel}:{sender}` default.

## 3. `session.identityLinks`

- Config: `session.identityLinks: { alice: ["telegram:123456789", "discord:987654321012345678"] }`
  (`docs/gateway/config-agents/sessions.md:55`).
- It does not appear in hook or tool context. `senderId` stays the raw channel
  id. OpenClaw applies links only when it builds a DM session key:
  `resolveLinkedDirectPeerId` (`dist/session-key-BLwW0WlZ.mjs:11`) matches the
  lowercased bare peer id or `<channel>:<peer id>` against each list and returns
  the link's key, and only when `dmScope` is not `main`.
- Plugins read it from `api.config.session.identityLinks`.

**Used:** the plugin applies the same matching to `channel` + `senderId`; a
match becomes user `linked:<key>` (template `{channel}:{sender}` with channel
`linked`). The same person on two channels is one Synap user.

## 4. Memory audience

```ts
type MemoryAudience =
  | { kind: "owner-private"; agentId: string }
  | { kind: "conversation"; agentId: string; sessionKey: string; sessionId: string };
```

(`d.ts:22795`; `docs/plugins/sdk-overview/memory-and-context.md:272`.)

- A direct turn from the trusted owner is `owner-private`. A direct turn from
  anyone else, and every group/channel/thread turn, is `conversation` for the
  durable root session (`memory-and-context.md:276`).
- It carries no sender. Providers "must not reconstruct audience from session
  lookups, session-key patterns, record IDs, or cached fingerprints"
  (`memory-and-context.md:319`).
- Missing lineage or chat type produces no audience, logged as
  `memory_audience_denied` (`memory-and-context.md:302`).

**Used:** `owner-private` maps to the operator's `ownerUserId` when set.
`conversation` is not used for identity (the sender is); this keeps one
person's memory the same across their sessions, which a session-keyed
audience would split.

## 5. Conversation access gating

- Non-bundled plugins need conversation access for `before_prompt_build`,
  `agent_end` and others: either the manifest declares
  `contracts.conversationAccess: ["read"]` and the operator approves the
  capability at install, or the config sets
  `plugins.entries.<id>.hooks.allowConversationAccess: true`. An explicit
  value always wins; `false` revokes (`docs/plugins/hooks.md:126`,
  `docs/plugins/manifest/capabilities.md:133`).
- Enforcement is at registration: `resolveConversationAccessAllowed`
  (`dist/hook-policy-decisions-CtrbERwd.mjs:2`) and `registerTypedHook`
  (`dist/loader-runtime-load-BAqeNcSi.mjs:73`), which drops the hook and adds a
  plugin diagnostic: `typed hook "before_prompt_build" blocked because
  non-bundled plugins need conversation access: declare
  contracts.conversationAccess ["read"] and approve the plugin's capabilities,
  or set plugins.entries.synap.hooks.allowConversationAccess=true`.
- The plugin is not told. It can read `api.config.plugins.entries.synap.hooks`,
  but cannot see an install-time approval.

**Used:** the manifest declares `conversationAccess: ["read"]`; at register the
plugin logs one error if the key is `false`, one warning if it is unset (saying
what to set, and that the approval route also works), nothing if `true`. Tools
are not gated and keep working.

## 6. Manifest and package.json

- `openclaw.plugin.json`: `id` and `configSchema` required; `kind: "memory"`
  selects the memory slot; `categories` (first = primary; `memory` is a listed
  slug); `setup.providers[].envVars`; `contracts.tools`;
  `contracts.conversationAccess`; `uiHints.<key>.sensitive`
  (`docs/plugins/manifest.md:252`, `:261`, `:311`, `:417`).
- `package.json#openclaw`: `extensions`, `install.{npmSpec,clawhubSpec,minHostVersion}`,
  `compat.pluginApi`; `build.openclawVersion` and `compat.pluginApi` are the
  two fields ClawHub publishing requires (`docs/plugins/manifest/package-json.md`;
  `docs/plugins/sdk-provider-plugins.md:338`).
- Entry module: OpenClaw accepts a default export that is a function or an
  object with `register` (`dist/module-export-BuTJede2.mjs:2`), so the plugin
  exports the same object `definePluginEntry` builds and needs no runtime
  import of `openclaw`.
- Installs go through npm into OpenClaw's managed plugin project; runtime
  imports must be in `dependencies` or `optionalDependencies`
  (`docs/plugins/building-plugins.md:204`).

## Result

| Question | Answer |
|---|---|
| Sender field | Hooks: `ctx.senderId` (+ `ctx.channel`). Tools: `requesterSenderId` (+ `messageChannel`). |
| Stable across sessions | Yes; it is the channel's native user id. Session ids and keys are not. |
| identityLinks | Not in context; read `api.config.session.identityLinks`, match `<channel>:<id>` or bare id. |
| Audience | `owner-private {agentId}` or `conversation {agentId, sessionKey, sessionId}`; no sender. |
| Conversation access | Hooks blocked at registration with a host diagnostic; plugin reads the config key. |
| No sender (cron, heartbeat, CLI without owner id) | Skip memory for the turn. |
