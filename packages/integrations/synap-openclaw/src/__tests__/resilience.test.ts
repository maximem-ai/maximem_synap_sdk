/**
 * F-T4: Synap unreachable. Every turn still completes, auto-recall adds at
 * most its timeout, and the save never delays the reply or throws.
 */
import { describe, expect, it } from 'vitest';
import { registerSynap, withTimeout } from '../plugin.js';
import { ENV, exchange, fakeApi, fakeSynap, hangingFetch, hookCtx, refusingFetch, settle } from './helpers.js';

const SLACK_MS = 150;

function setup(fetchImpl: typeof fetch, pluginConfig: Record<string, unknown> = {}) {
  const api = fakeApi({ pluginConfig });
  registerSynap(api, { fetchImpl, env: ENV });
  return api;
}

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const t0 = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - t0 };
}

describe('Synap unreachable (packets dropped: requests hang)', () => {
  it('recall returns nothing within recallTimeoutMs (default 1500 ms)', async () => {
    const api = setup(hangingFetch());
    const { value, ms } = await timed(() =>
      api.hooks.get('before_prompt_build')!({ prompt: 'hello', messages: [] }, hookCtx()) as Promise<unknown>);
    expect(value).toBeUndefined();
    expect(ms).toBeGreaterThanOrEqual(1400);
    expect(ms).toBeLessThan(1500 + SLACK_MS);
  });

  it('recall honours a configured timeout, turn after turn', async () => {
    const api = setup(hangingFetch(), { recallTimeoutMs: 200 });
    for (let i = 0; i < 3; i++) {
      const { value, ms } = await timed(() =>
        api.hooks.get('before_prompt_build')!({ prompt: 'hello', messages: [] }, hookCtx()) as Promise<unknown>);
      expect(value).toBeUndefined();
      expect(ms).toBeLessThan(200 + SLACK_MS);
    }
    // One line per turn for the timeout, plus the first whoami warning at most.
    const warns = api.logs.filter((l) => l.level === 'warn' && l.message.includes('without Synap context'));
    expect(warns).toHaveLength(3);
  });

  it('agent_end returns immediately and the background save never throws', async () => {
    const api = setup(hangingFetch());
    const t0 = performance.now();
    const ret = api.hooks.get('agent_end')!(exchange('q', 'a'), hookCtx());
    expect(ret).toBeUndefined();
    expect(performance.now() - t0).toBeLessThan(20);
  });
});

describe('Synap unreachable (connection refused)', () => {
  it('recall fails fast with one log line and no context', async () => {
    const api = setup(refusingFetch());
    const { value, ms } = await timed(() =>
      api.hooks.get('before_prompt_build')!({ prompt: 'hello', messages: [] }, hookCtx()) as Promise<unknown>);
    expect(value).toBeUndefined();
    expect(ms).toBeLessThan(200);
    expect(api.logs.filter((l) => l.message.includes('without Synap context'))).toHaveLength(1);
  });

  it('capture logs and moves on', async () => {
    const api = setup(refusingFetch());
    expect(() => api.hooks.get('agent_end')!(exchange('q', 'a'), hookCtx())).not.toThrow();
    await settle();
    expect(api.logs.some((l) => l.message.includes('reply was not affected'))).toBe(true);
  });

  it('service start does not fail the gateway when Synap is down', async () => {
    const api = setup(refusingFetch());
    await expect(api.services[0]!.start({})).resolves.toBeUndefined();
  });

  it('tools raise a readable error instead of hanging', async () => {
    const api = setup(refusingFetch());
    const tool = api.tool('memory_search', { messageChannel: 'telegram', requesterSenderId: '1' })!;
    await expect(tool.execute('t', { query: 'x' })).rejects.toThrow('Synap search failed');
  });
});

describe('Synap answering with errors', () => {
  it('a 500 on recall is logged and the turn continues', async () => {
    const server = fakeSynap({ '/v1/context/user/fetch': () => ({ status: 500, json: { detail: 'down' } }) });
    const api = setup(server.fetchImpl);
    expect(await api.hooks.get('before_prompt_build')!({ prompt: 'x', messages: [] }, hookCtx())).toBeUndefined();
    expect(api.logs.some((l) => l.message.includes('HTTP 500'))).toBe(true);
  });

  it('a 429 credits cap on save is logged and the reply is unaffected', async () => {
    const server = fakeSynap({ '/v1/conversations/messages': () => ({ status: 429, json: { detail: 'trial_limit_reached' } }) });
    const api = setup(server.fetchImpl);
    api.hooks.get('agent_end')!(exchange('x', 'y'), hookCtx());
    await settle();
    expect(api.logs.some((l) => l.message.includes('HTTP 429'))).toBe(true);
    // The assistant message is not attempted after the user message failed.
    expect(server.of('/v1/conversations/messages')).toHaveLength(1);
  });

  it('whoami failing is retried on the next turn, and recall still runs', async () => {
    let n = 0;
    const server = fakeSynap({ '/api/v1/auth/whoami': () => (++n === 1 ? { status: 503 } : { json: { user_context_isolation: 'equals_customer' } }) });
    const api = setup(server.fetchImpl);
    const h = api.hooks.get('before_prompt_build')!;
    await h({ prompt: 'x', messages: [] }, hookCtx());
    await h({ prompt: 'x', messages: [] }, hookCtx());
    await h({ prompt: 'x', messages: [] }, hookCtx());
    expect(server.of('/api/v1/auth/whoami')).toHaveLength(2);
    expect(server.of('/v1/context/user/fetch')).toHaveLength(3);
  });
});

describe('withTimeout', () => {
  it('aborts the work and resolves at the deadline', async () => {
    let aborted = false;
    const r = await withTimeout(50, (signal) => new Promise((_res, rej) => {
      signal.addEventListener('abort', () => { aborted = true; rej(new Error('aborted')); });
    }));
    expect(r).toEqual({ ok: false, timedOut: true });
    expect(aborted).toBe(true);
  });

  it('returns the value when the work finishes first', async () => {
    expect(await withTimeout(1000, async () => 7)).toEqual({ ok: true, value: 7 });
  });
});
