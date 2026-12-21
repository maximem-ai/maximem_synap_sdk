/**
 * C-T4: Synap down. Generation still completes, recall adds at most the recall
 * timeout (1.5 s by default), and no Synap error reaches the host's call.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { generateText, streamText } from 'ai';
import { synapMemory, SynapToolError } from '../index.js';
import { resetIsolationCache } from '../identity.js';
import { BASE, mockModel, render } from './helpers/v4.js';

/** Never answers; rejects only when the request is aborted. */
const hangingFetch = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => {
  init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
})) as unknown as typeof fetch;

/** Connection refused, at once. */
const refusingFetch = vi.fn(async () => {
  throw new TypeError('fetch failed: connect ECONNREFUSED');
}) as unknown as typeof fetch;

/** Up, but every route answers 503. */
const failingFetch = vi.fn(async () => ({
  ok: false, status: 503, statusText: 'Service Unavailable', json: async () => ({}), text: async () => 'down',
}) as Response) as unknown as typeof fetch;

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetIsolationCache();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const SLACK_MS = 400;

describe('Synap unreachable (requests hang)', () => {
  it('generateText completes, and recall holds the call up by at most the 1.5 s default', async () => {
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: hangingFetch });
    const seen: unknown[][] = [];
    const started = Date.now();
    const { text } = await generateText({ model: memory.model(mockModel(seen)), prompt: 'hello' });
    const elapsed = Date.now() - started;

    expect(text).toBe('the reply');
    expect(elapsed).toBeLessThan(1500 + SLACK_MS);
    expect(render(seen[0]!).join('\n')).not.toContain('synap_context');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('without Synap context'))).toBe(true);
  }, 10_000);

  it('a configured recallTimeoutMs is the bound', async () => {
    const memory = synapMemory({
      apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: hangingFetch, recallTimeoutMs: 200,
    });
    const started = Date.now();
    await generateText({ model: memory.model(mockModel()), prompt: 'hello' });
    expect(Date.now() - started).toBeLessThan(200 + SLACK_MS);
  });

  it('streamText completes within the same bound', async () => {
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: hangingFetch });
    const started = Date.now();
    const result = streamText({ model: memory.model(mockModel()), prompt: 'hello' });
    expect(await result.text).toBe('streamed reply');
    expect(Date.now() - started).toBeLessThan(1500 + SLACK_MS);
  }, 10_000);

  it('a named conversation (compaction read too) is bounded the same way', async () => {
    const memory = synapMemory({
      apiKey: 'sk-test', userId: 'u1', conversationId: 'c1', baseUrl: BASE, fetch: hangingFetch,
    });
    const started = Date.now();
    await generateText({ model: memory.model(mockModel()), prompt: 'hello' });
    expect(Date.now() - started).toBeLessThan(1500 + SLACK_MS);
  }, 10_000);
});

describe('Synap refusing connections or answering 503', () => {
  for (const [name, f] of [['refused', refusingFetch], ['503', failingFetch]] as const) {
    it(`${name}: generateText and streamText complete, saves fail quietly`, async () => {
      const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: f });
      const model = memory.model(mockModel());
      const started = Date.now();
      const g = await generateText({ model, prompt: 'hello' });
      const s = streamText({ model, prompt: 'hello again' });
      expect(g.text).toBe('the reply');
      expect(await s.text).toBe('streamed reply');
      await expect(memory.flush()).resolves.toBeUndefined();
      expect(Date.now() - started).toBeLessThan(1500);
    });
  }

  it('the search tool degrades to unavailable; the store tool raises a tool error the model can read', async () => {
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: refusingFetch });
    const tools = memory.tools();
    const opts = { toolCallId: 't', messages: [], context: {} } as never;
    await expect(tools.synap_search.execute!({ query: 'tea' }, opts)).resolves.toEqual({
      formattedContext: '', available: false,
    });
    await expect(tools.synap_store.execute!({ content: 'likes tea' }, opts)).rejects.toBeInstanceOf(SynapToolError);
  });

  it('a waitUntil hook that throws does not reach the caller', async () => {
    const memory = synapMemory({
      apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: refusingFetch,
      waitUntil: () => { throw new Error('host hook broke'); },
    });
    const { text } = await generateText({ model: memory.model(mockModel()), prompt: 'hello' });
    expect(text).toBe('the reply');
    await memory.flush();
  });
});
