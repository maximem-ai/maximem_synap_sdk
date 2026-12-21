"""memories.wait_for_completion backs off. The waits asserted here are the ones
the JS SDK asserts in ``wait-for-completion-backoff.test.ts``."""

import types
from uuid import uuid4

import pytest

from maximem_synap.memories import interface
from maximem_synap.memories.models import IngestStatus


@pytest.fixture
def run(monkeypatch):
    """Drive wait_for_completion on a fake clock; returns (waits, polls, result)."""

    async def _run(jitter=0.5, finish_after=None, **kwargs):
        clock = [1000.0]
        waits, polls = [], []

        async def sleep(seconds):
            waits.append(seconds)
            clock[0] += seconds

        async def status(_ingestion_id):
            polls.append(clock[0] - 1000.0)
            done = finish_after is not None and len(polls) > finish_after
            return types.SimpleNamespace(
                status=IngestStatus.COMPLETED if done else IngestStatus.PROCESSING)

        monkeypatch.setattr(interface, "asyncio", types.SimpleNamespace(sleep=sleep))
        monkeypatch.setattr(interface, "time", types.SimpleNamespace(monotonic=lambda: clock[0]))
        monkeypatch.setattr(
            interface, "random",
            types.SimpleNamespace(uniform=lambda low, high: low + (high - low) * jitter))
        memories = interface.MemoriesInterface.__new__(interface.MemoriesInterface)
        memories.status = status
        try:
            result = await memories.wait_for_completion(uuid4(), **kwargs)
        except TimeoutError as exc:
            result = exc
        return waits, polls, result

    return _run


async def test_waits_grow_from_the_callers_interval_to_ten_seconds(run):
    waits, _, result = await run(finish_after=6)
    assert waits == pytest.approx([2, 3, 4.5, 6.75, 10, 10])
    assert result.status == IngestStatus.COMPLETED


async def test_jitter_stays_between_the_callers_interval_and_ten_seconds(run):
    low, _, _ = await run(jitter=0.0, finish_after=6)
    high, _, _ = await run(jitter=1.0, finish_after=6)
    assert low == pytest.approx([2, 2.4, 3.6, 5.4, 8, 8])
    assert high == pytest.approx([2, 3.6, 5.4, 8.1, 10, 10])


async def test_a_short_interval_is_never_undercut(run):
    waits, _, _ = await run(jitter=0.0, finish_after=2, poll_interval_seconds=8)
    assert waits == pytest.approx([8, 8])


async def test_an_interval_above_ten_seconds_is_kept(run):
    for jitter in (0.0, 1.0):
        waits, _, _ = await run(jitter=jitter, finish_after=3, poll_interval_seconds=30)
        assert waits == pytest.approx([30, 30, 30])


async def test_it_never_sleeps_past_the_timeout_and_checks_once_more(run):
    waits, polls, result = await run(timeout_seconds=12)
    assert waits == pytest.approx([2, 3, 4.5, 2.5])
    assert polls == pytest.approx([0, 2, 5, 9.5, 12])
    assert isinstance(result, TimeoutError) and "did not complete" in str(result)


async def test_a_zero_timeout_checks_once_and_does_not_sleep(run):
    waits, polls, result = await run(timeout_seconds=0)
    assert waits == [] and len(polls) == 1
    assert isinstance(result, TimeoutError)
