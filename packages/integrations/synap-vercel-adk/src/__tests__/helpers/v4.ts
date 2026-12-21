/**
 * AI SDK 7 (LanguageModelV4) fixtures shared by the tests: result and stream
 * shapes, a mock model, and a stub of the Synap HTTP surface.
 */
import { vi } from 'vitest';
import { MockLanguageModelV4 } from 'ai/test';
import { simulateReadableStream } from 'ai';
import type {
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from '@ai-sdk/provider';

export const BASE = 'https://synap.test';

export function usage(): LanguageModelV4Usage {
  return {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
}

/** A V4 generate result: text, plus any extra content parts. */
export function genResult(
  text: string,
  extra: LanguageModelV4GenerateResult['content'] = [],
): LanguageModelV4GenerateResult {
  return {
    content: [...extra, ...(text ? [{ type: 'text' as const, text }] : [])],
    finishReason: { unified: extra.some((p) => p.type === 'tool-call') ? 'tool-calls' : 'stop', raw: 'stop' },
    usage: usage(),
    warnings: [],
  };
}

/** V4 stream parts for a text reply in the given chunks. */
export function textParts(chunks: string[], before: LanguageModelV4StreamPart[] = []): LanguageModelV4StreamPart[] {
  return [
    { type: 'stream-start', warnings: [] },
    ...before,
    { type: 'text-start', id: 't1' },
    ...chunks.map((delta) => ({ type: 'text-delta' as const, id: 't1', delta })),
    { type: 'text-end', id: 't1' },
    { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: usage() },
  ];
}

export function streamOf(parts: LanguageModelV4StreamPart[]): ReadableStream<LanguageModelV4StreamPart> {
  return simulateReadableStream({ chunks: parts, initialDelayInMs: null, chunkDelayInMs: null });
}

/** A mock model that records each prompt it was called with. */
export function mockModel(seen: unknown[][] = [], reply = 'the reply'): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    modelId: 'mock-1',
    doGenerate: async (o) => {
      seen.push(o.prompt);
      return genResult(reply);
    },
    doStream: async (o) => {
      seen.push(o.prompt);
      return { stream: streamOf(textParts(['streamed ', 'reply'])) };
    },
  });
}

export interface HttpCall {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
  headers: Record<string, string>;
}

export interface StubOptions {
  /** `user_context_isolation` whoami reports; undefined: the field is absent. */
  isolation?: string;
  /** A compaction for context-for-prompt; null: not compacted yet. */
  compaction?: Record<string, unknown> | null;
  /** Context items the fetch routes return. */
  facts?: string[];
}

/** A fetch that answers the Synap HTTP surface and records every call. */
export function stubSynap(opts: StubOptions = {}): { fetch: typeof fetch; calls: HttpCall[] } {
  const calls: HttpCall[] = [];
  const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
    const u = String(url).replace(BASE, '');
    calls.push({
      method: init?.method ?? 'GET',
      url: u,
      body: init?.body ? JSON.parse(String(init.body)) : null,
      headers: { ...(init?.headers as Record<string, string> | undefined) },
    });
    const json = (o: unknown, status = 200) => ({
      ok: status < 400, status, statusText: 'OK', json: async () => o, text: async () => JSON.stringify(o),
    }) as Response;
    if (u === '/api/v1/auth/whoami') {
      return json({
        client_id: 'cli_1', instance_id: 'inst_1',
        ...(opts.isolation ? { user_context_isolation: opts.isolation } : {}),
      });
    }
    if (u.includes('/context-for-prompt')) {
      return json(opts.compaction ?? { available: false, recent_messages: [] });
    }
    if (u.startsWith('/v1/context/')) {
      const facts = opts.facts ?? ['User likes tea'];
      return json({
        items_by_type: {
          facts: { items: facts.map((content, i) => ({ item_id: `f${i}`, content, context_type: 'fact' })) },
        },
        conversation_context: {
          summary: 'CTX-SUMMARY',
          recent_turns: [{ role: 'user', content: 'CTX-RECENT-TURN', timestamp: '' }],
        },
      });
    }
    if (u === '/api/v1/memories/create') return json({ ingestion_id: 'ing_1', status: 'queued' });
    if (u === '/api/v1/memories/forget') return json({ status: 'deleted', deleted_ids: ['m1'] });
    return json({});
  });
  return { fetch: fetchImpl as unknown as typeof fetch, calls };
}

/** The turns written over REST, as [role, content]. */
export function writtenTurns(calls: HttpCall[]): Array<[string, string]> {
  return calls
    .filter((c) => c.url === '/v1/conversations/messages')
    .map((c) => [String(c.body?.['role']), String(c.body?.['content'])]);
}

/** Text of each message the model saw, as `role:text`. */
export function render(prompt: unknown[]): string[] {
  return (prompt as Array<{ role: string; content: unknown }>).map((m) =>
    `${m.role}:${typeof m.content === 'string'
      ? m.content
      : (m.content as Array<{ text?: string }>).map((p) => p.text ?? '').join('')}`);
}

export async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
}
