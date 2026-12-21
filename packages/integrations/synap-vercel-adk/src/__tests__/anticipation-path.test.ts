/**
 * Streaming anticipation (opt-in) and the compaction splice, through the AI
 * SDK's own generateText/streamText over MockLanguageModelV4. Ported from the
 * 0.x default-path suite: in 1.0 the gRPC stream is no longer the default, it
 * is what `synapAnticipation()` turns on. Against a real local gRPC `Listen`
 * server; HTTP is a stubbed fetch.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { generateText, streamText, tool, jsonSchema, stepCountIs } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { synapMemory, type SynapMemory, type SynapMemoryConfig } from '../index.js';
import { synapAnticipation } from '../anticipation.js';
import { resetIsolationCache } from '../identity.js';
import { startGrpcServer, type TestServer } from './helpers/grpc-server.js';
import {
  BASE, genResult, mockModel, render, stubSynap, until, writtenTurns, type HttpCall,
} from './helpers/v4.js';

const history = (n: number) => Array.from({ length: n }, (_, i) => [
  { role: 'user' as const, content: `earlier user ${i + 1}` },
  { role: 'assistant' as const, content: `earlier assistant ${i + 1}` },
]).flat();

const COMPACTION = {
  available: true, compaction_id: 'cmp_1',
  context_block: '## Conversation so far (compacted)\nLisbon trip, prefers trains.',
  recent_messages: [{ role: 'user', content: 'earlier user 4' }, { role: 'assistant', content: 'earlier assistant 4' }],
};

beforeEach(() => {
  resetIsolationCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('with synapAnticipation(): turns go on the gRPC stream', () => {
  let server: TestServer;
  let http: { fetch: typeof fetch; calls: HttpCall[] };
  const memories: SynapMemory[] = [];

  const make = (extra: Partial<SynapMemoryConfig> = {}, port?: number): SynapMemory => {
    const m = synapMemory({
      apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: http.fetch,
      anticipation: synapAnticipation({ grpcHost: '127.0.0.1', grpcPort: port ?? server.port, grpcUseTls: false }),
      ...extra,
    });
    memories.push(m);
    return m;
  };
  const restWrites = () => http.calls.filter((c) => c.url === '/v1/conversations/messages');

  beforeEach(async () => {
    http = stubSynap();
    server = await startGrpcServer();
  });
  afterEach(async () => {
    for (const m of memories.splice(0)) await m.close();
    await server.close();
  });

  it('the first call opens the stream and the turn goes on it, not over REST', async () => {
    const memory = make({ customerId: 'c1', conversationId: 'conv-1' });
    await generateText({ model: memory.model(mockModel()), messages: [{ role: 'user', content: 'hello there' }] });
    await until(() => server.events.length >= 2);
    await memory.flush();

    expect(server.streams()).toBe(1);
    expect(server.events.map((e) => [e['event_type'], e['role'], e['content']])).toEqual([
      ['user_message', 'user', 'hello there'],
      ['assistant_message', 'assistant', 'the reply'],
    ]);
    expect(server.events[0]).toMatchObject({ conversation_id: 'conv-1', user_id: 'u1', customer_id: 'c1' });
    // Never both.
    expect(restWrites()).toHaveLength(0);
  });

  it('streamText takes the same path and records the accumulated reply', async () => {
    const memory = make({ conversationId: 'conv-1' });
    const result = streamText({ model: memory.model(mockModel()), messages: [{ role: 'user', content: 'hi' }] });
    expect(await result.text).toBe('streamed reply');
    await until(() => server.events.length >= 2);
    expect(server.events.map((e) => [e['event_type'], e['content']])).toEqual([
      ['user_message', 'hi'], ['assistant_message', 'streamed reply'],
    ]);
    expect(restWrites()).toHaveLength(0);
  });

  it('records only the new turn, not the history the caller resends', async () => {
    const memory = make({ conversationId: 'conv-1' });
    await generateText({ model: memory.model(mockModel()), messages: [...history(5), { role: 'user', content: 'newest' }] });
    await until(() => server.events.length >= 2);
    await memory.flush();
    expect(server.events.map((e) => e['content'])).toEqual(['newest', 'the reply']);
  });

  it('concurrent first calls share one stream', async () => {
    const memory = make();
    const model = memory.model(mockModel());
    await Promise.all([
      generateText({ model, prompt: 'a', providerOptions: { synap: { userId: 'u1', conversationId: 'conv-a' } } }),
      generateText({ model, prompt: 'b', providerOptions: { synap: { userId: 'u2', conversationId: 'conv-b' } } }),
    ]);
    await until(() => server.events.length >= 4);
    expect(server.streams()).toBe(1);
    expect(server.events).toHaveLength(4);
  });

  it('an unreachable gRPC host falls back to REST, without failing the call, and is not retried at once', async () => {
    const dead = await startGrpcServer();
    const deadPort = dead.port;
    await dead.close();
    const memory = make({ conversationId: 'conv-1' }, deadPort);
    const model = memory.model(mockModel());

    const r1 = await generateText({ model, prompt: 'one' });
    expect(r1.text).toBe('the reply');
    await until(() => restWrites().length >= 2, 15_000);
    const warns = () => (console.warn as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter((c) => String(c[0]).includes('gRPC stream'));
    expect(warns()).toHaveLength(1);

    await generateText({ model, prompt: 'two' });
    await until(() => restWrites().length >= 4);
    expect(warns()).toHaveLength(1); // cooldown: the second call did not try again
    expect(writtenTurns(http.calls)).toEqual([
      ['user', 'one'], ['assistant', 'the reply'], ['user', 'two'], ['assistant', 'the reply'],
    ]);
  }, 20_000);

  it('tool calls and tool results go on the stream, each once, over a multi-step turn', async () => {
    const memory = make({ conversationId: 'conv-1' });
    let step = 0;
    const model = memory.model(new MockLanguageModelV4({
      modelId: 'mock-1',
      doGenerate: async () => (step++ === 0
        ? genResult('', [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'lookup', input: '{"id":"A-1"}' }])
        : genResult('Shipped.')),
    }));

    await generateText({
      model, stopWhen: stepCountIs(3),
      tools: {
        lookup: tool({
          description: 'x',
          inputSchema: jsonSchema<{ id: string }>({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }),
          execute: async () => ({ status: 'shipped' }),
        }),
      },
      messages: [{ role: 'user', content: 'where is my order?' }],
    });
    await until(() => server.events.some((e) => e['event_type'] === 'tool_result'));
    await memory.flush();
    await new Promise((r) => setTimeout(r, 50));

    const types = server.events.map((e) => e['event_type']);
    expect(types.filter((t) => t === 'user_message')).toHaveLength(1);
    expect(types.filter((t) => t === 'tool_call')).toHaveLength(1);
    expect(server.events.find((e) => e['event_type'] === 'tool_call'))
      .toMatchObject({ tool_name: 'lookup', tool_call_id: 'call_1', tool_args_json: '{"id":"A-1"}' });
    const result = server.events.find((e) => e['event_type'] === 'tool_result')!;
    expect(result).toMatchObject({ role: 'tool', tool_call_id: 'call_1', tool_name: 'lookup', tool_result_json: '{"status":"shipped"}' });
    expect(types.filter((t) => t === 'tool_result')).toHaveLength(1);
  });
});

describe('without synapAnticipation(): HTTP only', () => {
  it('no stream is opened; turns go over REST', async () => {
    const server = await startGrpcServer();
    try {
      const http = stubSynap();
      const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: http.fetch });
      await generateText({ model: memory.model(mockModel()), prompt: 'hello' });
      await memory.flush();
      expect(server.streams()).toBe(0);
      expect(writtenTurns(http.calls)).toEqual([['user', 'hello'], ['assistant', 'the reply']]);
    } finally {
      await server.close();
    }
  });
});

describe('Synap\'s compaction replaces the caller\'s earlier turns (named conversation)', () => {
  it('the model sees the preamble and Synap\'s turns, not the replaced ones', async () => {
    const http = stubSynap({ compaction: COMPACTION });
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', conversationId: 'conv-1', baseUrl: BASE, fetch: http.fetch });
    const seen: unknown[][] = [];
    await generateText({
      model: memory.model(mockModel(seen)), system: 'Be brief.',
      messages: [...history(4), { role: 'user', content: 'what should I pack?' }],
    });

    const lines = render(seen[0]!);
    const joined = lines.join('\n');
    expect(joined).toContain('<synap_conversation_history>');
    expect(joined).toContain('Lisbon trip, prefers trains.');
    for (const gone of ['earlier user 1', 'earlier assistant 1', 'earlier user 3', 'earlier assistant 3']) {
      expect(joined).not.toContain(gone);
    }
    expect(lines.slice(-3)).toEqual(['user:earlier user 4', 'assistant:earlier assistant 4', 'user:what should I pack?']);
    expect(joined).toContain('Be brief.');
    expect(joined).toContain('User likes tea');
    expect(joined).not.toContain('CTX-RECENT-TURN');
    expect(joined).not.toContain('CTX-SUMMARY');
  });

  it('with no compaction yet the caller\'s messages are untouched, and the block holds no duplicate turns', async () => {
    const http = stubSynap();
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', conversationId: 'conv-1', baseUrl: BASE, fetch: http.fetch });
    const seen: unknown[][] = [];
    const messages = [...history(4), { role: 'user' as const, content: 'what should I pack?' }];
    await generateText({ model: memory.model(mockModel(seen)), messages });

    const lines = render(seen[0]!);
    expect(lines.filter((l) => !l.startsWith('system:'))).toEqual(messages.map((m) => `${m.role}:${m.content}`));
    expect(lines.join('\n')).not.toContain('synap_conversation_history');
    expect(lines.join('\n')).not.toContain('CTX-RECENT-TURN');
    expect(lines.join('\n')).toContain('CTX-SUMMARY');
  });

  it('a failing compaction fetch leaves the messages untouched', async () => {
    const http = stubSynap();
    const failing = (async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/context-for-prompt')) throw new Error('boom');
      return http.fetch(url as never, init);
    }) as typeof fetch;
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', conversationId: 'conv-1', baseUrl: BASE, fetch: failing });
    const seen: unknown[][] = [];
    await generateText({ model: memory.model(mockModel(seen)), messages: [...history(2), { role: 'user', content: 'now' }] });
    expect(render(seen[0]!).filter((l) => l.startsWith('user:'))).toEqual(
      ['user:earlier user 1', 'user:earlier user 2', 'user:now']);
  });

  it('is not applied without a named conversation', async () => {
    const http = stubSynap({ compaction: COMPACTION });
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', baseUrl: BASE, fetch: http.fetch });
    const seen: unknown[][] = [];
    await generateText({ model: memory.model(mockModel(seen)), messages: [...history(2), { role: 'user', content: 'now' }] });
    expect(http.calls.some((c) => c.url.includes('context-for-prompt'))).toBe(false);
    expect(render(seen[0]!).join('\n')).toContain('earlier user 1');
  });

  it('the spliced preamble is never written back to Synap as a turn', async () => {
    const http = stubSynap({ compaction: COMPACTION });
    const memory = synapMemory({ apiKey: 'sk-test', userId: 'u1', conversationId: 'conv-1', baseUrl: BASE, fetch: http.fetch });
    await generateText({
      model: memory.model(mockModel()),
      messages: [...history(4), { role: 'user', content: 'what should I pack?' }],
    });
    await memory.flush();
    expect(writtenTurns(http.calls).map(([, c]) => c)).toEqual(['what should I pack?', 'the reply']);
  });
});
