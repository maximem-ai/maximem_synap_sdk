/**
 * synapMemory() used the way the README shows, through the AI SDK's own
 * generateText / streamText / ToolLoopAgent over MockLanguageModelV4.
 *
 *   C-T2  generateText and streamText recall before the call and save after it.
 *   C-T5  both identity modes, including a customerId dropped with one warning
 *         on an individual-user (equals_customer) account.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { generateText, streamText, ToolLoopAgent, stepCountIs } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { synapMemory, SynapConfigError } from '../index.js';
import { resetIsolationCache } from '../identity.js';
import {
  BASE, genResult, mockModel, render, stubSynap, until, writtenTurns,
} from './helpers/v4.js';

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetIsolationCache();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const warnings = () => warn.mock.calls.map((c) => String(c[0]));

describe('C-T2: recall before the call, save after it', () => {
  it('generateText: the model sees Synap context; the user turn and reply are saved, in order', async () => {
    const http = stubSynap();
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'user_123', baseUrl: BASE, fetch: http.fetch });
    const seen: unknown[][] = [];

    const { text } = await generateText({
      model: memory.model(mockModel(seen)),
      prompt: 'what do I like to drink?',
    });
    expect(text).toBe('the reply');

    // Recall happened before the model was called: the context is in its prompt.
    const prompt = render(seen[0]!).join('\n');
    expect(prompt).toContain('<synap_context>');
    expect(prompt).toContain('User likes tea');
    const fetchIdx = http.calls.findIndex((c) => c.url === '/v1/context/user/fetch');
    expect(fetchIdx).toBeGreaterThanOrEqual(0);
    expect(http.calls[fetchIdx]!.body).toMatchObject({ user_id: 'user_123', search_query: ['what do I like to drink?'] });

    await memory.flush();
    expect(writtenTurns(http.calls)).toEqual([
      ['user', 'what do I like to drink?'],
      ['assistant', 'the reply'],
    ]);
    // Saves come after the recall.
    const firstSave = http.calls.findIndex((c) => c.url === '/v1/conversations/messages');
    expect(firstSave).toBeGreaterThan(fetchIdx);
  });

  it('streamText: same recall, and the accumulated reply is saved when the stream ends', async () => {
    const http = stubSynap();
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'user_123', baseUrl: BASE, fetch: http.fetch });
    const seen: unknown[][] = [];

    const result = streamText({ model: memory.model(mockModel(seen)), prompt: 'hi there' });
    expect(await result.text).toBe('streamed reply');
    expect(render(seen[0]!).join('\n')).toContain('User likes tea');

    await until(() => writtenTurns(http.calls).length === 2);
    await memory.flush();
    expect(writtenTurns(http.calls)).toEqual([['user', 'hi there'], ['assistant', 'streamed reply']]);
  });

  it('the reply is returned before the save finishes', async () => {
    const http = stubSynap();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slowFetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/v1/conversations/messages')) await gate;
      return http.fetch(url as never, init);
    }) as typeof fetch;
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: slowFetch });
    const { text } = await generateText({ model: memory.model(mockModel()), prompt: 'hello' });
    expect(text).toBe('the reply');
    expect(writtenTurns(http.calls)).toEqual([]);
    release();
    await memory.flush();
    expect(writtenTurns(http.calls)).toHaveLength(2);
  });

  it('the docs snippet: ToolLoopAgent with memory.model() and memory.tools()', async () => {
    const http = stubSynap();
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'user_123', baseUrl: BASE, fetch: http.fetch });
    let step = 0;
    const model = new MockLanguageModelV4({
      modelId: 'mock-1',
      doGenerate: async () => (step++ === 0
        ? genResult('', [{
            type: 'tool-call', toolCallId: 'call_1', toolName: 'synap_store',
            input: JSON.stringify({ content: 'favorite editor is Neovim' }),
          }])
        : genResult('Noted: Neovim.')),
    });
    const agent = new ToolLoopAgent({
      model: memory.model(model),
      tools: memory.tools(),
      stopWhen: stepCountIs(3),
    });

    const result = await agent.generate({ prompt: 'Remember that my favorite editor is Neovim' });
    expect(result.text).toBe('Noted: Neovim.');
    await memory.flush();

    const store = http.calls.find((c) => c.url === '/api/v1/memories/create')!;
    expect(store.body).toMatchObject({ document: 'favorite editor is Neovim', user_id: 'user_123' });
    // Two model calls, one user message: it is saved once.
    expect(writtenTurns(http.calls)).toEqual([
      ['user', 'Remember that my favorite editor is Neovim'],
      ['assistant', 'Noted: Neovim.'],
    ]);
  });

  it('memory.model(m, { save: false }) recalls but saves nothing', async () => {
    const http = stubSynap();
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: http.fetch });
    const seen: unknown[][] = [];
    await generateText({ model: memory.model(mockModel(seen), { save: false }), prompt: 'hi' });
    await memory.flush();
    expect(render(seen[0]!).join('\n')).toContain('User likes tea');
    expect(writtenTurns(http.calls)).toEqual([]);
  });

  it('autoRecall: false saves without recalling', async () => {
    const http = stubSynap();
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: http.fetch, autoRecall: false });
    const seen: unknown[][] = [];
    await generateText({ model: memory.model(mockModel(seen)), prompt: 'hi' });
    await memory.flush();
    expect(http.calls.some((c) => c.url.startsWith('/v1/context/'))).toBe(false);
    expect(render(seen[0]!).join('\n')).not.toContain('synap_context');
    expect(writtenTurns(http.calls)).toHaveLength(2);
  });

  it('providerOptions.synap overrides the user, conversation and save flag per call', async () => {
    const http = stubSynap();
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'default-user', baseUrl: BASE, fetch: http.fetch });
    const model = memory.model(mockModel());
    await generateText({
      model, prompt: 'hi',
      providerOptions: { synap: { userId: 'slack:U42', conversationId: 'thread-9' } },
    });
    await generateText({ model, prompt: 'not saved', providerOptions: { synap: { save: false } } });
    await memory.flush();

    const saves = http.calls.filter((c) => c.url === '/v1/conversations/messages');
    expect(saves).toHaveLength(2);
    for (const s of saves) {
      expect(s.body).toMatchObject({ user_id: 'slack:U42', conversation_id: 'thread-9' });
    }
    // A named conversation is recalled at conversation scope, with its compaction read.
    expect(http.calls.some((c) => c.url === '/v1/context/conversation/fetch')).toBe(true);
    expect(http.calls.some((c) => c.url.includes('/v1/conversations/thread-9/context-for-prompt'))).toBe(true);
  });

  it('without a conversationId, one is minted per user and reused across calls', async () => {
    const http = stubSynap();
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: http.fetch });
    const model = memory.model(mockModel());
    await generateText({ model, prompt: 'one' });
    await generateText({ model, prompt: 'two' });
    await memory.flush();
    const ids = new Set(http.calls.filter((c) => c.url === '/v1/conversations/messages').map((c) => c.body?.['conversation_id']));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toMatch(/^vercel-ai:/);
    // Not a named conversation: no compaction read, user-scope recall.
    expect(http.calls.some((c) => c.url.includes('context-for-prompt'))).toBe(false);
  });

  it('every request carries the integration name and version in User-Agent, and never logs the key', async () => {
    const http = stubSynap();
    const memory = synapMemory({ apiKey: 'sk-secret-123', userId: 'u1', baseUrl: BASE, fetch: http.fetch });
    await generateText({ model: memory.model(mockModel()), prompt: 'hi' });
    await memory.flush();
    expect(http.calls.length).toBeGreaterThan(0);
    for (const c of http.calls) expect(c.headers['User-Agent']).toBe('@maximem/synap-vercel-adk/1.0.0');
    expect(warnings().join('\n')).not.toContain('sk-secret-123');
  });
});

describe('C-T5: identity modes', () => {
  it('equals_customer: a configured customerId is dropped, with one warning, and never sent', async () => {
    const http = stubSynap({ isolation: 'equals_customer' });
    const memory = synapMemory({
      apiKey: 'sk-test', userId: 'u1', customerId: 'acme', baseUrl: BASE, fetch: http.fetch,
    });
    const model = memory.model(mockModel());
    await generateText({ model, prompt: 'one' });
    await generateText({ model, prompt: 'two' });
    const tools = memory.tools();
    await tools.synap_store.execute!({ content: 'likes tea' }, { toolCallId: 't', messages: [], context: {} } as never);
    await memory.flush();

    const dropped = warnings().filter((w) => w.includes('customerId is ignored'));
    expect(dropped).toHaveLength(1);
    for (const c of http.calls) {
      if (!c.body) continue;
      expect(c.body['customer_id'] ?? '').toBe('');
    }
    expect(writtenTurns(http.calls)).toHaveLength(4);
  });

  it('equals_customer: whoami is read once per process, at first use, not at construction', async () => {
    const http = stubSynap({ isolation: 'equals_customer' });
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: http.fetch });
    expect(http.calls).toHaveLength(0);
    const model = memory.model(mockModel());
    await generateText({ model, prompt: 'one' });
    await generateText({ model, prompt: 'two' });
    // A second instance with the same key reuses the cached mode.
    const again = synapMemory({ apiKey: 'sk-test', userId: 'u2', baseUrl: BASE, fetch: http.fetch });
    await generateText({ model: again.model(mockModel()), prompt: 'three' });
    expect(http.calls.filter((c) => c.url === '/api/v1/auth/whoami')).toHaveLength(1);
  });

  it('strict with customerId: customer_id goes on every recall and save', async () => {
    const http = stubSynap({ isolation: 'strict' });
    const memory = synapMemory({
      apiKey: 'sk-test', userId: 'u1', customerId: 'acme', baseUrl: BASE, fetch: http.fetch,
    });
    await generateText({ model: memory.model(mockModel()), prompt: 'hi' });
    await memory.flush();
    const fetchCall = http.calls.find((c) => c.url === '/v1/context/user/fetch')!;
    expect(fetchCall.body).toMatchObject({ user_id: 'u1', customer_id: 'acme' });
    for (const c of http.calls.filter((x) => x.url === '/v1/conversations/messages')) {
      expect(c.body).toMatchObject({ user_id: 'u1', customer_id: 'acme' });
    }
  });

  it('strict without customerId: the first call fails with a message naming customerId, and nothing is sent', async () => {
    const http = stubSynap({ isolation: 'strict' });
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: http.fetch });
    const seen: unknown[][] = [];
    const err = await generateText({ model: memory.model(mockModel(seen)), prompt: 'hi' }).catch((e) => e);
    expect(err).toBeInstanceOf(SynapConfigError);
    expect(String(err.message)).toContain('customerId');
    expect(seen).toHaveLength(0);
    await memory.flush();
    expect(http.calls.map((c) => c.url)).toEqual(['/api/v1/auth/whoami']);
    // ready() reports the same at startup, for apps that want to check early.
    await expect(memory.ready()).rejects.toBeInstanceOf(SynapConfigError);
  });

  it('strict: a per-call customerId satisfies the rule', async () => {
    const http = stubSynap({ isolation: 'strict' });
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: http.fetch });
    await generateText({
      model: memory.model(mockModel()), prompt: 'hi', providerOptions: { synap: { customerId: 'acme' } },
    });
    await memory.flush();
    expect(writtenTurns(http.calls)).toHaveLength(2);
  });

  it('isolation unknown (whoami without the field): ids are sent as configured', async () => {
    const http = stubSynap();
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', customerId: 'acme', baseUrl: BASE, fetch: http.fetch });
    await generateText({ model: memory.model(mockModel()), prompt: 'hi' });
    await memory.flush();
    expect(http.calls.find((c) => c.url === '/v1/conversations/messages')!.body).toMatchObject({ customer_id: 'acme' });
  });
});

describe('configuration errors are caught at construction', () => {
  const saved = process.env['SYNAP_API_KEY'];
  afterEach(() => {
    if (saved === undefined) delete process.env['SYNAP_API_KEY'];
    else process.env['SYNAP_API_KEY'] = saved;
  });

  it('no API key anywhere', () => {
    delete process.env['SYNAP_API_KEY'];
    expect(() => synapMemory({ apiKey: undefined, userId: 'u1' })).toThrow(/SYNAP_API_KEY/);
  });

  it('the API key falls back to SYNAP_API_KEY', () => {
    process.env['SYNAP_API_KEY'] = 'sk-env';
    expect(() => synapMemory({ userId: 'u1' })).not.toThrow();
  });

  it('no userId', () => {
    expect(() => synapMemory({ apiKey: 'sk', userId: '' })).toThrow(/userId/);
  });
});
