# Changelog: maximem-synap-agno

## 0.3.1 (unreleased)

No code change. Adds a regression test for the event-loop crash reported on
agno-agi/agno#7786.

### Added
- `tests/test_issue_7786.py` (driving `tests/_issue_7786_scenario.py`): the
  #7786 scenario run offline through the real SDK HTTP transport, against a
  local fake Synap server (keep-alive, so pooled connections are reused) and a
  local fake OpenAI model that calls Agno's `add_memory` tool on every turn.
  Two cases, each in a fresh interpreter:
  - `spec`: `sdk.initialize()` under its own `asyncio.run`, sync `agent.run`
    twice, then `asyncio.run(agent.arun(...))`, with `SynapDb`;
  - `cookbook`: the #7786 cookbook as posted (one `async def main()`, three
    `aprint_response` calls, the third on a fresh agent).
  Both assert that every `memories.create` and `fetch` succeeds and that the
  recalled memory reaches the model on all three turns.

### Fixed (already shipped; now pinned by the test above)
- `<asyncio.locks.Event ...> is bound to a different event loop` and
  `Event loop is closed` on `SynapDb` reads and writes when the SDK was
  initialised on another event loop. Fixed in f7c04d2f1 (19 Oct 2026): the SDK's
  HTTP transport keeps one client per event loop, and `SynapDb` runs SDK calls
  on one persistent background loop (`run_blocking` from
  `maximem-synap-integrations-common`). On the code before that commit both test
  cases fail with the maintainer's error; on current code both pass.

Tested on agno 3.3.4 (latest 3.3.x on 15 Dec 2026), Python 3.11.
