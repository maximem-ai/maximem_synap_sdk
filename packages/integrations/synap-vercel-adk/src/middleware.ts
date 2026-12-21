import type {
  JSONValue,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4Middleware,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import type { SynapModelOptions, FetchedContext, StreamSource } from './types.js';
import type { AnticipationCache } from './context/anticipation-cache.js';
import type { Credentials } from './types.js';
import { fetchContext } from './context/http-fetcher.js';
import { injectContextIntoPrompt, extractSearchQuery } from './transform/messages.js';
import { recordTurn } from './memory/turns.js';
import { fetchCompactedHistory, spliceHistory, messageText } from './history.js';
import type { GrpcStreamClient } from './grpc/stream-client.js';
import { SDK_VERSION } from './version.js';
import { newCorrelationId } from './util/correlation.js';
import { ensureIdsMatchPath } from './scope-guard.js';
import { errText, raceTimeout, type IdentityResolver } from './identity.js';

/** Default for how long recall may hold up a model call. */
export const DEFAULT_RECALL_TIMEOUT_MS = 1500;

export interface SynapMiddlewareOptions extends SynapModelOptions {
  credentials: Credentials;
  /** Anticipation bundles pushed over the stream. Only with streaming anticipation. */
  anticipationCache?: AnticipationCache | null;
  /** Opens the gRPC stream on first use. Only with streaming anticipation; wins over `grpcClient`. */
  streams?: StreamSource;
  /** A stream the caller manages itself. Used only when `streams` is not set. */
  grpcClient?: GrpcStreamClient | null;
  baseUrl?: string;
  /**
   * How long recall (and the first call's isolation read) may hold up a model
   * call, in ms. Default 1500. On timeout the call goes ahead with no Synap
   * context and one log line.
   */
  recallTimeoutMs?: number;
  /**
   * Applies the account's isolation rules and `providerOptions.synap`
   * per call. `synapMemory()` sets it. Without it the ids above are sent as
   * given.
   */
  identity?: IdentityResolver;
  /** Receives every background save, so it can be awaited (`flush`) or handed to `waitUntil`. */
  track?: (work: Promise<unknown>) => void;
  fetchImpl?: typeof fetch;
}

/** What `providerOptions.synap` may carry on one call. */
export interface SynapCallOptions {
  userId?: string;
  customerId?: string;
  conversationId?: string;
  /** false: no recall on this call. */
  recall?: boolean;
  /** false: this call's turn is not saved. */
  save?: boolean;
}

/** The options a single call runs with, after identity and per-call overrides. */
interface CallOptions extends SynapMiddlewareOptions {
  /** Whether the caller named the conversation (config or per call), rather than one minted for them. */
  explicitConversation: boolean;
}

interface CallState {
  call: CallOptions | null;
  /** The user message to save once the model answers; null when already saved or none. */
  userText: string | null;
  /** The prompt as the caller sent it, before injection. */
  original: LanguageModelV4Prompt;
}

/**
 * AI SDK 7 middleware (`LanguageModelV4Middleware`) that gives any model Synap
 * memory.
 *
 * Per model call:
 *   transformParams  recall: fetch context for the user (and the compacted
 *                    history of a named conversation) within the recall
 *                    timeout, and put it in the prompt. On timeout or error the
 *                    prompt goes through unchanged.
 *   wrapGenerate     call the model, then save the new user message and the
 *   wrapStream       reply in the background. The reply is returned first; a
 *                    save never blocks it and never throws into it.
 *
 * Saves go over REST. With streaming anticipation on they go on the gRPC
 * stream when it is open, with tool calls and reasoning; never both.
 */
export function createSynapMiddleware(opts: SynapMiddlewareOptions): LanguageModelV4Middleware {
  // The path and the ids are fixed together, and the server lets the path's
  // `user` / `customer` win over the flat ids this middleware also sends. A
  // disagreement would read and write another identity's memory, so refuse it
  // before any request is made.
  ensureIdsMatchPath(opts.scopePath, {
    userId: opts.userId,
    customerId: opts.customerId,
    where: 'createSynapMiddleware',
  });
  const budget = opts.recallTimeoutMs ?? DEFAULT_RECALL_TIMEOUT_MS;
  // Keyed by the params object transformParams returns, which the AI SDK
  // hands to wrapGenerate/wrapStream unchanged, so concurrent calls cannot
  // swap each other's turns.
  const states = new WeakMap<object, CallState>();
  // One turn can take several model calls (tool steps) that all end in the
  // same user message; it is saved once per conversation.
  const lastUserKey = new Map<string, string>();
  const reportedToolResults = new Set<string>();

  const background = (work: () => Promise<void>): void => {
    const p = work().catch((err: unknown) => console.warn('[synap] save failed:', errText(err)));
    opts.track?.(p);
  };

  const resolveCall = async (
    params: LanguageModelV4CallOptions,
    timeoutMs: number,
  ): Promise<CallOptions | null> => {
    const perCall = readSynapCallOptions(params.providerOptions);
    const named = perCall.conversationId ?? opts.conversationId;
    const base: CallOptions = {
      ...opts,
      injectContext: perCall.recall ?? opts.injectContext,
      writeMemory: perCall.save ?? opts.writeMemory,
      explicitConversation: !!named,
    };
    if (!opts.identity) {
      const call = {
        ...base,
        userId: perCall.userId ?? opts.userId,
        customerId: perCall.customerId ?? opts.customerId,
        conversationId: named,
      };
      return call.userId || call.customerId || call.conversationId ? call : null;
    }
    // Throws SynapConfigError on a setup mistake (a company account with no
    // customer id): that one must reach the developer.
    const ids = await opts.identity.resolve({
      userId: perCall.userId ?? opts.userId,
      customerId: perCall.customerId ?? opts.customerId,
      conversationId: named,
    }, timeoutMs);
    if (!ids) return null;
    return { ...base, userId: ids.userId, customerId: ids.customerId, conversationId: ids.conversationId };
  };

  /** The user message this call should save, claimed now so a second step does not save it again. */
  const claimUserText = (call: CallOptions, prompt: LanguageModelV4Prompt): string | null => {
    const idx = lastUserIndex(prompt);
    if (idx < 0) return null;
    const text = messageText(prompt[idx]!);
    if (!text.trim()) return null;
    const conv = call.conversationId ?? '';
    const key = `${idx}:${text}`;
    if (lastUserKey.get(conv) === key) return null;
    lastUserKey.set(conv, key);
    return text;
  };

  /** Tool results the prompt carries that the stream has not been told about. */
  const reportToolResults = (call: CallOptions, prompt: LanguageModelV4Prompt): void => {
    const idx = lastUserIndex(prompt);
    for (const msg of prompt.slice(Math.max(idx, 0) + 1)) {
      if (msg.role !== 'tool') continue;
      for (const part of msg.content) {
        if (part.type !== 'tool-result' || reportedToolResults.has(part.toolCallId)) continue;
        reportedToolResults.add(part.toolCallId);
        void emitToolResult(call, part)
          .catch((err: unknown) => console.warn('[synap] tool result event failed:', errText(err)));
      }
    }
  };

  const save = async (
    state: CallState,
    reply: { text: string; reasoning: string; toolCalls: ToolCallLike[] },
  ): Promise<void> => {
    const call = state.call!;
    const getStream = () => streamFor(call);
    if (call.streams || call.grpcClient) {
      reportToolResults(call, state.original);
      for (const c of reply.toolCalls) {
        await emitToolCall(call, c).catch((err: unknown) =>
          console.warn('[synap] tool call event failed:', errText(err)));
      }
      if (reply.reasoning) {
        await emitReasoning(call, reply.reasoning).catch((err: unknown) =>
          console.warn('[synap] reasoning event failed:', errText(err)));
      }
    }
    // In order: the user's message, then the reply.
    if (state.userText) {
      await recordTurn({
        credentials: call.credentials, modelOptions: call, role: 'user', content: state.userText,
        getStream, baseUrl: call.baseUrl, fetchImpl: call.fetchImpl,
      });
    }
    if (reply.text) {
      await recordTurn({
        credentials: call.credentials, modelOptions: call, role: 'assistant', content: reply.text,
        getStream, baseUrl: call.baseUrl, fetchImpl: call.fetchImpl,
      });
    }
  };

  /**
   * The state transformParams left for these params. When there is none (the
   * middleware used outside wrapLanguageModel, or params rebuilt after it ran),
   * it is worked out now from the params themselves.
   */
  const stateOf = async (params: LanguageModelV4CallOptions): Promise<CallState | undefined> => {
    const known = states.get(params);
    if (known) return known;
    try {
      const call = await resolveCall(params, budget);
      const saving = call && call.writeMemory !== false;
      return { call, original: params.prompt ?? [], userText: saving ? claimUserText(call, params.prompt ?? []) : null };
    } catch (err) {
      console.warn('[synap] save skipped:', errText(err));
      return undefined;
    }
  };

  return {
    specificationVersion: 'v4',

    // ── Recall: fetch context + compaction within the timeout, rewrite the prompt ──
    transformParams: async ({ params }) => {
      const startedAt = Date.now();
      const original = params.prompt;
      const call = await resolveCall(params, budget);
      const done = (next: LanguageModelV4CallOptions): LanguageModelV4CallOptions => {
        const saving = call && call.writeMemory !== false;
        states.set(next, { call, original, userText: saving ? claimUserText(call, original) : null });
        return next;
      };
      if (!call) return done(params);

      // Started first and never awaited here: the first call opens the stream
      // alongside the fetches, and each emitter awaits the same open.
      if (call.streams) void call.streams.ensure();
      if (call.injectContext === false) return done(params);

      const remaining = budget - (Date.now() - startedAt);
      const controller = new AbortController();
      const recallOpts = call.explicitConversation ? call : { ...call, conversationId: undefined };
      const work = Promise.all([
        resolveContext(recallOpts, original, controller.signal),
        call.explicitConversation && call.conversationId
          ? fetchCompactedHistory({
              credentials: call.credentials, conversationId: call.conversationId,
              baseUrl: call.baseUrl, fetchImpl: call.fetchImpl, signal: controller.signal,
            })
          : Promise.resolve(null),
      ]);
      const settled = await raceTimeout(work, remaining);
      if (!settled) {
        controller.abort();
        console.warn(`[synap] recall took longer than ${budget} ms; this call goes ahead without Synap context.`);
        return done(params);
      }
      const [ctx, history] = settled;

      let prompt = original;
      if (ctx) {
        // Fire-and-forget learning-loop telemetry (ids only, never prompt content).
        emitContextTelemetry(recallOpts, ctx, Date.now() - startedAt)
          .catch((err: unknown) => console.warn('[synap] context telemetry failed:', errText(err)));
        // The caller sends the whole history, so the recent turns in the block
        // would be a second copy; the summary is Synap's compaction and is
        // already in the spliced preamble when there is one.
        prompt = injectContextIntoPrompt(prompt, ctx, {
          includeRecentTurns: false,
          includeSummary: !history,
        });
      }
      // Once Synap has compacted the conversation the model sees that instead
      // of the caller's earlier turns. None yet: the prompt is left alone.
      if (history) prompt = spliceHistory(prompt, history);

      return done(prompt === original ? params : { ...params, prompt });
    },

    // ── Save after a non-streaming call ──────────────────────────────────
    wrapGenerate: async ({ doGenerate, params }) => {
      const known = states.get(params);
      const result = await doGenerate();
      if (known && (!known.call || known.call.writeMemory === false)) return result;
      const reply = readGenerateResult(result);
      background(async () => {
        const state = known ?? await stateOf(params);
        if (state?.call && state.call.writeMemory !== false) await save(state, reply);
      });
      return result;
    },

    // ── Save after a streaming call, once the stream ends ────────────────
    wrapStream: async ({ doStream, params }) => {
      const known = states.get(params);
      const { stream, ...rest } = await doStream();
      if (known && (!known.call || known.call.writeMemory === false)) return { stream, ...rest };

      let text = '';
      let reasoning = '';
      const toolCalls: ToolCallLike[] = [];
      const tap = new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
        transform(part, controller) {
          try {
            if (part.type === 'text-delta') {
              if (typeof part.delta === 'string') text += part.delta;
            } else if (part.type === 'reasoning-delta') {
              if (typeof part.delta === 'string') reasoning += part.delta;
            } else if (part.type === 'tool-call') {
              toolCalls.push(part);
            }
          } catch {
            // Reading a part for Synap must never break the caller's stream.
          }
          controller.enqueue(part);
        },
        flush() {
          background(async () => {
            const state = known ?? await stateOf(params);
            if (state?.call && state.call.writeMemory !== false) {
              await save(state, { text, reasoning, toolCalls });
            }
          });
        },
      });
      return { stream: stream.pipeThrough(tap), ...rest };
    },
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

interface ToolCallLike {
  toolName?: string;
  toolCallId?: string;
  input?: unknown;
}

/** `providerOptions.synap`, keeping only well-typed fields. */
export function readSynapCallOptions(
  providerOptions: Record<string, Record<string, JSONValue | undefined>> | undefined,
): SynapCallOptions {
  const raw = providerOptions?.['synap'];
  if (!raw || typeof raw !== 'object') return {};
  const str = (k: string) => (typeof raw[k] === 'string' && (raw[k] as string).trim() ? raw[k] as string : undefined);
  const bool = (k: string) => (typeof raw[k] === 'boolean' ? raw[k] as boolean : undefined);
  const out: SynapCallOptions = {};
  const userId = str('userId'); if (userId) out.userId = userId;
  const customerId = str('customerId'); if (customerId) out.customerId = customerId;
  const conversationId = str('conversationId'); if (conversationId) out.conversationId = conversationId;
  const recall = bool('recall'); if (recall !== undefined) out.recall = recall;
  const saveFlag = bool('save'); if (saveFlag !== undefined) out.save = saveFlag;
  return out;
}

function readGenerateResult(result: LanguageModelV4GenerateResult): {
  text: string; reasoning: string; toolCalls: ToolCallLike[];
} {
  let text = '';
  let reasoning = '';
  const toolCalls: ToolCallLike[] = [];
  for (const part of result.content ?? []) {
    if (part.type === 'text') text += part.text;
    else if (part.type === 'reasoning') reasoning += part.text;
    else if (part.type === 'tool-call') toolCalls.push(part);
  }
  return { text, reasoning, toolCalls };
}

/** The stream, opened on first use; null when this call must use REST. Never throws. */
async function streamFor(opts: SynapMiddlewareOptions): Promise<GrpcStreamClient | null> {
  if (opts.streams) return opts.streams.ensure();
  return opts.grpcClient?.isConnected ? opts.grpcClient : null;
}

function lastUserIndex(prompt: LanguageModelV4Prompt): number {
  for (let i = prompt.length - 1; i >= 0; i--) if (prompt[i]!.role === 'user') return i;
  return -1;
}

function resolveScope(opts: SynapModelOptions): string {
  if (opts.conversationId) return 'conversation';
  if (opts.userId) return 'user';
  if (opts.customerId) return 'customer';
  return 'client';
}

/**
 * The learning-loop telemetry after a context fetch resolves (stream only):
 *   - ContextAssembledEvent on every fetch (any source)
 *   - ContextUsedEvent only when served from the anticipation cache
 * Ids and metadata only, never prompt content.
 */
async function emitContextTelemetry(
  opts: SynapMiddlewareOptions,
  ctx: FetchedContext,
  durationMs: number,
): Promise<void> {
  if (!opts.streams && !opts.grpcClient) return;
  const grpc = await streamFor(opts);
  if (!grpc) return;

  const now = Date.now();
  const conversationId = opts.conversationId ?? '';
  const userId = opts.userId ?? '';
  const customerId = opts.customerId ?? '';

  await grpc.sendContextAssembledEvent({
    correlation_id: ctx.correlationId || newCorrelationId(),
    conversation_id: conversationId,
    user_id: userId,
    customer_id: customerId,
    final_item_ids: ctx.servedItemIds,
    final_total_tokens: ctx.totalTokens,
    compaction_id: ctx.conversationContext?.compactionId ?? '',
    recent_turn_count: ctx.conversationContext?.recentTurns.length ?? 0,
    compaction_end_timestamp: '',
    assembly_source: ctx.assemblySource,
    assembly_duration_ms: durationMs,
    cache_hit: ctx.cacheHit,
    timestamp_ms: now,
    sdk_version: SDK_VERSION,
  });

  if (ctx.source === 'anticipation') {
    await grpc.sendContextUsedEvent({
      bundle_id: ctx.bundleId,
      conversation_id: conversationId,
      user_id: userId,
      customer_id: customerId,
      served_item_ids: ctx.servedItemIds,
      timestamp_ms: now,
      scope: resolveScope(opts),
      source_bundle_ids: ctx.sourceBundleIds,
    });
  }
}

async function resolveContext(
  opts: SynapMiddlewareOptions,
  prompt: LanguageModelV4Prompt,
  signal: AbortSignal,
): Promise<FetchedContext | null> {
  const searchQuery = extractSearchQuery(prompt);

  // Anticipation cache first (stream-populated, no HTTP round trip).
  const cached = opts.anticipationCache?.lookup({
    userId: opts.userId,
    customerId: opts.customerId,
    conversationId: opts.conversationId,
    searchQuery,
    scopePath: opts.scopePath,
  });
  if (cached) return cached;

  // Must not throw: a recall failure never blocks the model call.
  try {
    return await fetchContext({
      credentials: opts.credentials,
      modelOptions: opts,
      searchQuery,
      baseUrl: opts.baseUrl,
      signal,
      fetchImpl: opts.fetchImpl,
    });
  } catch (err) {
    if (!signal.aborted) {
      console.warn(`[synap] recall failed (${errText(err)}); this call goes ahead without Synap context.`);
    }
    return null;
  }
}

/**
 * A tool the model asked for.
 *
 * `role: 'assistant'` and `event_type: 'tool_call'` together: the server reads
 * the type first, and the pair has to agree or the call is filed as an
 * ordinary assistant reply.
 */
async function emitToolCall(opts: SynapMiddlewareOptions, call: ToolCallLike): Promise<void> {
  const grpcClient = await streamFor(opts);
  if (!grpcClient) return;
  const input = call.input;
  await grpcClient.sendConversationEvent({
    ...baseEvent(opts),
    event_type: 'tool_call',
    role: 'assistant',
    content: '',
    tool_name: call.toolName ?? '',
    tool_call_id: call.toolCallId ?? '',
    // V4 carries the input as a JSON string already.
    tool_args_json: input === undefined ? '' : typeof input === 'string' ? input : JSON.stringify(input),
    timestamp_ms: Date.now(),
  });
}

/**
 * What a tool returned, read from the next prompt (the AI SDK runs tools
 * outside the model, so a result first reaches the middleware there).
 */
async function emitToolResult(
  opts: SynapMiddlewareOptions,
  part: { toolCallId: string; toolName?: string; output?: unknown },
): Promise<void> {
  const grpcClient = await streamFor(opts);
  if (!grpcClient) return;
  const output = part.output as { type?: string; value?: unknown } | undefined;
  const value = output && typeof output === 'object' && 'value' in output ? output.value : output;
  await grpcClient.sendConversationEvent({
    ...baseEvent(opts),
    event_type: 'tool_result',
    role: 'tool',
    content: '',
    tool_name: part.toolName ?? '',
    tool_call_id: part.toolCallId,
    tool_result_json: typeof value === 'string' ? value : JSON.stringify(value ?? null),
    timestamp_ms: Date.now(),
  });
}

/**
 * What the model was thinking, when the provider returned any. No role: a
 * thought is not the assistant's reply.
 */
async function emitReasoning(opts: SynapMiddlewareOptions, content: string): Promise<void> {
  if (!content) return;
  const grpcClient = await streamFor(opts);
  if (!grpcClient) return;
  await grpcClient.sendConversationEvent({
    ...baseEvent(opts),
    event_type: 'agent_thinking',
    role: '',
    content,
    metadata: { thought_type: 'model_reasoning' },
    timestamp_ms: Date.now(),
  });
}

function baseEvent(opts: SynapModelOptions) {
  return {
    conversation_id: opts.conversationId ?? '',
    user_id: opts.userId ?? '',
    customer_id: opts.customerId ?? '',
    session_id: '',
    metadata: (opts.agentModel ? { agent_model: opts.agentModel } : {}) as Record<string, string>,
    search_queries: [] as string[],
    context_types: [] as string[],
  };
}
