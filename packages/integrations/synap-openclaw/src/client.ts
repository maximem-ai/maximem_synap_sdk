/**
 * A small fetch-based client for the four Synap REST routes this plugin uses.
 *
 * Why not `@maximem/synap-js-sdk`: its runtime entry is HTTP-only, but it lists
 * `@grpc/grpc-js`, `@grpc/proto-loader` and `onnxruntime-node` as
 * optionalDependencies, and npm installs optional dependencies by default.
 * OpenClaw installs plugin dependencies with npm into its managed plugin
 * project, so depending on the SDK would put gRPC and a native ONNX runtime on
 * every gateway. This client has no dependencies. Paths and bodies follow
 * `synap/sdk/CONTRACT/endpoints.yaml` (backend paths, not the public aliases).
 */
import { USER_AGENT } from './version.js';

export interface WhoAmI {
  clientId: string;
  instanceId: string;
  /** `equals_customer` (individual-user account) or `strict` (company account). */
  isolation: string | undefined;
}

export interface RecalledMemory {
  type: string;
  content: string;
}

export interface FetchContextParams {
  userId: string;
  customerId?: string;
  query: string;
  maxResults?: number;
  mode?: 'fast' | 'accurate';
  signal?: AbortSignal;
}

export interface RecordMessageParams {
  conversationId: string;
  sessionId?: string;
  role: 'user' | 'assistant';
  content: string;
  userId: string;
  customerId?: string;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface CreateMemoryParams {
  text: string;
  userId: string;
  customerId?: string;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface ForgetParams {
  description: string;
  userId: string;
  customerId?: string;
  signal?: AbortSignal;
}

export class SynapHttpError extends Error {
  constructor(readonly status: number, readonly route: string, body: string) {
    super(`Synap ${route} failed (HTTP ${status})${body ? `: ${body.slice(0, 300)}` : ''}`);
    this.name = 'SynapHttpError';
  }
}

export interface SynapClientOptions {
  apiKey: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

const CONTEXT_FIELDS: Array<[string, string, string]> = [
  // [response list, item text field, label]
  ['facts', 'content', 'fact'],
  ['preferences', 'content', 'preference'],
  ['episodes', 'summary', 'episode'],
  ['temporal_events', 'content', 'event'],
  ['emotions', 'context', 'emotion'],
];

export class SynapClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  #clientId = '';
  #instanceId = '';

  constructor(opts: SynapClientOptions) {
    this.#apiKey = opts.apiKey;
    this.#baseUrl = opts.baseUrl;
    this.#fetch = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  }

  #headers(): Record<string, string> {
    // The key alone authenticates every route; the ids are added once whoami
    // has resolved them, matching the SDKs' headers.
    return {
      Authorization: `Bearer ${this.#apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      ...(this.#clientId ? { 'X-Client-ID': this.#clientId } : {}),
      ...(this.#instanceId ? { 'X-Instance-ID': this.#instanceId } : {}),
    };
  }

  async #request(method: 'GET' | 'POST', path: string, route: string, body?: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const res = await this.#fetch(`${this.#baseUrl}${path}`, {
      method,
      headers: this.#headers(),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new SynapHttpError(res.status, route, text);
    }
    const data = (await res.json().catch(() => ({}))) as unknown;
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  }

  /** `GET /api/v1/auth/whoami`. */
  async whoami(signal?: AbortSignal): Promise<WhoAmI> {
    const d = await this.#request('GET', '/api/v1/auth/whoami', 'whoami', undefined, signal);
    const iso = d['user_context_isolation'];
    this.#clientId = String(d['client_id'] ?? '');
    this.#instanceId = String(d['instance_id'] ?? '');
    return {
      clientId: this.#clientId,
      instanceId: this.#instanceId,
      isolation: typeof iso === 'string' ? iso : undefined,
    };
  }

  /** `POST /v1/context/user/fetch`, flattened to text items. */
  async fetchUserContext(p: FetchContextParams): Promise<RecalledMemory[]> {
    const body: Record<string, unknown> = {
      user_id: p.userId,
      search_query: [p.query],
      max_results: p.maxResults ?? 8,
      types: ['all'],
      mode: p.mode ?? 'fast',
      include_conversation_context: false,
      include_source_evidence: false,
    };
    if (p.customerId) body['customer_id'] = p.customerId;
    const d = await this.#request('POST', '/v1/context/user/fetch', 'context fetch', body, p.signal);
    const ctx = (d['context'] && typeof d['context'] === 'object' ? d['context'] : d) as Record<string, unknown>;
    const out: RecalledMemory[] = [];
    for (const [list, field, label] of CONTEXT_FIELDS) {
      const items = ctx[list];
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const text = rec[field] ?? rec['content'];
        if (typeof text === 'string' && text.trim()) out.push({ type: label, content: text.trim() });
      }
    }
    return out;
  }

  /** `POST /v1/conversations/messages`: one turn of a conversation. */
  async recordMessage(p: RecordMessageParams): Promise<void> {
    const body: Record<string, unknown> = {
      conversation_id: p.conversationId,
      role: p.role,
      content: p.content,
      user_id: p.userId,
      metadata: p.metadata ?? {},
    };
    if (p.sessionId) body['session_id'] = p.sessionId;
    if (p.customerId) body['customer_id'] = p.customerId;
    await this.#request('POST', '/v1/conversations/messages', 'record message', body, p.signal);
  }

  /** `POST /api/v1/memories/create` with one text document. */
  async createMemory(p: CreateMemoryParams): Promise<string> {
    const body: Record<string, unknown> = {
      document: p.text,
      document_type: 'ai-chat-conversation',
      user_id: p.userId,
      customer_id: p.customerId ?? null,
      mode: 'fast',
      metadata: p.metadata ?? {},
    };
    const d = await this.#request('POST', '/api/v1/memories/create', 'memory create', body, p.signal);
    return String(d['ingestion_id'] ?? '');
  }

  /** `POST /api/v1/memories/forget`, mode "direct", scoped to one user. */
  async forget(p: ForgetParams): Promise<{ status: string; deleted: number }> {
    const body: Record<string, unknown> = {
      description: p.description,
      user_id: p.userId,
      customer_id: p.customerId ?? null,
      scope: null,
      mode: 'direct',
    };
    const d = await this.#request('POST', '/api/v1/memories/forget', 'memory forget', body, p.signal);
    const ids = d['deleted_ids'];
    return { status: String(d['status'] ?? ''), deleted: Array.isArray(ids) ? ids.length : 0 };
  }
}
