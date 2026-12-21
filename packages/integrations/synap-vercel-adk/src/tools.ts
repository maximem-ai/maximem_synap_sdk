/**
 * Synap memory tools for AI SDK 7: `synap_search`, `synap_store`, and
 * `synap_forget` (off unless asked for, because it deletes).
 *
 * Ported from `@maximem/synap-eve`'s `createSynapSearchTool` /
 * `createSynapStoreTool` (same descriptions, inputs and error policy), with
 * two changes: they are AI SDK `tool()`s rather than eve `defineTool`s, and
 * they call Synap over HTTP directly instead of through `@maximem/synap-js-sdk`,
 * so they run on Vercel Edge as well as Node. Eve's are SDK-backed and eve has
 * no shared module with this package, so the code is copied, with tests here.
 *
 * Error policy (as eve's):
 *   - search degrades to `{ available: false }`: a recall miss never aborts the turn.
 *   - store and forget throw, so the AI SDK hands the model a tool error it
 *     can read. A write never fails silently.
 */

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { Credentials } from './types.js';
import { fetchContext } from './context/http-fetcher.js';
import { buildContextSystemBlock } from './transform/messages.js';
import { errText, type ResolvedIdentity } from './identity.js';
import { newCorrelationId } from './util/correlation.js';
import { withTimeout } from './history.js';
import { scopeField } from './util/scope.js';
import { USER_AGENT } from './version.js';

const TOOL_TIMEOUT_MS = 15_000;

/** An error from a Synap tool, passed to the model as the tool's error. */
export class SynapToolError extends Error {
  constructor(readonly tool: string, message: string, readonly cause?: unknown) {
    super(`${tool}: ${message}`);
    this.name = 'SynapToolError';
  }
}

export interface SynapToolsOptions {
  credentials: Credentials;
  baseUrl: string;
  /** The ids each tool call runs for. Null: no user, so the tool cannot run. */
  identity: () => Promise<ResolvedIdentity | null>;
  scopePath?: Record<string, string>;
  /** Register `synap_forget`. Default false: it deletes memories. */
  enableForget?: boolean;
  fetchImpl?: typeof fetch;
}

const searchInput = z.object({
  query: z.string().describe("What to look up in the user's memory"),
  maxResults: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Maximum number of results (default 10)'),
});

const storeInput = z.object({
  content: z.string().describe('The fact, preference, or note to persist'),
  metadata: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional metadata to attach'),
});

const forgetInput = z.object({
  description: z
    .string()
    .describe('What to forget, in the user\'s own words (3 to 500 characters)'),
});

/**
 * The tools, keyed by the name the model sees. A `ToolSet`, so it can be
 * passed as is (`tools: memory.tools()`) or spread next to your own tools.
 * `synap_forget` is present only with `enableForget`.
 */
export interface SynapTools extends ToolSet {
  synap_search: ReturnType<typeof searchTool>;
  synap_store: ReturnType<typeof storeTool>;
}

type Post = (path: string, body: Record<string, unknown>, where: string) => Promise<Record<string, unknown>>;

export function createSynapTools(options: SynapToolsOptions): SynapTools {
  const doFetch = options.fetchImpl ?? fetch;

  const post = async (path: string, body: Record<string, unknown>, where: string) => {
    let res: Response;
    try {
      res = await doFetch(`${options.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${options.credentials.api_key}`,
          'X-Client-ID': options.credentials.client_id,
          'X-Instance-ID': options.credentials.instance_id,
          'X-Correlation-ID': newCorrelationId(),
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
        },
        body: JSON.stringify(body),
        signal: withTimeout(undefined, TOOL_TIMEOUT_MS),
      });
    } catch (err) {
      throw new SynapToolError(where, errText(err), err);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new SynapToolError(where, `HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`);
    }
    return (await res.json().catch(() => ({}))) as Record<string, unknown>;
  };

  const tools: SynapTools = {
    synap_search: searchTool(options),
    synap_store: storeTool(options, post),
  };
  if (options.enableForget) tools['synap_forget'] = forgetTool(options, post);
  return tools;
}

function searchTool(options: SynapToolsOptions) {
  return tool({
    description:
      "Search the user's long-term Synap memory (facts, preferences, " +
      'episodes, emotions, temporal events) for context relevant to a ' +
      'query. Use when you need background about the user that is not in ' +
      'the current conversation.',
    inputSchema: searchInput,
    execute: async (input): Promise<{ formattedContext: string; available: boolean }> => {
      const query = (input?.query ?? '').trim();
      let ids: ResolvedIdentity | null;
      try {
        ids = await options.identity();
      } catch (err) {
        console.warn(`[synap] synap_search skipped: ${errText(err)}`);
        return { formattedContext: '', available: false };
      }
      if (!query || !ids) return { formattedContext: '', available: false };
      try {
        const ctx = await fetchContext({
          credentials: options.credentials,
          // User scope: the user's memory, not one conversation's.
          modelOptions: {
            userId: ids.userId,
            customerId: ids.customerId,
            scopePath: options.scopePath,
            maxContextResults: input?.maxResults ?? 10,
          },
          searchQuery: [query],
          baseUrl: options.baseUrl,
          mode: 'accurate',
          signal: withTimeout(undefined, TOOL_TIMEOUT_MS),
          fetchImpl: options.fetchImpl,
        });
        const block = buildContextSystemBlock(ctx, { includeSummary: false, includeRecentTurns: false });
        const text = block
          .replace(/^<synap_context>\n?/, '')
          .replace(/\n?<\/synap_context>$/, '')
          .trim();
        return { formattedContext: text, available: !!text };
      } catch (err) {
        console.warn(`[synap] synap_search failed: ${errText(err)}`);
        return { formattedContext: '', available: false };
      }
    },
  });
}

function storeTool(options: SynapToolsOptions, post: Post) {
  return tool({
    description:
      "Persist an explicit fact, preference, or note to the user's Synap " +
      'memory for future recall. Call this when the user shares something ' +
      'worth remembering across sessions.',
    inputSchema: storeInput,
    execute: async (input): Promise<{ recorded: boolean; ingestionId: string }> => {
      const content = (input?.content ?? '').trim();
      if (!content) throw new SynapToolError('synap_store', 'missing content');
      const ids = await options.identity();
      if (!ids) {
        throw new SynapToolError('synap_store', 'no user scope (set userId in synapMemory or providerOptions.synap)');
      }
      // The body as the JS SDK builds it for memories.create, key order included.
      const data = await post('/api/v1/memories/create', {
        document: content,
        document_type: 'ai-chat-conversation',
        document_id: null,
        document_created_at: null,
        user_id: ids.userId,
        customer_id: ids.customerId ?? null,
        scope: scopeField(options.scopePath).scope ?? null,
        mode: 'long-range',
        metadata: { source: 'vercel_ai_sdk', ...(input?.metadata ?? {}) },
      }, 'synap_store');
      return { recorded: true, ingestionId: String(data['ingestion_id'] ?? '') };
    },
  });
}

function forgetTool(options: SynapToolsOptions, post: Post) {
  return tool({
    description:
      "Forget memories that match a description, in the user's Synap memory. " +
      'Only call this when the user explicitly asks you to forget something.',
    inputSchema: forgetInput,
    execute: async (input): Promise<{ status: string; deletedCount: number }> => {
      const description = (input?.description ?? '').trim();
      const length = [...description].length;
      if (length < 3 || length > 500) {
        throw new SynapToolError('synap_forget', 'description must be between 3 and 500 characters');
      }
      const ids = await options.identity();
      if (!ids) {
        throw new SynapToolError('synap_forget', 'no user scope (set userId in synapMemory or providerOptions.synap)');
      }
      const data = await post('/api/v1/memories/forget', {
        description,
        user_id: ids.userId,
        customer_id: ids.customerId ?? null,
        scope: scopeField(options.scopePath).scope ?? null,
        mode: 'direct',
      }, 'synap_forget');
      const deleted = Array.isArray(data['deleted_ids']) ? data['deleted_ids'].length : 0;
      return { status: String(data['status'] ?? ''), deletedCount: deleted };
    },
  });
}
