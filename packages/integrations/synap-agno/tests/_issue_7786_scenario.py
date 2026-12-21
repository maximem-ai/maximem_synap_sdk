"""The scenario from agno-agi/agno#7786, run offline. Executed by test_issue_7786.py.

In July an Agno maintainer ran our cookbook and every Synap write failed with
``<asyncio.locks.Event ...> is bound to a different event loop``. The SDK was set
up on one event loop and ``SynapDb``'s sync methods then ran the SDK on another,
so the pooled HTTP connections (and the ``asyncio.Event`` inside them) belonged to
the wrong loop.

This script rebuilds that setup with no network and no API keys:

- a local fake Synap server (HTTP/1.1 keep-alive, so the SDK really pools and
  reuses connections, which is where the bug lived);
- a local OpenAI-compatible fake model that calls Agno's ``add_memory`` tool, so
  every run writes through ``SynapDb.upsert_user_memory``;
- the real ``MaximemSynapSDK`` and its real HTTP transport, pointed at the fake.

Usage: ``python _issue_7786_scenario.py spec|cookbook``. Prints one JSON line and
exits 0 when every Synap call succeeded, 1 otherwise.

- ``spec``: ``sdk.initialize()`` under its own ``asyncio.run``, then sync
  ``agent.run`` twice, then ``asyncio.run(agent.arun(...))``.
- ``cookbook``: the #7786 cookbook as posted: one ``async def main()`` that awaits
  ``sdk.initialize()``, awaits ``aprint_response`` twice, then a fresh agent.
"""

from __future__ import annotations

import asyncio
import http.server
import json
import logging
import os
import sys
import tempfile
import threading

USER = "agno-demo-user"
FACT = "User likes green tea"
BAD = ("different event loop", "Event loop is closed", "Synap integration call failed",
       "fetch failed", "retrying")


class FakeSynap(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"  # keep-alive: the SDK reuses pooled connections
    seen: list = []

    def log_message(self, *a):
        pass

    def _send(self, obj):
        body = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("content-length", str(len(body)))
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        FakeSynap.seen.append(("GET", self.path))
        if self.path.startswith("/api/v1/auth/whoami"):
            return self._send({"client_id": "cli_0123456789abcdef",
                               "instance_id": "inst_0123456789abcdef",
                               "user_context_isolation": "equals_customer"})
        self._send({})

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length", 0)))
        FakeSynap.seen.append(("POST", self.path))
        if self.path == "/api/v1/memories/create":
            return self._send({"ingestion_id": "11111111-1111-1111-1111-111111111111",
                               "document_id": "doc-1", "status": "queued",
                               "queued_at": "2026-12-15T00:00:00+00:00"})
        if self.path.endswith("/fetch"):
            return self._send({"context": {"facts": [
                {"id": "f1", "content": FACT, "confidence": 0.9}]}})
        self._send({})


class FakeModel(http.server.BaseHTTPRequestHandler):
    """OpenAI chat completions. Calls ``add_memory`` once whenever it is offered."""

    requests: list = []

    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        FakeModel.requests.append(body)
        n = len(FakeModel.requests)
        tools = [t["function"]["name"] for t in body.get("tools") or []]
        answered = any(m.get("role") == "tool" for m in body["messages"])
        if "add_memory" in tools and not answered:
            msg = {"role": "assistant", "content": None, "tool_calls": [{
                "id": f"call{n}", "type": "function",
                "function": {"name": "add_memory", "arguments": json.dumps({"memory": FACT})}}]}
            finish = "tool_calls"
        else:
            msg, finish = {"role": "assistant", "content": f"reply {n}"}, "stop"
        out = {"id": f"c{n}", "object": "chat.completion", "created": 0, "model": "fake",
               "choices": [{"index": 0, "finish_reason": finish, "message": msg}],
               "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}
        data = json.dumps(out).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def _serve(handler):
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv.server_port


class _Collect(logging.Handler):
    def __init__(self):
        super().__init__(logging.DEBUG)
        self.bad: list = []

    def emit(self, record):
        msg = record.getMessage()
        if record.levelno >= logging.WARNING and any(b in msg for b in BAD):
            self.bad.append(msg)


def main(mode: str) -> int:
    os.environ["SYNAP_SDK_LOCAL_MODEL"] = "off"
    os.environ["SYNAP_AUTO_LISTEN"] = "false"
    synap_port, model_port = _serve(FakeSynap), _serve(FakeModel)
    collect = _Collect()
    logging.getLogger().addHandler(collect)
    logging.getLogger().setLevel(logging.WARNING)

    from agno.agent import Agent
    from agno.models.openai import OpenAIChat
    from maximem_synap import MaximemSynapSDK
    from maximem_synap.models.config import SDKConfig
    from synap_agno import SynapDb

    sdk = MaximemSynapSDK(api_key="synap_test_key", config=SDKConfig(
        api_base_url=f"http://127.0.0.1:{synap_port}",
        cache_backend=None, storage_path=tempfile.mkdtemp()))

    def agent():
        return Agent(
            model=OpenAIChat(id="fake", api_key="x", base_url=f"http://127.0.0.1:{model_port}/v1"),
            db=SynapDb(sdk),
            user_id=USER,
            update_memory_on_run=True,
        )

    replies = []
    if mode == "spec":
        asyncio.run(sdk.initialize())
        a = agent()
        replies.append(a.run("My name is Alex. I like green tea.").content)
        replies.append(a.run("What do I like to drink?").content)
        replies.append(asyncio.run(a.arun("Remind me what I like.")).content)
    elif mode == "cookbook":
        async def run():
            await sdk.initialize()
            a = agent()
            await a.aprint_response("My name is Alex. I like green tea.")
            await a.aprint_response("What do I like to drink?")
            await agent().aprint_response("Which drink should I order?")
        asyncio.run(run())
    else:
        raise SystemExit(f"unknown mode {mode!r}")

    creates = sum(1 for m, p in FakeSynap.seen if p == "/api/v1/memories/create")
    fetches = sum(1 for m, p in FakeSynap.seen if p.endswith("/fetch"))
    # The fact Synap returned reached the model on every turn after the first fetch.
    turns_with_fact = sum(
        1 for r in FakeModel.requests
        if "tools" not in r or "add_memory" not in json.dumps(r.get("tools"))
        if FACT in json.dumps(r["messages"]))
    result = {"mode": mode, "creates": creates, "fetches": fetches,
              "turns_with_fact": turns_with_fact, "replies": replies, "bad_logs": collect.bad}
    print("\n" + json.dumps(result), flush=True)  # aprint_response leaves no newline
    ok = not collect.bad and creates == 3 and fetches >= 3 and turns_with_fact == 3
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "spec"))
