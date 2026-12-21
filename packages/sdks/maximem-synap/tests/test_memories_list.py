"""memories.list: an async iterator over pages of GET /api/v1/memories (A-T6).

The query is pinned by CONTRACT/conformance/memories_list.json, which the JS
SDK asserts against too; these tests check that Python still produces it, and
the paging behaviour of the iterator.
"""
import asyncio
import json
import pathlib
from datetime import datetime

import pytest

from maximem_synap import MaximemSynapSDK
from maximem_synap.memories.interface import list_params
from maximem_synap.models.errors import InvalidInputError
from maximem_synap.transport.endpoints import ENDPOINTS

CORPUS = pathlib.Path(__file__).resolve().parents[2] / "CONTRACT" / "conformance" / "memories_list.json"


class _Transport:
    def __init__(self, pages):
        self.pages = list(pages)
        self.calls = []

    async def get(self, path, params=None, **kw):
        self.calls.append((path, dict(params or {})))
        return self.pages.pop(0)


class _NoAuth:
    async def get_auth_context(self, *_):
        return None


def _sdk(pages, isolation=None):
    sdk = MaximemSynapSDK(api_key="synap_test", _force_new=True)
    sdk._http_transport = _Transport(pages)
    sdk._credential_manager = _NoAuth()
    sdk._initialized = True
    sdk._user_context_isolation = isolation
    return sdk


async def _collect(it):
    return [page async for page in it]


def test_contract_entry():
    assert ENDPOINTS["memories_list"] == {"method": "GET", "path": "/api/v1/memories", "idempotent": True}


@pytest.mark.parametrize("case", json.loads(CORPUS.read_text())["cases"])
def test_query_matches_the_golden_corpus(case):
    kwargs = dict(case["args"])
    if "since_datetime" in kwargs:
        kwargs["since"] = datetime.fromisoformat(kwargs.pop("since_datetime"))
    if "error" in case:
        with pytest.raises(InvalidInputError):
            list_params(**kwargs)
    else:
        q = list_params(**kwargs)
        assert q == case["query"]
        assert list(q) == list(case["query"])


def test_a_naive_datetime_is_utc():
    assert list_params(since=datetime(2026, 12, 15, 9, 12, 44, 5000)) == {"since": "2026-12-15T09:12:44.005Z"}


def test_iterates_pages_by_next_cursor_until_has_more_is_false():
    sdk = _sdk([
        {"items": [{"id": "a"}], "next_cursor": "c1", "has_more": True},
        {"items": [{"id": "b"}], "next_cursor": "c2", "has_more": True},
        {"items": [{"id": "c"}], "next_cursor": None, "has_more": False},
    ])
    pages = asyncio.run(_collect(sdk.memories.list(user_id="u1", limit=1)))
    assert [p["items"][0]["id"] for p in pages] == ["a", "b", "c"]
    assert sdk._http_transport.calls == [
        ("/api/v1/memories", {"user_id": "u1", "limit": "1"}),
        ("/api/v1/memories", {"user_id": "u1", "limit": "1", "cursor": "c1"}),
        ("/api/v1/memories", {"user_id": "u1", "limit": "1", "cursor": "c2"}),
    ]


def test_a_given_cursor_is_where_it_starts():
    sdk = _sdk([{"items": [], "next_cursor": None, "has_more": False}])
    asyncio.run(_collect(sdk.memories.list(cursor="kept")))
    assert sdk._http_transport.calls == [("/api/v1/memories", {"cursor": "kept"})]


def test_breaking_early_sends_no_more_requests():
    sdk = _sdk([{"items": [{"id": "a"}], "next_cursor": "c1", "has_more": True}] * 3)

    async def first():
        async for page in sdk.memories.list():
            return page

    assert asyncio.run(first())["items"] == [{"id": "a"}]
    assert len(sdk._http_transport.calls) == 1


def test_bad_arguments_raise_before_iteration():
    sdk = _sdk([])
    with pytest.raises(InvalidInputError):
        sdk.memories.list(limit=0)
    assert sdk._http_transport.calls == []


def test_customer_id_on_b2c_is_refused_before_sending():
    sdk = _sdk([], isolation="equals_customer")
    with pytest.raises(Exception) as exc:
        sdk.memories.list(customer_id="acme")
    assert "customer_id" in str(exc.value)
    assert sdk._http_transport.calls == []
