/**
 * A fake OpenClaw plugin API and a fake Synap server, for unit tests.
 * The API records what the plugin registers; the server records each request.
 */
import { vi } from 'vitest';
import type {
  AgentTool, HostConfig, MemoryPluginCapability, OpenClawPluginApiLike, PluginService, ToolContext, ToolFactory,
} from '../types.js';

export interface Logged { level: 'debug' | 'info' | 'warn' | 'error'; message: string }

export interface FakeApi extends OpenClawPluginApiLike {
  hooks: Map<string, (event: any, ctx: any) => unknown>;
  toolFactories: Map<string, ToolFactory>;
  capability?: MemoryPluginCapability;
  services: PluginService[];
  logs: Logged[];
  tool(name: string, ctx: ToolContext): AgentTool | null | undefined;
}

export function fakeApi(opts: { pluginConfig?: Record<string, unknown>; config?: HostConfig } = {}): FakeApi {
  const logs: Logged[] = [];
  const hooks = new Map<string, (event: any, ctx: any) => unknown>();
  const toolFactories = new Map<string, ToolFactory>();
  const services: PluginService[] = [];
  const api: FakeApi = {
    id: 'synap',
    config: opts.config ?? {
      session: { dmScope: 'per-channel-peer' },
      plugins: { entries: { synap: { hooks: { allowConversationAccess: true } } } },
    },
    pluginConfig: opts.pluginConfig ?? {},
    logger: {
      debug: (message) => logs.push({ level: 'debug', message }),
      info: (message) => logs.push({ level: 'info', message }),
      warn: (message) => logs.push({ level: 'warn', message }),
      error: (message) => logs.push({ level: 'error', message }),
    },
    on: (name, handler) => { hooks.set(name, handler); },
    registerTool: (factory, o) => { toolFactories.set(o?.name ?? `tool${toolFactories.size}`, factory); },
    registerMemoryCapability: (c) => { api.capability = c; },
    registerService: (s) => { services.push(s); },
    hooks,
    toolFactories,
    services,
    logs,
    tool(name, ctx) {
      const f = toolFactories.get(name);
      return f ? f(ctx) : undefined;
    },
  };
  return api;
}

export interface Recorded { method: string; path: string; body: any; headers: Record<string, string> }

export type Route = (body: any) => { status?: number; json?: unknown } | Promise<{ status?: number; json?: unknown }>;

/** A fake `fetch` keyed by path. Unknown paths answer 404. */
export function fakeSynap(routes: Record<string, Route> = {}, isolation: string | undefined = 'equals_customer') {
  const calls: Recorded[] = [];
  const all: Record<string, Route> = {
    '/api/v1/auth/whoami': () => ({ json: { client_id: 'cli_1', instance_id: 'inst_1', ...(isolation ? { user_context_isolation: isolation } : {}) } }),
    '/v1/context/user/fetch': () => ({ json: { context: { facts: [], preferences: [] } } }),
    '/v1/conversations/messages': () => ({ json: { message_id: 'm1' } }),
    '/api/v1/memories/create': () => ({ json: { ingestion_id: 'ing_1' } }),
    '/api/v1/memories/forget': () => ({ json: { status: 'deleted', deleted_ids: ['a'] } }),
    ...routes,
  };
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? 'GET', path: u.pathname, body, headers: (init?.headers ?? {}) as Record<string, string> });
    const route = all[u.pathname];
    const r = route ? await route(body) : { status: 404, json: { detail: 'not found' } };
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, of: (path: string) => calls.filter((c) => c.path === path) };
}

/** A `fetch` that never answers until aborted, like an unreachable host that drops packets. */
export function hangingFetch(): typeof fetch {
  return ((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  })) as unknown as typeof fetch;
}

/** A `fetch` that fails at once, like a refused connection. */
export function refusingFetch(): typeof fetch {
  return (async () => { throw new TypeError('fetch failed: connect ECONNREFUSED'); }) as unknown as typeof fetch;
}

export const ENV = { SYNAP_API_KEY: 'synap_test_key' };

export function hookCtx(over: Record<string, unknown> = {}) {
  return {
    agentId: 'main',
    sessionKey: 'agent:main:telegram:direct:111',
    sessionId: 'sess-1',
    channel: 'telegram',
    senderId: '111',
    chatId: '111',
    trigger: 'user',
    memoryAudience: { kind: 'conversation', agentId: 'main', sessionKey: 'agent:main:telegram:direct:111', sessionId: 'sess-1' },
    ...over,
  };
}

export function exchange(user: string, assistant: string) {
  return {
    success: true,
    messages: [
      { role: 'user', content: 'older question' },
      { role: 'assistant', content: [{ type: 'text', text: 'older answer' }] },
      { role: 'user', content: user },
      { role: 'assistant', content: [{ type: 'text', text: assistant }] },
    ],
  };
}

/** Lets fire-and-forget work settle. */
export async function settle(ms = 20): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}
