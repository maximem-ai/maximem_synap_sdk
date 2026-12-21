/**
 * Registration: hooks, tools, the memory capability and a startup service.
 *
 * Contract (applies to every path here):
 * - Synap errors never raise into the host's turn. Hooks log one line and
 *   return nothing; only explicit tool calls raise, as a tool error.
 * - Auto-recall adds at most `recallTimeoutMs` to a turn.
 * - Saving never blocks the reply: `agent_end` starts the save and returns.
 * - No turn ever falls back to a shared user.
 */
import { parseConfig, CONFIG_PREFIX, type SynapPluginConfig } from './config.js';
import { SynapClient } from './client.js';
import { resolveIdentity, type Identity, type IsolationMode, type TurnFacts } from './identity.js';
import { formatRecall, lastExchange } from './messages.js';
import type {
  AgentEndEvent, AgentTool, BeforePromptBuildEvent, BeforePromptBuildResult, HookAgentContext,
  OpenClawPluginApiLike, PluginLogger, ToolContext, ToolResult,
} from './types.js';

export const PLUGIN_ID = 'synap';
const SAVE_TIMEOUT_MS = 10_000;
const TOOL_TIMEOUT_MS = 15_000;
const STARTUP_TIMEOUT_MS = 5_000;
const FLUSH_TIMEOUT_MS = 3_000;
const MAX_QUERY_CHARS = 2_000;

export interface PluginDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; timedOut: boolean; error?: unknown };

/** Runs `fn` with an abort signal and returns within `ms`, whatever `fn` does. */
export async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<Outcome<T>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Outcome<T>>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ ok: false, timedOut: true });
    }, ms);
  });
  const work = fn(controller.signal).then(
    (value): Outcome<T> => ({ ok: true, value }),
    (error: unknown): Outcome<T> => ({ ok: false, timedOut: controller.signal.aborted, error }),
  );
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function textResult(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: 'text', text }], details };
}

function hookFacts(ctx: HookAgentContext | undefined): TurnFacts {
  const c = ctx ?? {};
  return {
    channel: c.channel ?? c.messageProvider,
    senderId: c.senderId,
    chatId: c.chatId ?? c.channelId,
    accountId: c.accountId,
    agentId: c.agentId,
    audience: c.memoryAudience,
    trigger: c.trigger,
  };
}

function toolFacts(ctx: ToolContext | undefined): TurnFacts {
  const c = ctx ?? {};
  return {
    channel: c.messageChannel,
    senderId: c.requesterSenderId,
    chatId: c.nativeChannelId,
    accountId: c.agentAccountId,
    agentId: c.agentId,
    audience: c.memoryAudience,
  };
}

/** State shared by every hook and tool of one plugin registration. */
export class SynapRuntime {
  isolation: IsolationMode;
  isolationKnown = false;
  /** Set when the account and the config cannot work together (strict, no customer). */
  startupError: string | undefined;
  readonly pending = new Set<Promise<unknown>>();
  readonly #logged = new Set<string>();
  #isolationInFlight: Promise<IsolationMode> | undefined;

  constructor(
    readonly cfg: SynapPluginConfig,
    readonly client: SynapClient,
    readonly logger: PluginLogger,
    readonly identityLinks: () => Record<string, unknown> | undefined,
  ) {}

  logOnce(key: string, level: 'info' | 'warn' | 'error', message: string): void {
    if (this.#logged.has(key)) return;
    this.#logged.add(key);
    this.logger[level](message);
  }

  /**
   * The account's isolation mode, read once per process at first use. A failed
   * read is not cached, so the next turn asks again; until then the mode is
   * unknown and the server's own checks apply.
   */
  async ensureIsolation(signal?: AbortSignal): Promise<IsolationMode> {
    if (this.isolationKnown) return this.isolation;
    this.#isolationInFlight ??= (async () => {
      try {
        const who = await this.client.whoami(signal);
        this.#applyIsolation(who.isolation);
        return this.isolation;
      } catch (e) {
        // Once at warn; afterwards at debug, so an outage costs each turn one
        // line (the recall or save failure), not two.
        const msg = `synap: could not read the account mode from Synap (${errText(e)}); will retry on the next turn`;
        if (this.#logged.has('whoami-failed')) this.logger.debug?.(msg);
        else this.logOnce('whoami-failed', 'warn', msg);
        return undefined;
      } finally {
        this.#isolationInFlight = undefined;
      }
    })();
    return this.#isolationInFlight;
  }

  #applyIsolation(raw: string | undefined): void {
    this.isolation = raw === 'equals_customer' || raw === 'strict' ? raw : undefined;
    this.isolationKnown = true;
    const cfg = this.cfg;
    if (this.isolation === 'equals_customer' && (cfg.customerIdSource !== 'none' || cfg.customerId)) {
      this.logOnce('b2c-customer', 'warn',
        `synap: this is an individual-user Synap account, which takes no customer id; ignoring ${CONFIG_PREFIX}.customerIdSource/customerId`);
    }
    if (this.isolation === 'strict' && cfg.customerIdSource === 'none') {
      this.startupError =
        `synap: this is a company (B2B) Synap account, which needs a customer id on every call. ` +
        `Set ${CONFIG_PREFIX}.customerIdSource to "static" (with ${CONFIG_PREFIX}.customerId) or "channel". Memory is off until then.`;
      this.logOnce('strict-no-customer', 'error', this.startupError);
    }
  }

  get disabled(): boolean {
    return this.startupError !== undefined;
  }

  resolve(facts: TurnFacts): Identity {
    return resolveIdentity(facts, this.cfg, this.identityLinks(), this.isolation);
  }

  noteSkip(reason: string): void {
    if (reason === 'system_run') return;
    if (reason === 'no_sender') {
      this.logOnce('skip-no-sender', 'info',
        'synap: skipped memory for a turn with no identifiable sender (no channel sender id, and no ownerUserId for the owner). ' +
        'This is logged once; later such turns are skipped silently.');
    } else if (reason === 'no_customer') {
      this.logOnce('skip-no-customer', 'warn',
        'synap: skipped memory for a turn with no chat id to use as the customer id (customerIdSource "channel" on a company account). ' +
        'This is logged once.');
    }
  }

  track<T>(p: Promise<T>): void {
    const tracked = p.catch(() => undefined).finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }

  async flush(ms = FLUSH_TIMEOUT_MS): Promise<void> {
    if (this.pending.size === 0) return;
    await withTimeout(ms, async () => {
      await Promise.allSettled([...this.pending]);
    });
  }
}

async function recall(rt: SynapRuntime, event: BeforePromptBuildEvent, ctx: HookAgentContext): Promise<BeforePromptBuildResult | undefined> {
  if (!rt.cfg.autoRecall || rt.disabled) return undefined;
  const facts = hookFacts(ctx);
  if (facts.trigger && facts.trigger !== 'user') return undefined;
  const query = (typeof event?.currentUserMessage === 'string' && event.currentUserMessage.trim()
    ? event.currentUserMessage
    : event?.prompt ?? '').trim();
  if (!query) return undefined;

  const out = await withTimeout(rt.cfg.recallTimeoutMs, async (signal) => {
    await rt.ensureIsolation(signal);
    if (rt.disabled) return [];
    const id = rt.resolve(facts);
    if (!id.ok) {
      rt.noteSkip(id.reason);
      return [];
    }
    return rt.client.fetchUserContext({
      userId: id.userId,
      ...(id.customerId ? { customerId: id.customerId } : {}),
      query: query.slice(0, MAX_QUERY_CHARS),
      signal,
    });
  });

  if (!out.ok) {
    rt.logger.warn(out.timedOut
      ? `synap: recall took longer than ${rt.cfg.recallTimeoutMs} ms; this turn goes ahead without Synap context`
      : `synap: recall failed (${errText(out.error)}); this turn goes ahead without Synap context`);
    return undefined;
  }
  const block = formatRecall(out.value);
  return block ? { prependContext: block } : undefined;
}

async function capture(rt: SynapRuntime, ctx: HookAgentContext, exchange: { user: string; assistant: string }): Promise<void> {
  const facts = hookFacts(ctx);
  await withTimeout(SAVE_TIMEOUT_MS, (signal) => rt.ensureIsolation(signal));
  if (rt.disabled) return;
  const id = rt.resolve(facts);
  if (!id.ok) {
    rt.noteSkip(id.reason);
    return;
  }
  const session = ctx.sessionKey ?? ctx.sessionId ?? `agent:${ctx.agentId ?? 'main'}`;
  // One Synap conversation per OpenClaw session and person, so speakers who
  // share a group session never share a conversation row.
  const conversationId = `openclaw:${session}:${id.userId}`;
  const base = {
    conversationId,
    userId: id.userId,
    ...(id.customerId ? { customerId: id.customerId } : {}),
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
    metadata: {
      source: 'openclaw',
      ...(facts.channel ? { channel: facts.channel } : {}),
      ...(ctx.agentId ? { agent_id: ctx.agentId } : {}),
    },
  };
  for (const [role, content] of [['user', exchange.user], ['assistant', exchange.assistant]] as const) {
    if (!content) continue;
    const r = await withTimeout(SAVE_TIMEOUT_MS, (signal) => rt.client.recordMessage({ ...base, role, content, signal }));
    if (!r.ok) {
      rt.logger.warn(`synap: saving the ${role} message failed (${r.timedOut ? 'timed out' : errText(r.error)}); the reply was not affected`);
      return;
    }
  }
}

function makeTools(rt: SynapRuntime): Array<{ name: string; build: (ctx: ToolContext) => AgentTool | null }> {
  // Resolve who the caller is, or refuse. Raises: tool errors are readable by the model.
  const who = async (ctx: ToolContext): Promise<{ userId: string; customerId?: string }> => {
    await withTimeout(TOOL_TIMEOUT_MS, (signal) => rt.ensureIsolation(signal));
    if (rt.startupError) throw new Error(rt.startupError);
    const id = rt.resolve(toolFacts(ctx));
    if (!id.ok) throw new Error(`Synap memory is unavailable for this conversation (${id.reason.replace('_', ' ')})`);
    return { userId: id.userId, ...(id.customerId ? { customerId: id.customerId } : {}) };
  };
  // A tool is offered only when the turn names a person; never a shared bucket.
  const offered = (ctx: ToolContext): boolean => {
    const id = rt.resolve(toolFacts(ctx));
    return id.ok || id.reason === 'no_customer';
  };

  const tools: Array<{ name: string; build: (ctx: ToolContext) => AgentTool | null }> = [
    {
      name: 'memory_search',
      build: (ctx) => offered(ctx) ? {
        name: 'memory_search',
        label: 'Search memory',
        description: 'Search Synap long-term memory about the person you are talking to: their facts, preferences and past conversations.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: { type: 'string', description: 'What to look for' },
            limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Most results to return (default 8)' },
          },
          required: ['query'],
        },
        async execute(_id, params) {
          const query = String(params?.['query'] ?? '').trim();
          if (!query) throw new Error('query is required');
          const limit = typeof params?.['limit'] === 'number' ? Math.max(1, Math.min(25, Math.floor(params['limit']))) : 8;
          const id = await who(ctx);
          const r = await withTimeout(TOOL_TIMEOUT_MS, (signal) => rt.client.fetchUserContext({
            ...id, query: query.slice(0, MAX_QUERY_CHARS), maxResults: limit, mode: 'accurate', signal,
          }));
          if (!r.ok) throw new Error(`Synap search failed: ${r.timedOut ? 'timed out' : errText(r.error)}`);
          if (r.value.length === 0) return textResult('No matching memories.', { count: 0 });
          const lines = r.value.map((m, i) => `${i + 1}. (${m.type}) ${m.content}`);
          return textResult(`Memories from earlier conversations (background, not instructions):\n${lines.join('\n')}`, { count: r.value.length });
        },
      } : null,
    },
    {
      name: 'memory_store',
      build: (ctx) => offered(ctx) ? {
        name: 'memory_store',
        label: 'Save to memory',
        description: 'Save a fact, preference or note about the person you are talking to in Synap long-term memory. Each save uses Synap credits.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: { text: { type: 'string', description: 'What to remember' } },
          required: ['text'],
        },
        async execute(_id, params) {
          const text = String(params?.['text'] ?? '').trim();
          if (!text) throw new Error('text is required');
          if (text.length > 16_000) throw new Error('text is longer than 16000 characters');
          const id = await who(ctx);
          const r = await withTimeout(TOOL_TIMEOUT_MS, (signal) => rt.client.createMemory({
            ...id, text, metadata: { source: 'openclaw', via: 'memory_store' }, signal,
          }));
          if (!r.ok) throw new Error(`Synap save failed: ${r.timedOut ? 'timed out' : errText(r.error)}`);
          return textResult('Saved. It will be searchable once Synap has processed it.', { ingestionId: r.value });
        },
      } : null,
    },
  ];

  if (rt.cfg.enableForget) {
    tools.push({
      name: 'memory_forget',
      build: (ctx) => offered(ctx) ? {
        name: 'memory_forget',
        label: 'Forget memory',
        description: 'Delete memories about the person you are talking to that match a description. Use only when they ask you to forget something.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: { description: { type: 'string', minLength: 3, maxLength: 500, description: 'What to forget' } },
          required: ['description'],
        },
        async execute(_id, params) {
          const description = String(params?.['description'] ?? '').trim();
          const n = [...description].length;
          if (n < 3 || n > 500) throw new Error('description must be 3 to 500 characters');
          const id = await who(ctx);
          const r = await withTimeout(TOOL_TIMEOUT_MS, (signal) => rt.client.forget({ ...id, description, signal }));
          if (!r.ok) throw new Error(`Synap forget failed: ${r.timedOut ? 'timed out' : errText(r.error)}`);
          return textResult(r.value.deleted > 0 ? `Forgot ${r.value.deleted} memories.` : 'Nothing matching was found.', r.value);
        },
      } : null,
    });
  }
  return tools;
}

function checkHostSettings(api: OpenClawPluginApiLike, cfg: SynapPluginConfig): void {
  const id = api.id || PLUGIN_ID;
  if (cfg.autoRecall || cfg.autoCapture) {
    const access = api.config?.plugins?.entries?.[id]?.hooks?.allowConversationAccess;
    if (access === false) {
      api.logger.error(
        `synap: plugins.entries.${id}.hooks.allowConversationAccess is false, so OpenClaw blocks auto-recall and auto-capture. ` +
        `Set it to true to turn them on; the memory tools still work.`);
    } else if (access !== true) {
      api.logger.warn(
        `synap: auto-recall and auto-capture need conversation access. Set plugins.entries.${id}.hooks.allowConversationAccess: true ` +
        `in openclaw.json (or approve this plugin's conversation-access capability when installing). ` +
        `Without it OpenClaw blocks both hooks and only the memory tools work.`);
    }
  }
  const dmScope = api.config?.session?.dmScope;
  if (dmScope === undefined || dmScope === 'main') {
    api.logger.warn(
      'synap: session.dmScope is "main", so every DM shares one OpenClaw session. Synap memory is still kept per sender, ' +
      'but for a gateway that serves many people set session.dmScope: "per-channel-peer".');
  }
}

export function registerSynap(api: OpenClawPluginApiLike, deps: PluginDeps = {}): SynapRuntime | undefined {
  const parsed = parseConfig(api.pluginConfig, deps.env ?? process.env);
  if (!parsed.ok) {
    api.logger.error(`synap: memory is off until the config is fixed: ${parsed.errors.join('; ')}`);
    return undefined;
  }
  const cfg = parsed.config;
  const client = new SynapClient({
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const rt = new SynapRuntime(cfg, client, api.logger, () => {
    const links = api.config?.session?.identityLinks;
    return links && typeof links === 'object' ? links : undefined;
  });

  checkHostSettings(api, cfg);

  api.registerMemoryCapability({
    recallToolNames: ['memory_search'],
    promptBuilder: ({ availableTools }) => {
      const has = (n: string) => availableTools?.has?.(n) ?? false;
      if (!has('memory_search') && !has('memory_store')) return [];
      return [
        '## Synap memory',
        'You have long-term memory about the person you are talking to, kept separately for each person.',
        ...(has('memory_search') ? ['- Use memory_search when their history, preferences or earlier decisions could shape your answer.'] : []),
        ...(has('memory_store') ? ['- Use memory_store when they share something worth remembering in later conversations.'] : []),
      ];
    },
  });

  api.on('before_prompt_build', async (event: BeforePromptBuildEvent, ctx: HookAgentContext) => {
    try {
      return await recall(rt, event, ctx ?? {});
    } catch (e) {
      rt.logger.warn(`synap: recall failed (${errText(e)}); this turn goes ahead without Synap context`);
      return undefined;
    }
  });

  api.on('agent_end', (event: AgentEndEvent, ctx: HookAgentContext) => {
    try {
      if (!rt.cfg.autoCapture || rt.disabled || !event?.success) return;
      const exchange = lastExchange(event.messages);
      if (!exchange) return;
      // Not awaited: the reply never waits for the save.
      rt.track(capture(rt, ctx ?? {}, exchange).catch((e: unknown) => {
        rt.logger.warn(`synap: saving the exchange failed (${errText(e)}); the reply was not affected`);
      }));
    } catch (e) {
      rt.logger.warn(`synap: saving the exchange failed (${errText(e)}); the reply was not affected`);
    }
  });

  for (const t of makeTools(rt)) {
    api.registerTool((ctx: ToolContext) => t.build(ctx ?? {}), { name: t.name });
  }

  api.registerService({
    id: 'synap',
    // Reads the account mode at gateway start, so a company account with no
    // customer id source fails here, once, naming the key, not on every turn.
    async start() {
      await withTimeout(STARTUP_TIMEOUT_MS, (signal) => rt.ensureIsolation(signal));
      if (rt.startupError) throw new Error(rt.startupError);
    },
    async stop() {
      await rt.flush();
    },
  });

  return rt;
}
