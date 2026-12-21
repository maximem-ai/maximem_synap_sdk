# @maximem/openclaw-synap

Long-term memory from Maximem Synap for an OpenClaw gateway that serves many
people. Each person who messages the gateway gets their own Synap memory,
keyed by channel and sender: Synap recalls what it knows about that person
before each reply and saves the exchange after it.

Synap scores 95.6% on LongMemEval, with all 500 per-question records published.

> **Credits:** each saved turn uses Synap credits. Set `autoCapture: false` to
> save only through the `memory_store` tool.
>
> **Data:** the conversation text (each user message and reply, and recall
> queries) is sent to Synap Cloud. Privacy: https://maximem.ai/privacy

## Two OpenClaw settings this needs

OpenClaw's defaults are for one person. For a gateway that serves many, set
both of these in `openclaw.json`:

```json5
{
  session: {
    // Default "main" puts every DM in one session, so people see each
    // other's conversation. Give each sender on each channel their own.
    dmScope: "per-channel-peer",
  },
  plugins: {
    entries: {
      synap: {
        // Without this OpenClaw blocks the plugin's recall and save hooks;
        // only the memory tools would work.
        hooks: { allowConversationAccess: true },
      },
    },
  },
}
```

If `allowConversationAccess` is not `true`, the plugin logs one message at
startup naming the key. (Approving the plugin's conversation-access capability
when you install it also grants access.)

## Install

```bash
openclaw plugins install @maximem/openclaw-synap
```

Make sure `plugins.slots.memory` is `"synap"` (see the full example below).
Only one plugin owns the memory slot at a time. Get an API key at https://synap.maximem.ai and set it in the gateway's environment:

```bash
export SYNAP_API_KEY=synap_...
```

or in config, `plugins.entries.synap.config.apiKey`.

Full example:

```json5
{
  session: { dmScope: "per-channel-peer" },
  plugins: {
    slots: { memory: "synap" },
    entries: {
      synap: {
        enabled: true,
        hooks: { allowConversationAccess: true },
        config: {
          // all optional; these are the defaults
          autoRecall: true,
          autoCapture: true,
          recallTimeoutMs: 1500,
          userIdTemplate: "{channel}:{sender}",
          customerIdSource: "none",
          enableForget: false,
        },
      },
    },
  },
}
```

## What it does

| Where | What |
|---|---|
| `before_prompt_build` | If `autoRecall`: fetches the sender's memories for the current message and adds them to the prompt. Adds at most `recallTimeoutMs` (1.5 s) to the turn; on timeout or error the turn goes ahead without them, with one log line. |
| `agent_end` | If `autoCapture`: saves the user message and the reply to Synap in the background. The reply never waits for it, and a failed save is logged, not raised. |
| `memory_search` tool | Searches the sender's memory. |
| `memory_store` tool | Saves a fact or note to the sender's memory. |
| `memory_forget` tool | Deletes the sender's memories matching a description. Registered only with `enableForget: true`. |

Tool calls are the only place a Synap error reaches the agent, as a tool error
the model can read.

## Who a memory belongs to

- **Sender.** The user id is `{channel}:{sender}`, for example
  `telegram:123456789`, from the channel's own sender id. The same number on two
  channels is two people. Change the shape with `userIdTemplate`
  (placeholders `{channel}`, `{sender}`, `{account}`, `{agent}`; it must contain
  `{sender}`).
- **One person on several channels.** Entries in `session.identityLinks` are
  respected: with `identityLinks: { alice: ["telegram:123", "discord:987"] }`,
  both identities are the Synap user `linked:alice`.
- **The gateway owner.** Turns OpenClaw marks as the owner's own private chats
  use `ownerUserId` when you set it.
- **No sender.** Cron and heartbeat runs, and turns with no sender id, skip
  memory for that turn (logged once). There is no shared fallback user.
- **Group chats.** Each speaker keeps their own memory.

### Individual-user and company accounts

The plugin asks Synap once which kind of account the key belongs to.

| Account | Customer id |
|---|---|
| Individual-user | Never sent. A configured `customerId` is ignored with one warning. |
| Company (B2B) | Required. Set `customerIdSource: "static"` plus `customerId` (one gateway per customer company), or `"channel"` to use `{channel}:{chat id}` (each group or workspace is a customer). With `"none"`, the gateway logs one error at startup naming `customerIdSource` and memory stays off. |

## Settings

| Key | Default | |
|---|---|---|
| `apiKey` | `SYNAP_API_KEY` | Synap API key. Never logged. |
| `autoRecall` | `true` | Recall before each reply. |
| `autoCapture` | `true` | Save each exchange. Uses credits. |
| `recallTimeoutMs` | `1500` | Most time recall may add to a turn (100 to 30000). |
| `userIdTemplate` | `{channel}:{sender}` | How a sender becomes a Synap user id. |
| `customerIdSource` | `none` | `none`, `static` or `channel` (company accounts). |
| `customerId` | | Used with `customerIdSource: "static"`. |
| `ownerUserId` | | Synap user id for the owner's private chats. |
| `enableForget` | `false` | Register `memory_forget`. |
| `baseUrl` | Synap Cloud | Only for a staging or private deployment. |

## How this differs from Vity's OpenClaw plugin

Vity's plugin is consumer memory: it remembers the one person who runs
OpenClaw. This plugin is for developers whose OpenClaw gateway serves many end
users, and keeps a separate memory for each of them under the developer's Synap
account.

## Requirements

OpenClaw 2026.12.11 or later (tested on 2026.12.11). No runtime dependencies:
the plugin calls the Synap REST API directly.

## License

Apache-2.0
