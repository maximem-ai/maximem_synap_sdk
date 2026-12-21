/**
 * F-T1: hooks, tools, capability and identity rules, against a fake plugin API
 * and a fake Synap server.
 */
import { describe, expect, it } from 'vitest';
import plugin, { createSynapPlugin, registerSynap } from '../index.js';
import { ENV, exchange, fakeApi, fakeSynap, hookCtx, settle } from './helpers.js';

function setup(pluginConfig: Record<string, unknown> = {}, isolation: string | undefined = 'equals_customer', routes = {}, config?: any) {
  const server = fakeSynap(routes, isolation);
  const api = fakeApi({ pluginConfig, ...(config ? { config } : {}) });
  const rt = registerSynap(api, { fetchImpl: server.fetchImpl, env: ENV });
  return { api, server, rt };
}

const recallCtx = (over: Record<string, unknown> = {}) => hookCtx(over);

describe('plugin entry', () => {
  it('default export has the definePluginEntry shape', () => {
    expect(plugin.id).toBe('synap');
    expect(plugin.kind).toBe('memory');
    expect(typeof plugin.register).toBe('function');
    expect((plugin.configSchema as any).properties.apiKey.type).toBe('string');
  });

  it('createSynapPlugin().register wires everything through the api', () => {
    const server = fakeSynap();
    const api = fakeApi();
    createSynapPlugin({ fetchImpl: server.fetchImpl, env: ENV }).register(api);
    expect([...api.hooks.keys()].sort()).toEqual(['agent_end', 'before_prompt_build']);
  });
});

describe('registration', () => {
  it('registers both hooks, search and store tools, the memory capability and a service', () => {
    const { api } = setup();
    expect([...api.hooks.keys()].sort()).toEqual(['agent_end', 'before_prompt_build']);
    expect([...api.toolFactories.keys()].sort()).toEqual(['memory_search', 'memory_store']);
    expect(api.capability?.recallToolNames).toEqual(['memory_search']);
    expect(api.services.map((s) => s.id)).toEqual(['synap']);
  });

  it('registers memory_forget only when enableForget is true', () => {
    expect([...setup({ enableForget: true }).api.toolFactories.keys()].sort())
      .toEqual(['memory_forget', 'memory_search', 'memory_store']);
  });

  it('registers nothing and logs one error on a bad config', () => {
    const api = fakeApi({ pluginConfig: { userIdTemplate: '{channel}' } });
    const rt = registerSynap(api, { fetchImpl: fakeSynap().fetchImpl, env: ENV });
    expect(rt).toBeUndefined();
    expect(api.hooks.size).toBe(0);
    expect(api.toolFactories.size).toBe(0);
    expect(api.logs.filter((l) => l.level === 'error')).toHaveLength(1);
  });

  it('registers nothing without an API key, and says where to set it', () => {
    const api = fakeApi();
    registerSynap(api, { fetchImpl: fakeSynap().fetchImpl, env: {} });
    expect(api.hooks.size).toBe(0);
    expect(api.logs[0]?.message).toContain('SYNAP_API_KEY');
  });

  it('the prompt section mentions only the tools this turn can call', () => {
    const { api } = setup();
    expect(api.capability!.promptBuilder!({ availableTools: new Set() })).toEqual([]);
    const lines = api.capability!.promptBuilder!({ availableTools: new Set(['memory_search']) }).join('\n');
    expect(lines).toContain('memory_search');
    expect(lines).not.toContain('memory_store');
  });

  it('makes no network call at registration', () => {
    const { server } = setup();
    expect(server.calls).toHaveLength(0);
  });
});

describe('before_prompt_build (auto-recall)', () => {
  it('recalls for the resolved sender and prepends a block', async () => {
    const { api, server } = setup({}, 'equals_customer', {
      '/v1/context/user/fetch': () => ({ json: { context: { facts: [{ content: 'Likes green tea' }], preferences: [{ content: 'Prefers short answers' }] } } }),
    });
    const out = await api.hooks.get('before_prompt_build')!({ prompt: 'envelope + what tea?', currentUserMessage: 'what tea do I like?', messages: [] }, recallCtx()) as any;
    expect(out.prependContext).toContain('<synap-memory>');
    expect(out.prependContext).toContain('Likes green tea');
    expect(out.prependContext).toContain('Prefers short answers');
    const call = server.of('/v1/context/user/fetch')[0]!;
    expect(call.body.user_id).toBe('telegram:111');
    expect(call.body.search_query).toEqual(['what tea do I like?']);
    expect(call.body).not.toHaveProperty('customer_id');
    expect(call.headers['Authorization']).toBe('Bearer synap_test_key');
    expect(call.headers['User-Agent']).toMatch(/^maximem-openclaw-synap\//);
  });

  it('falls back to event.prompt when currentUserMessage is absent', async () => {
    const { api, server } = setup();
    await api.hooks.get('before_prompt_build')!({ prompt: 'hello there', messages: [] }, recallCtx());
    expect(server.of('/v1/context/user/fetch')[0]!.body.search_query).toEqual(['hello there']);
  });

  it('returns nothing when there are no memories', async () => {
    const { api } = setup();
    expect(await api.hooks.get('before_prompt_build')!({ prompt: 'hi', messages: [] }, recallCtx())).toBeUndefined();
  });

  it('does nothing when autoRecall is off', async () => {
    const { api, server } = setup({ autoRecall: false });
    await api.hooks.get('before_prompt_build')!({ prompt: 'hi', messages: [] }, recallCtx());
    expect(server.calls).toHaveLength(0);
  });

  it('reads the account mode once per process', async () => {
    const { api, server } = setup();
    for (let i = 0; i < 3; i++) await api.hooks.get('before_prompt_build')!({ prompt: 'hi', messages: [] }, recallCtx());
    expect(server.of('/api/v1/auth/whoami')).toHaveLength(1);
    expect(server.of('/v1/context/user/fetch')).toHaveLength(3);
  });

  it('isolates two senders on two channels', async () => {
    const { api, server } = setup();
    const h = api.hooks.get('before_prompt_build')!;
    await h({ prompt: 'q', messages: [] }, recallCtx());
    await h({ prompt: 'q', messages: [] }, recallCtx({ channel: 'discord', senderId: '999', chatId: '999' }));
    expect(server.of('/v1/context/user/fetch').map((c) => c.body.user_id)).toEqual(['telegram:111', 'discord:999']);
  });

  it('respects identityLinks: one person on two channels is one user', async () => {
    const config = {
      session: { dmScope: 'per-channel-peer', identityLinks: { alice: ['telegram:111', 'discord:999'] } },
      plugins: { entries: { synap: { hooks: { allowConversationAccess: true } } } },
    };
    const { api, server } = setup({}, 'equals_customer', {}, config);
    const h = api.hooks.get('before_prompt_build')!;
    await h({ prompt: 'q', messages: [] }, recallCtx());
    await h({ prompt: 'q', messages: [] }, recallCtx({ channel: 'discord', senderId: '999' }));
    expect(server.of('/v1/context/user/fetch').map((c) => c.body.user_id)).toEqual(['linked:alice', 'linked:alice']);
  });

  it('maps owner-private audience to ownerUserId', async () => {
    const { api, server } = setup({ ownerUserId: 'owner-1' });
    await api.hooks.get('before_prompt_build')!({ prompt: 'q', messages: [] },
      recallCtx({ senderId: undefined, channel: undefined, memoryAudience: { kind: 'owner-private', agentId: 'main' } }));
    expect(server.of('/v1/context/user/fetch')[0]!.body.user_id).toBe('owner-1');
  });

  it('skips a turn with no identifiable sender, logging once', async () => {
    const { api, server } = setup();
    const h = api.hooks.get('before_prompt_build')!;
    await h({ prompt: 'q', messages: [] }, recallCtx({ senderId: undefined }));
    await h({ prompt: 'q', messages: [] }, recallCtx({ senderId: undefined }));
    expect(server.of('/v1/context/user/fetch')).toHaveLength(0);
    expect(api.logs.filter((l) => l.message.includes('no identifiable sender'))).toHaveLength(1);
  });

  it('skips cron and heartbeat runs without any call', async () => {
    const { api, server } = setup();
    await api.hooks.get('before_prompt_build')!({ prompt: 'q', messages: [] }, recallCtx({ trigger: 'cron', senderId: undefined }));
    expect(server.calls).toHaveLength(0);
  });
});

describe('agent_end (auto-capture)', () => {
  it('returns at once and saves the last exchange in the background', async () => {
    const { api, server } = setup();
    const ret = api.hooks.get('agent_end')!(exchange('I live in Pune', 'Noted, Pune.'), recallCtx());
    expect(ret).toBeUndefined(); // not a promise: the reply never waits
    await settle();
    const msgs = server.of('/v1/conversations/messages');
    expect(msgs.map((m) => [m.body.role, m.body.content])).toEqual([['user', 'I live in Pune'], ['assistant', 'Noted, Pune.']]);
    expect(msgs[0]!.body.user_id).toBe('telegram:111');
    expect(msgs[0]!.body.conversation_id).toBe('openclaw:agent:main:telegram:direct:111:telegram:111');
    expect(msgs[0]!.body.session_id).toBe('sess-1');
    expect(msgs[0]!.body.metadata).toMatchObject({ source: 'openclaw', channel: 'telegram', agent_id: 'main' });
    expect(msgs[0]!.body).not.toHaveProperty('customer_id');
  });

  it('removes the recalled block from the saved user message', async () => {
    const { api, server } = setup();
    api.hooks.get('agent_end')!(exchange('<synap-memory>\n- (fact) x\n</synap-memory>\nreal question', 'answer'), recallCtx());
    await settle();
    expect(server.of('/v1/conversations/messages')[0]!.body.content).toBe('real question');
  });

  it('gives two speakers in one group session separate conversations', async () => {
    const { api, server } = setup();
    const group = { sessionKey: 'agent:main:telegram:group:-100', chatId: '-100' };
    api.hooks.get('agent_end')!(exchange('a', 'b'), recallCtx({ ...group, senderId: '1' }));
    api.hooks.get('agent_end')!(exchange('c', 'd'), recallCtx({ ...group, senderId: '2' }));
    await settle();
    const convs = new Set(server.of('/v1/conversations/messages').map((m) => m.body.conversation_id));
    expect(convs.size).toBe(2);
  });

  it('does not save failed runs, or when autoCapture is off', async () => {
    const a = setup();
    a.api.hooks.get('agent_end')!({ ...exchange('x', 'y'), success: false }, recallCtx());
    const b = setup({ autoCapture: false });
    b.api.hooks.get('agent_end')!(exchange('x', 'y'), recallCtx());
    await settle();
    expect(a.server.of('/v1/conversations/messages')).toHaveLength(0);
    expect(b.server.calls).toHaveLength(0);
  });

  it('does not save a turn with no sender', async () => {
    const { api, server } = setup();
    api.hooks.get('agent_end')!(exchange('x', 'y'), recallCtx({ senderId: undefined }));
    await settle();
    expect(server.of('/v1/conversations/messages')).toHaveLength(0);
  });

  it('flushes pending saves when the service stops', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { api, rt } = setup({}, 'equals_customer', {
      '/v1/conversations/messages': async () => { await gate; return { json: {} }; },
    });
    api.hooks.get('agent_end')!(exchange('x', 'y'), recallCtx());
    await settle();
    expect(rt!.pending.size).toBe(1);
    setTimeout(release, 10);
    await api.services[0]!.stop!({});
    expect(rt!.pending.size).toBe(0);
  });
});

describe('account modes', () => {
  it('B2C: a configured customer id is dropped with one warning', async () => {
    const { api, server } = setup({ customerIdSource: 'static', customerId: 'acme' }, 'equals_customer');
    const h = api.hooks.get('before_prompt_build')!;
    await h({ prompt: 'q', messages: [] }, recallCtx());
    await h({ prompt: 'q', messages: [] }, recallCtx());
    api.hooks.get('agent_end')!(exchange('x', 'y'), recallCtx());
    await settle();
    for (const c of server.calls.filter((c) => c.method === 'POST')) expect(c.body).not.toHaveProperty('customer_id');
    expect(api.logs.filter((l) => l.message.includes('individual-user Synap account'))).toHaveLength(1);
  });

  it('strict with a static customer sends customer_id on recall and save', async () => {
    const { api, server } = setup({ customerIdSource: 'static', customerId: 'acme' }, 'strict');
    await api.hooks.get('before_prompt_build')!({ prompt: 'q', messages: [] }, recallCtx());
    api.hooks.get('agent_end')!(exchange('x', 'y'), recallCtx());
    await settle();
    expect(server.of('/v1/context/user/fetch')[0]!.body.customer_id).toBe('acme');
    expect(server.of('/v1/conversations/messages')[0]!.body.customer_id).toBe('acme');
  });

  it('strict with customerIdSource channel uses the chat id', async () => {
    const { api, server } = setup({ customerIdSource: 'channel' }, 'strict');
    await api.hooks.get('before_prompt_build')!({ prompt: 'q', messages: [] }, recallCtx({ chatId: '-100777' }));
    expect(server.of('/v1/context/user/fetch')[0]!.body.customer_id).toBe('telegram:-100777');
  });

  it('strict with no customer source fails at startup naming the key, and memory stays off', async () => {
    const { api, server } = setup({}, 'strict');
    await expect(api.services[0]!.start({})).rejects.toThrow('plugins.entries.synap.config.customerIdSource');
    expect(api.logs.filter((l) => l.level === 'error')).toHaveLength(1);
    const out = await api.hooks.get('before_prompt_build')!({ prompt: 'q', messages: [] }, recallCtx());
    expect(out).toBeUndefined();
    api.hooks.get('agent_end')!(exchange('x', 'y'), recallCtx());
    await settle();
    expect(server.of('/v1/context/user/fetch')).toHaveLength(0);
    expect(server.of('/v1/conversations/messages')).toHaveLength(0);
    const tool = api.tool('memory_search', { messageChannel: 'telegram', requesterSenderId: '111' })!;
    await expect(tool.execute('t1', { query: 'x' })).rejects.toThrow('customerIdSource');
  });

  it('strict found on the first turn (no service start) still stops memory, logging once', async () => {
    const { api, server } = setup({}, 'strict');
    const h = api.hooks.get('before_prompt_build')!;
    await h({ prompt: 'q', messages: [] }, recallCtx());
    await h({ prompt: 'q', messages: [] }, recallCtx());
    expect(server.of('/v1/context/user/fetch')).toHaveLength(0);
    expect(api.logs.filter((l) => l.level === 'error')).toHaveLength(1);
  });

  it('service start succeeds on a B2C account', async () => {
    const { api } = setup();
    await expect(api.services[0]!.start({})).resolves.toBeUndefined();
  });
});

describe('tools', () => {
  const tctx = { messageChannel: 'telegram', requesterSenderId: '111', sessionKey: 'agent:main:telegram:direct:111' };

  it('are not offered to a turn with no sender', () => {
    const { api } = setup({ enableForget: true });
    for (const name of ['memory_search', 'memory_store', 'memory_forget']) {
      expect(api.tool(name, { messageChannel: 'telegram' })).toBeNull();
    }
  });

  it('memory_search searches the caller\'s memory in accurate mode', async () => {
    const { api, server } = setup({}, 'equals_customer', {
      '/v1/context/user/fetch': () => ({ json: { context: { facts: [{ content: 'Works at Acme' }] } } }),
    });
    const r = await api.tool('memory_search', tctx)!.execute('t1', { query: 'job', limit: 3 });
    expect(r.content[0]!.text).toContain('Works at Acme');
    const body = server.of('/v1/context/user/fetch')[0]!.body;
    expect(body).toMatchObject({ user_id: 'telegram:111', mode: 'accurate', max_results: 3 });
  });

  it('memory_store creates a memory for the caller', async () => {
    const { api, server } = setup();
    const r = await api.tool('memory_store', tctx)!.execute('t1', { text: 'Allergic to peanuts' });
    expect(r.details).toEqual({ ingestionId: 'ing_1' });
    expect(server.of('/api/v1/memories/create')[0]!.body).toMatchObject({
      document: 'Allergic to peanuts', user_id: 'telegram:111', customer_id: null,
    });
  });

  it('memory_forget deletes only within the caller\'s user', async () => {
    const { api, server } = setup({ enableForget: true });
    const r = await api.tool('memory_forget', tctx)!.execute('t1', { description: 'my address' });
    expect(r.content[0]!.text).toBe('Forgot 1 memories.');
    expect(server.of('/api/v1/memories/forget')[0]!.body).toMatchObject({
      description: 'my address', user_id: 'telegram:111', mode: 'direct',
    });
  });

  it('memory_forget validates the description length', async () => {
    const { api } = setup({ enableForget: true });
    await expect(api.tool('memory_forget', tctx)!.execute('t1', { description: 'ab' })).rejects.toThrow('3 to 500');
  });

  it('raise a readable tool error when Synap fails', async () => {
    const { api } = setup({}, 'equals_customer', { '/api/v1/memories/create': () => ({ status: 500, json: { detail: 'boom' } }) });
    await expect(api.tool('memory_store', tctx)!.execute('t1', { text: 'x' })).rejects.toThrow(/Synap save failed: .*HTTP 500/);
  });

  it('reject empty input', async () => {
    const { api } = setup();
    await expect(api.tool('memory_search', tctx)!.execute('t1', { query: ' ' })).rejects.toThrow('query is required');
    await expect(api.tool('memory_store', tctx)!.execute('t1', {})).rejects.toThrow('text is required');
  });

  it('respect identityLinks and owner-private like the hooks', async () => {
    const config = {
      session: { dmScope: 'per-channel-peer', identityLinks: { alice: ['telegram:111'] } },
      plugins: { entries: { synap: { hooks: { allowConversationAccess: true } } } },
    };
    const { api, server } = setup({ ownerUserId: 'owner-1' }, 'equals_customer', {}, config);
    await api.tool('memory_search', tctx)!.execute('t1', { query: 'q' });
    await api.tool('memory_search', { memoryAudience: { kind: 'owner-private', agentId: 'main' } })!.execute('t2', { query: 'q' });
    expect(server.of('/v1/context/user/fetch').map((c) => c.body.user_id)).toEqual(['linked:alice', 'owner-1']);
  });
});

describe('secrets', () => {
  it('never writes the API key to the log', async () => {
    const { api } = setup({}, 'equals_customer', { '/v1/context/user/fetch': () => ({ status: 401, json: { detail: 'bad key' } }) });
    await api.hooks.get('before_prompt_build')!({ prompt: 'q', messages: [] }, recallCtx());
    expect(api.logs.length).toBeGreaterThan(0);
    for (const l of api.logs) expect(l.message).not.toContain('synap_test_key');
  });
});
