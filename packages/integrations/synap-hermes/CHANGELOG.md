# Changelog

## 0.1.x (unreleased)

First release.

- Hermes memory provider `maximem-synap`: per-user memory keyed `{platform}:{user_id}`, `SYNAP_USER_ID` override, no shared default user.
- Reads the account's isolation mode once at startup. Individual-user accounts send `user_id` only and drop a configured customer id with one warning; company accounts need `customer_id_source` (`static` or `chat`) and refuse to start with `none`.
- Group chats follow the speaker of each turn.
- Recall within `recall_timeout_ms` (1500) under `max_context_tokens` (1200), empty on any failure.
- Background, ordered saves keyed by the gateway session key (or the session id); session end flushes for at most 3 s.
- Tools `synap_search`, `synap_remember`, and `synap_forget` behind `enable_forget`.
- Tested against Hermes 1.0.4 (`hermes plugins validate --install-deps` passes).
