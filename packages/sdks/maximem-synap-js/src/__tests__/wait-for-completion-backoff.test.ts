/**
 * wait_for_completion backs off. The waits asserted here are the ones the Python
 * SDK asserts in `test_wait_for_completion_backoff.py`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SynapClient } from '../client.js';
import type { WaitOptions } from '../memories/interface.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** `jitter` is what Math.random returns: 0 is the shortest wait, 0.5 the middle. */
async function run(options: WaitOptions, { jitter = 0.5, finishAfter = Infinity } = {}) {
  vi.spyOn(Math, 'random').mockReturnValue(jitter);
  const polls: number[] = [];
  const client = new SynapClient({ _force_new: true, apiKey: 'k', fetchImpl: (async () => new Response('{}')) as unknown as typeof fetch });
  const start = Date.now();
  client.memories.status = async () => {
    polls.push((Date.now() - start) / 1000);
    return { status: polls.length > finishAfter ? 'completed' : 'processing' };
  };
  const pending = client.memories.wait_for_completion('ing_1', options);
  await vi.runAllTimersAsync();
  const result = await pending;
  const waits = polls.slice(1).map((t, i) => t - polls[i]!);
  return { polls, waits, result };
}

const close = (actual: number[], expected: number[]) => {
  expect(actual).toHaveLength(expected.length);
  // Timers count whole milliseconds.
  actual.forEach((v, i) => expect(Math.abs(v - expected[i]!)).toBeLessThan(0.005));
};

describe('wait_for_completion backoff', () => {
  it("grows from the caller's interval to ten seconds", async () => {
    const { waits, result } = await run({}, { finishAfter: 6 });
    close(waits, [2, 3, 4.5, 6.75, 10, 10]);
    expect(result['status']).toBe('completed');
  });

  it("jitters between the caller's interval and ten seconds", async () => {
    close((await run({}, { jitter: 0, finishAfter: 6 })).waits, [2, 2.4, 3.6, 5.4, 8, 8]);
    close((await run({}, { jitter: 1, finishAfter: 6 })).waits, [2, 3.6, 5.4, 8.1, 10, 10]);
  });

  it('never undercuts a short interval', async () => {
    close((await run({ poll_interval_seconds: 8 }, { jitter: 0, finishAfter: 2 })).waits, [8, 8]);
  });

  it('keeps an interval above ten seconds', async () => {
    for (const jitter of [0, 1]) {
      close((await run({ poll_interval_seconds: 30 }, { jitter, finishAfter: 3 })).waits, [30, 30, 30]);
    }
  });

  it('never sleeps past the timeout, and checks once more at it', async () => {
    const { waits, polls, result } = await run({ timeout_seconds: 12 });
    close(waits, [2, 3, 4.5, 2.5]);
    close(polls, [0, 2, 5, 9.5, 12]);
    expect(result['status']).toBe('processing');
  });

  it('checks once and does not sleep on a zero timeout', async () => {
    const { polls } = await run({ timeout_seconds: 0 });
    expect(polls).toHaveLength(1);
  });

  it('rejects at once when the signal aborted during a request', async () => {
    vi.useRealTimers();
    const controller = new AbortController();
    const client = new SynapClient({ _force_new: true, apiKey: 'k', fetchImpl: (async () => new Response('{}')) as unknown as typeof fetch });
    client.memories.status = async () => {
      controller.abort(new Error('stop'));
      return { status: 'processing' };
    };
    await expect(
      client.memories.wait_for_completion('ing_1', { poll_interval_seconds: 30, signal: controller.signal }),
    ).rejects.toThrow('stop');
  });
});
