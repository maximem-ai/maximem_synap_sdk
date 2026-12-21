/**
 * memory.tools(): synap_search and synap_store (ported from synap-eve's tools,
 * which are SDK-backed; these call HTTP directly), and synap_forget, which is
 * off unless enableForget is set.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { synapMemory, SynapToolError } from '../index.js';
import { resetIsolationCache } from '../identity.js';
import { BASE, stubSynap } from './helpers/v4.js';

const opts = { toolCallId: 't', messages: [], context: {} } as never;

beforeEach(() => {
  resetIsolationCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('the tool set', () => {
  it('is synap_search and synap_store by default; forget only when enabled', () => {
    const http = stubSynap();
    const off = synapMemory({ apiKey: 'sk', userId: 'u1', baseUrl: BASE, fetch: http.fetch }).tools();
    expect(Object.keys(off).sort()).toEqual(['synap_search', 'synap_store']);
    const on = synapMemory({ apiKey: 'sk', userId: 'u1', baseUrl: BASE, fetch: http.fetch, enableForget: true }).tools();
    expect(Object.keys(on).sort()).toEqual(['synap_forget', 'synap_search', 'synap_store']);
  });

  it('each tool has a description and an input schema', () => {
    const http = stubSynap();
    const tools = synapMemory({ apiKey: 'sk', userId: 'u1', baseUrl: BASE, fetch: http.fetch, enableForget: true }).tools();
    for (const t of Object.values(tools)) {
      expect(t.description).toBeTruthy();
      expect(t.inputSchema).toBeTruthy();
      expect(typeof t.execute).toBe('function');
    }
  });
});

describe('synap_search', () => {
  it('searches the user\'s memory (user scope, accurate mode) and returns the items as text', async () => {
    const http = stubSynap({ facts: ['Favorite editor is Neovim', 'Lives in Lisbon'] });
    const tools = synapMemory({ apiKey: 'sk', userId: 'u1', baseUrl: BASE, fetch: http.fetch }).tools();
    const out = await tools.synap_search.execute!({ query: 'editor', maxResults: 3 }, opts);
    expect(out).toEqual({
      formattedContext: expect.stringContaining('Favorite editor is Neovim'),
      available: true,
    });
    expect((out as { formattedContext: string }).formattedContext).not.toContain('<synap_context>');
    const call = http.calls.find((c) => c.url === '/v1/context/user/fetch')!;
    expect(call.body).toMatchObject({ user_id: 'u1', search_query: ['editor'], max_results: 3, mode: 'accurate' });
  });

  it('an empty query returns unavailable without a request', async () => {
    const http = stubSynap();
    const tools = synapMemory({ apiKey: 'sk', userId: 'u1', baseUrl: BASE, fetch: http.fetch }).tools();
    await expect(tools.synap_search.execute!({ query: '  ' }, opts)).resolves.toEqual({ formattedContext: '', available: false });
    expect(http.calls.some((c) => c.url.startsWith('/v1/context/'))).toBe(false);
  });

  it('memory.tools({ userId }) acts for that user', async () => {
    const http = stubSynap();
    const tools = synapMemory({ apiKey: 'sk', userId: 'u1', baseUrl: BASE, fetch: http.fetch }).tools({ userId: 'u2' });
    await tools.synap_search.execute!({ query: 'x' }, opts);
    expect(http.calls.find((c) => c.url === '/v1/context/user/fetch')!.body).toMatchObject({ user_id: 'u2' });
  });
});

describe('synap_store', () => {
  it('posts the content to memories/create as the JS SDK builds the body', async () => {
    const http = stubSynap();
    const tools = synapMemory({ apiKey: 'sk', userId: 'u1', baseUrl: BASE, fetch: http.fetch }).tools();
    const out = await tools.synap_store.execute!({ content: ' likes tea ', metadata: { k: 'v' } }, opts);
    expect(out).toEqual({ recorded: true, ingestionId: 'ing_1' });
    const call = http.calls.find((c) => c.url === '/api/v1/memories/create')!;
    expect(call.body).toEqual({
      document: 'likes tea',
      document_type: 'ai-chat-conversation',
      document_id: null,
      document_created_at: null,
      user_id: 'u1',
      customer_id: null,
      scope: null,
      mode: 'long-range',
      metadata: { source: 'vercel_ai_sdk', k: 'v' },
    });
  });

  it('empty content is a tool error', async () => {
    const http = stubSynap();
    const tools = synapMemory({ apiKey: 'sk', userId: 'u1', baseUrl: BASE, fetch: http.fetch }).tools();
    await expect(tools.synap_store.execute!({ content: '' }, opts)).rejects.toBeInstanceOf(SynapToolError);
  });

  it('strict account without customerId: a tool error naming customerId', async () => {
    const http = stubSynap({ isolation: 'strict' });
    const tools = synapMemory({ apiKey: 'sk', userId: 'u1', baseUrl: BASE, fetch: http.fetch }).tools();
    await expect(tools.synap_store.execute!({ content: 'x' }, opts)).rejects.toThrow(/customerId/);
    // search degrades instead
    await expect(tools.synap_search.execute!({ query: 'x' }, opts)).resolves.toEqual({ formattedContext: '', available: false });
  });

  it('strict account with customerId: sent on the store', async () => {
    const http = stubSynap({ isolation: 'strict' });
    const tools = synapMemory({ apiKey: 'sk', userId: 'u1', customerId: 'acme', baseUrl: BASE, fetch: http.fetch }).tools();
    await tools.synap_store.execute!({ content: 'x' }, opts);
    expect(http.calls.find((c) => c.url === '/api/v1/memories/create')!.body).toMatchObject({ customer_id: 'acme' });
  });
});

describe('synap_forget (opt-in)', () => {
  it('forgets by description in direct mode, for the configured user', async () => {
    const http = stubSynap();
    const tools = synapMemory({ apiKey: 'sk', userId: 'u1', baseUrl: BASE, fetch: http.fetch, enableForget: true }).tools();
    const out = await tools.synap_forget!.execute!({ description: 'my old address' }, opts);
    expect(out).toEqual({ status: 'deleted', deletedCount: 1 });
    expect(http.calls.find((c) => c.url === '/api/v1/memories/forget')!.body).toEqual({
      description: 'my old address', user_id: 'u1', customer_id: null, scope: null, mode: 'direct',
    });
  });

  it('refuses a description outside 3 to 500 characters without a request', async () => {
    const http = stubSynap();
    const tools = synapMemory({ apiKey: 'sk', userId: 'u1', baseUrl: BASE, fetch: http.fetch, enableForget: true }).tools();
    await expect(tools.synap_forget!.execute!({ description: 'ab' }, opts)).rejects.toBeInstanceOf(SynapToolError);
    expect(http.calls.some((c) => c.url.includes('forget'))).toBe(false);
  });
});
