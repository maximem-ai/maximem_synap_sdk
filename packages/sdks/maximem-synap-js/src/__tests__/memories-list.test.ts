/**
 * memories.list: an async iterator over pages of GET /api/v1/memories (A-T6).
 *
 * Mirrors synap/sdk/python/tests/test_memories_list.py. The query is asserted
 * against CONTRACT/conformance/memories_list.json, captured from the Python SDK
 * by scripts/gen_list_corpus.py: editing the corpus to make this pass hides a
 * real divergence.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { HttpTransport } from '../transport/http.js';
import { ENDPOINTS } from '../transport/endpoints.js';
import { buildListQuery, createMemoriesInterface, type ListMemoriesOptions } from '../memories/interface.js';
import { InvalidInputError } from '../errors.js';

const here = dirname(fileURLToPath(import.meta.url));
const corpus = JSON.parse(
  readFileSync(resolve(here, '../../../CONTRACT/conformance/memories_list.json'), 'utf8'),
) as { cases: Array<{ args: Record<string, unknown>; query?: Record<string, string>; error?: string }> };

const CREDS = { apiKey: 'k', clientId: 'c', instanceId: 'i' };
const ok = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function withPages(pages: unknown[]) {
  const urls: URL[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(new URL(url));
    return ok(pages.shift());
  }) as unknown as typeof fetch;
  const t = new HttpTransport({ credentials: CREDS, fetchImpl, retryPolicy: null });
  return { urls, memories: createMemoriesInterface(t) };
}

function argsOf(raw: Record<string, unknown>): ListMemoriesOptions {
  const { since_datetime: sinceDatetime, ...rest } = raw;
  const out = { ...rest } as Record<string, unknown>;
  if (typeof sinceDatetime === 'string') out['since'] = new Date(sinceDatetime);
  return out as ListMemoriesOptions;
}

describe('contract entry', () => {
  it('is an idempotent GET on the memories prefix', () => {
    expect(ENDPOINTS.memories_list).toEqual({ method: 'GET', path: '/api/v1/memories', idempotent: true });
  });
});

describe('query, against the Python golden corpus', () => {
  for (const c of corpus.cases) {
    it(JSON.stringify(c.args), () => {
      if (c.error) {
        expect(() => buildListQuery(argsOf(c.args))).toThrow(InvalidInputError);
        return;
      }
      const q = buildListQuery(argsOf(c.args));
      expect(q).toEqual(c.query);
      expect(Object.keys(q)).toEqual(Object.keys(c.query ?? {}));
    });
  }

  it('takes the camelCase spellings', () => {
    expect(buildListQuery({ userId: 'u', customerId: 'c', memoryType: 'fact' }))
      .toEqual({ user_id: 'u', customer_id: 'c', type: 'fact' });
  });
});

describe('paging', () => {
  it('follows next_cursor until has_more is false', async () => {
    const { urls, memories } = withPages([
      { items: [{ id: 'a' }], next_cursor: 'c1', has_more: true },
      { items: [{ id: 'b' }], next_cursor: 'c2', has_more: true },
      { items: [{ id: 'c' }], next_cursor: null, has_more: false },
    ]);
    const ids: string[] = [];
    for await (const page of memories.list({ user_id: 'u1', limit: 1 })) ids.push(page.items[0]!.id);
    expect(ids).toEqual(['a', 'b', 'c']);
    expect(urls.map((u) => u.pathname)).toEqual(Array(3).fill('/api/v1/memories'));
    expect(urls.map((u) => Object.fromEntries(u.searchParams))).toEqual([
      { user_id: 'u1', limit: '1' },
      { user_id: 'u1', limit: '1', cursor: 'c1' },
      { user_id: 'u1', limit: '1', cursor: 'c2' },
    ]);
  });

  it('starts from a given cursor', async () => {
    const { urls, memories } = withPages([{ items: [], next_cursor: null, has_more: false }]);
    for await (const _ of memories.list({ cursor: 'kept' })) { /* one page */ }
    expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({ cursor: 'kept' });
  });

  it('sends nothing more after a break', async () => {
    const page = { items: [{ id: 'a' }], next_cursor: 'c1', has_more: true };
    const { urls, memories } = withPages([page, page, page]);
    for await (const _ of memories.list()) break;
    expect(urls).toHaveLength(1);
  });

  it('refuses a bad limit before iteration starts', () => {
    const { urls, memories } = withPages([]);
    expect(() => memories.list({ limit: 0 })).toThrow(InvalidInputError);
    expect(urls).toHaveLength(0);
  });
});
