# Maximem Synap memory provider for Hermes Agent

Memory for agents you build that serve many people. When you run [Hermes Agent](https://github.com/NousResearch/hermes-agent) as the harness for a production agent, for example a support bot on Telegram and Slack, this provider gives each person the agent talks to their own long-term memory in Maximem Synap, scoped correctly for your account type.

- One memory per person: the gateway's user becomes the Synap user `telegram:12345`, `slack:U042…` and so on, so ids from different platforms never collide.
- Group chats: each speaker keeps separate memory. Optionally, the group or workspace is the customer they share.
- Recall before each turn, within 1.5 s by default. If Synap is slow or down, the turn goes ahead without it.
- Turns are saved in the background and never delay a reply.
- Tools for the model: `synap_search`, `synap_remember`, and `synap_forget` (off by default).

**Credits:** each saved turn uses Synap credits; set `auto_save: false` to save only through the store tool (`synap_remember`).

**Data that leaves the host:** the text of each saved turn (the user's message and the agent's reply), recall queries and `synap_remember` text are sent to Synap Cloud (`synap-cloud-prod.maximem.ai`) under your `SYNAP_API_KEY`, with the user id and, on company accounts, the customer id. The Synap SDK also sends usage telemetry to the same endpoint (call types, timings, status codes; no user ids, content or queries). Set `telemetry: false` to send none. Details: [security and data handling](https://docs.maximem.ai/resources/security-trust).

## How it differs from Vity's Hermes plugin

| | Vity plugin (`hermes-maximem-vity`) | This plugin (`maximem-synap`) |
|---|---|---|
| Whose memory | The one person running Hermes | Each end user your agent serves |
| Key | `mx_` | `synap_` |
| Identity | One implicit user | The gateway's user id per person, optional customer id, per speaker in groups |
| Install | Its own installer | Hermes plugin catalog |

If you want Hermes to remember *you*, use Vity. If you are building an agent that talks to many people, use this.

## Install

```bash
hermes plugins install maximem-synap      # from the Hermes plugin catalog
```

Then set the key and select the provider:

```bash
hermes memory setup                       # pick maximem-synap, paste the key
# or by hand:
echo 'SYNAP_API_KEY=synap_...' >> "$HERMES_HOME/.env"
hermes config set memory.provider maximem-synap
```

Get a key at [synap.maximem.ai](https://synap.maximem.ai). Requires Hermes 1.0.4 or newer.

## Account types

Synap accounts are either individual-user (`equals_customer`) or company (`strict`). The provider asks the server which one it is, once per process at startup.

| Account | What is sent | What you configure |
|---|---|---|
| Individual-user | `user_id` only | Nothing. A configured customer id is dropped, with one warning. |
| Company | `customer_id` and `user_id` | `customer_id_source`: `static` (one Hermes deployment per customer company, id from `SYNAP_CUSTOMER_ID`) or `chat` (`{platform}:{chat_id}`: each group or workspace is a customer). With `none`, the provider refuses to start and says which key to set. |

When the gateway gives no user (a CLI session, say) and `SYNAP_USER_ID` is not set, memory is skipped for that session with one log line. There is never a shared default user.

## Settings

Non-secret settings live in `$HERMES_HOME/maximem-synap.json` (written by `hermes memory setup`).

| Key | Default | Meaning |
|---|---|---|
| `SYNAP_API_KEY` | required (secret, env) | Synap API key |
| `auto_recall` | `true` | Recall memory for the user before each turn |
| `auto_save` | `true` | Save each turn (uses credits) |
| `recall_timeout_ms` | `1500` | Longest a recall may take |
| `max_context_tokens` | `1200` | Size limit of the recalled block |
| `user_id_template` | `{platform}:{user_id}` | How a gateway user becomes a Synap user (`{platform}`, `{user_id}`, `{chat_id}`) |
| `customer_id_source` | `none` | `static`, `chat` or `none` (company accounts) |
| `customer_id` / `SYNAP_CUSTOMER_ID` | unset | Customer id for `static` (the env var wins) |
| `SYNAP_USER_ID` | unset (env) | One fixed user id for CLI or single-user setups; overrides the template |
| `enable_forget` | `false` | Adds `synap_forget` |
| `telemetry` | `true` | Synap SDK usage telemetry; `false` sends none |

`synap_forget` deletes a memory by id, and only ids that `synap_search` or recall returned for the current person in this process are accepted. A deleted memory is hidden at once and can be restored until the account's deletion period ends (30 days by default).

## What runs on your machine

- One background thread per agent that sends saved turns to Synap, in order.
- The Synap SDK's local cache, under `$HERMES_HOME/maximem-synap/cache`.
- No shell commands, no reads outside `$HERMES_HOME`, no other services.

Subagent and cron runs: Hermes does not call recall or save for them, and the provider also skips saves when `agent_context` is not `primary`.

## Development

```bash
pip install -e ../synap-integrations-common pytest pytest-asyncio
pytest tests -q
hermes plugins validate --install-deps .   # from a Hermes checkout
```

`tests/e2e/staging_two_users.py` runs the two-user isolation check against a live deployment (needs keys; see its docstring).

## License

Apache-2.0
