/**
 * `synapMemory()`: Maximem Synap memory for an AI SDK 7 app, in two pieces
 * that work together or alone.
 *
 *   memory.model(m)   wraps a model: recalls before each call, saves after.
 *   memory.tools()    synap_search and synap_store (synap_forget on request).
 *
 * HTTP only by default, so it runs on Node serverless and Vercel Edge. The
 * gRPC stream (streaming anticipation) is opt-in through the
 * `@maximem/synap-vercel-adk/anticipation` entry point, the only code that
 * loads gRPC.
 */

import { wrapLanguageModel } from 'ai';
import type { LanguageModelV2, LanguageModelV3, LanguageModelV4 } from '@ai-sdk/provider';
import { createSynapMiddleware, DEFAULT_RECALL_TIMEOUT_MS } from './middleware.js';
import { createSynapTools } from './tools.js';
import { IdentityResolver, SynapConfigError, type ResolvedIdentity } from './identity.js';
import { ensureIdsMatchPath } from './scope-guard.js';
import type { Credentials, StreamSource, SynapAnticipationPlugin, SynapModelOptions } from './types.js';

const DEFAULT_BASE_URL = 'https://synap-cloud-prod.maximem.ai';

export interface SynapMemoryConfig {
  /** Synap API key. Falls back to the SYNAP_API_KEY env var. Never logged. */
  apiKey?: string;
  /**
   * The end user whose memory this is. Required. Override per call with
   * `providerOptions: { synap: { userId } }`. Namespace ids from different
   * channels yourself, for example `slack:U123`.
   */
  userId: string;
  /**
   * The customer (company) the user belongs to. Required on a company account
   * (`strict` isolation); ignored, with one warning, on an individual-user
   * account (`equals_customer`).
   */
  customerId?: string;
  /**
   * The conversation turns are saved to. Default: one per user per
   * `synapMemory()` instance. Set it to keep threads apart; with it set, recall
   * also uses Synap's compaction of that conversation.
   */
  conversationId?: string;
  /** Override the API base URL. Falls back to SYNAP_BASE_URL, then production. */
  baseUrl?: string;
  /** Recall before each model call. Default true. */
  autoRecall?: boolean;
  /** Save each turn after the model answers. Default true. Each saved turn uses Synap credits. */
  autoSave?: boolean;
  /** How long recall may hold up a model call, in ms. Default 1500. */
  recallTimeoutMs?: number;
  /** Max context items recalled per call. Default 10. */
  maxContextResults?: number;
  /** Which context types to recall. Default all. */
  contextTypes?: SynapModelOptions['contextTypes'];
  /** A level of your account's scope ladder between customer and user, if it has one. */
  scopePath?: Record<string, string>;
  /** Register the `synap_forget` tool. Default false: it deletes memories. */
  enableForget?: boolean;
  /**
   * Keeps background saves alive after the response is sent, on platforms that
   * freeze a function once it returns. On Vercel: `waitUntil` from `@vercel/functions`.
   */
  waitUntil?: (work: Promise<unknown>) => void;
  /**
   * Streaming anticipation over gRPC (Node only), from
   * `import { synapAnticipation } from '@maximem/synap-vercel-adk/anticipation'`.
   * Off by default.
   */
  anticipation?: SynapAnticipationPlugin;
  /** Test hook. */
  fetch?: typeof fetch;
}

export interface SynapModelWrapOptions {
  /** false: recall without saving, for this model. */
  save?: boolean;
  /** false: save without recalling, for this model. */
  recall?: boolean;
  /** The conversation this model's turns belong to. Overrides the config's. */
  conversationId?: string;
}

export interface SynapToolsCallOptions {
  /** The user the tools act for, when not the config's. */
  userId?: string;
  customerId?: string;
}

type AnyLanguageModel = LanguageModelV2 | LanguageModelV3 | LanguageModelV4;

export interface SynapMemory {
  /** `model` with recall before each call and a save after it. */
  model(model: AnyLanguageModel, options?: SynapModelWrapOptions): LanguageModelV4;
  /** `{ synap_search, synap_store }`, plus `synap_forget` when `enableForget` is set. */
  tools(options?: SynapToolsCallOptions): ReturnType<typeof createSynapTools>;
  /**
   * Resolves once every save started so far has finished (or failed). Call it
   * before a short-lived process exits if you do not use `waitUntil`.
   */
  flush(): Promise<void>;
  /**
   * Reads the account's isolation mode now and checks the config against it.
   * Optional: the first call does the same. Throws SynapConfigError on a
   * company account with no customerId.
   */
  ready(): Promise<void>;
  /** Close the gRPC stream, when streaming anticipation is on. */
  close(): Promise<void>;
}

function env(name: string): string | undefined {
  try {
    const v = typeof process !== 'undefined' ? process.env?.[name] : undefined;
    return v && v.trim() ? v.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Maximem Synap memory for the Vercel AI SDK.
 *
 * @example
 * const memory = synapMemory({ apiKey: process.env.SYNAP_API_KEY, userId: 'user_123' });
 * const agent = new ToolLoopAgent({
 *   model: memory.model(openai('gpt-5.1')),
 *   tools: memory.tools(),
 * });
 */
export function synapMemory(config: SynapMemoryConfig): SynapMemory {
  if (!config || typeof config !== 'object') {
    throw new SynapConfigError('synapMemory() needs a config object: synapMemory({ apiKey, userId }).');
  }
  const apiKey = config.apiKey ?? env('SYNAP_API_KEY');
  if (!apiKey) {
    throw new SynapConfigError(
      'No Synap API key. Pass apiKey to synapMemory({ apiKey }) or set SYNAP_API_KEY.',
    );
  }
  if (typeof config.userId !== 'string' || !config.userId.trim()) {
    throw new SynapConfigError(
      'synapMemory() needs a userId: the end user whose memory this is, for example '
      + "synapMemory({ apiKey, userId: 'user_123' }). Override it per call with "
      + 'providerOptions.synap.userId.',
    );
  }
  ensureIdsMatchPath(config.scopePath, {
    userId: config.userId,
    customerId: config.customerId,
    where: 'synapMemory',
  });

  const baseUrl = (config.baseUrl ?? env('SYNAP_BASE_URL') ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const credentials: Credentials = {
    api_key: apiKey,
    client_id: env('SYNAP_CLIENT_ID') ?? '',
    instance_id: '',
  };
  const identity = new IdentityResolver({ credentials, baseUrl, fetchImpl: config.fetch });
  const recallTimeoutMs = config.recallTimeoutMs ?? DEFAULT_RECALL_TIMEOUT_MS;

  const pending = new Set<Promise<unknown>>();
  const track = (work: Promise<unknown>): void => {
    pending.add(work);
    void work.finally(() => pending.delete(work));
    try {
      config.waitUntil?.(work);
    } catch {
      // A host hook that throws must not reach the caller's reply.
    }
  };

  let streams: StreamSource | undefined;
  const getStreams = (): StreamSource | undefined => {
    if (!config.anticipation) return undefined;
    streams ??= config.anticipation.start(() => credentials);
    return streams;
  };

  return {
    model(model, options = {}) {
      const middleware = createSynapMiddleware({
        credentials,
        baseUrl,
        identity,
        track,
        fetchImpl: config.fetch,
        recallTimeoutMs,
        userId: config.userId,
        customerId: config.customerId,
        conversationId: options.conversationId ?? config.conversationId,
        scopePath: config.scopePath,
        maxContextResults: config.maxContextResults,
        contextTypes: config.contextTypes,
        injectContext: options.recall ?? config.autoRecall ?? true,
        writeMemory: options.save ?? config.autoSave ?? true,
        // Synap sizes compaction to the agent model's context window.
        agentModel: model.modelId,
        anticipationCache: config.anticipation?.cache ?? null,
        streams: getStreams(),
      });
      return wrapLanguageModel({ model, middleware });
    },

    tools(options = {}) {
      return createSynapTools({
        credentials,
        baseUrl,
        scopePath: config.scopePath,
        enableForget: config.enableForget ?? false,
        fetchImpl: config.fetch,
        identity: (): Promise<ResolvedIdentity | null> => identity.resolve({
          userId: options.userId ?? config.userId,
          customerId: options.customerId ?? config.customerId,
          conversationId: config.conversationId,
        }, recallTimeoutMs),
      });
    },

    async flush() {
      while (pending.size) await Promise.allSettled([...pending]);
    },

    async ready() {
      await identity.resolve({
        userId: config.userId,
        customerId: config.customerId,
        conversationId: config.conversationId,
      }, 10_000);
    },

    async close() {
      await streams?.stop();
    },
  };
}
