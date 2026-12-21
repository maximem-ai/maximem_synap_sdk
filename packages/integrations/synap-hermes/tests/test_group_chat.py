"""E-T4: two speakers in one group chat get separate user memory; with
``customer_id_source=chat`` they share the chat as their customer."""

from __future__ import annotations


def _group(h, hermes_home, sdk, **cfg):
    if cfg:
        h.write_config(hermes_home, **cfg)
    p = h.make(sdk)
    p.initialize("grp-sess", hermes_home=hermes_home, platform="telegram", user_id="111",
                 chat_id="-100500", gateway_session_key="agent:main:telegram:group:-100500",
                 agent_context="primary")
    return p


def _turn(p, n, author, text, reply="ok"):
    p.on_turn_start(n, text, author_id=author, author_name=author, author_is_bot=False)
    recalled = p.prefetch(text)
    p.sync_turn(text, reply, turn_author={"id": author, "name": author, "is_bot": False})
    p.on_session_end([])
    return recalled


def test_two_speakers_get_separate_user_memory(h, hermes_home, api_key):
    sdk = h.FakeSDK("equals_customer")
    p = _group(h, hermes_home, sdk)
    _turn(p, 1, "111", "My favourite colour is teal")
    _turn(p, 2, "222", "My favourite colour is orange")

    assert sdk.facts_for("telegram:111") == ["My favourite colour is teal"]
    assert sdk.facts_for("telegram:222") == ["My favourite colour is orange"]

    a = _turn(p, 3, "111", "what is my favourite colour?")
    b = _turn(p, 4, "222", "what is my favourite colour?")
    assert "teal" in a and "orange" not in a
    assert "orange" in b and "teal" not in b


def test_tools_follow_the_current_speaker(h, hermes_home, api_key):
    import json
    sdk = h.FakeSDK("equals_customer")
    p = _group(h, hermes_home, sdk)
    p.on_turn_start(1, "remember", author_id="222")
    p.handle_tool_call("synap_remember", {"text": "Works night shifts"})
    assert sdk.facts_for("telegram:222") == ["Works night shifts"]
    p.on_turn_start(2, "search", author_id="111")
    found = json.loads(p.handle_tool_call("synap_search", {"query": "shifts"}))
    assert found["count"] == 0


def test_chat_as_customer_on_company_account(h, hermes_home, api_key):
    sdk = h.FakeSDK("strict")
    p = _group(h, hermes_home, sdk, customer_id_source="chat")
    assert p._customer_id == "telegram:-100500"
    _turn(p, 1, "111", "Our team uses Postgres")
    _turn(p, 2, "222", "Our deploy day is Thursday")

    customers = {kw.get("customer_id") for n, kw in sdk.calls if n in ("fetch", "record_message")}
    assert customers == {"telegram:-100500"}  # both speakers share the chat as customer
    users = {kw["user_id"] for n, kw in sdk.calls if n == "record_message"}
    assert users == {"telegram:111", "telegram:222"}  # ...but keep separate user memory
    assert sdk.facts_for("telegram:111", "telegram:-100500") == ["Our team uses Postgres"]
    assert sdk.facts_for("telegram:222", "telegram:-100500") == ["Our deploy day is Thursday"]


def test_two_chats_are_two_customers(h, hermes_home, api_key, tmp_path):
    sdk = h.FakeSDK("strict")
    p1 = _group(h, hermes_home, sdk, customer_id_source="chat")
    p2 = h.make(sdk)
    p2.initialize("other", hermes_home=hermes_home, platform="telegram", user_id="111",
                  chat_id="-200", gateway_session_key="agent:main:telegram:group:-200")
    assert p1._customer_id != p2._customer_id
