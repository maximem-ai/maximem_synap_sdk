/**
 * Who a call reads and writes memory for, and the account's isolation mode.
 *
 * Synap has two ids: `user_id` and `customer_id`. Which ones a call may send
 * depends on the account, which `GET /api/v1/auth/whoami` reports as
 * `user_context_isolation`:
 *
 *   equals_customer  individual-user ("B2C") account: send user_id only. The
 *                    server answers 400 to a call that carries a customer_id.
 *   strict           company ("B2B") account: customer_id is required.
 *
 * The mode is read once per process (per API key and base URL) at first use,
 * never at import time, and cached. When whoami cannot be read (Synap down, an
 * older server) the mode is unknown and nothing is enforced here; the server
 * still enforces it.
 */

import type { Credentials } from './types.js';
import { fingerprint } from './scope-guard.js';
import { newCorrelationId } from './util/correlation.js';
import { USER_AGENT } from './version.js';
import { withTimeout } from './history.js';

export const B2C_ISOLATION = 'equals_customer';
export const B2B_ISOLATION = 'strict';

/** What to retry after when whoami could not be read. */
const WHOAMI_RETRY_AFTER_MS = 30_000;

/**
 * A setup mistake the developer has to fix, such as a company account with no
 * `customerId`. Thrown from the first call that hits it, with a message that
 * names the option to set. Synap being slow or down never produces one.
 */
export class SynapConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SynapConfigError';
  }
}

interface IsolationEntry {
  /** The answer: the mode string, or null when the server did not say. */
  value?: string | null;
  pending?: Promise<string | null>;
  failedAt?: number;
}

const isolationCache = new Map<string, IsolationEntry>();

/** Test hook: forget every cached isolation mode. */
export function resetIsolationCache(): void {
  isolationCache.clear();
}

export interface ReadIsolationParams {
  credentials: Credentials;
  baseUrl: string;
  /** How long this caller waits. The read itself carries on and is cached when it lands. */
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

/**
 * The account's isolation mode, or undefined when it is not known (yet).
 * Never throws.
 */
export async function readIsolation(params: ReadIsolationParams): Promise<string | undefined> {
  const key = `${params.baseUrl}|${fingerprint(params.credentials.api_key)}`;
  let entry = isolationCache.get(key);
  if (entry && entry.value !== undefined) return entry.value ?? undefined;
  if (!entry) {
    entry = {};
    isolationCache.set(key, entry);
  }
  if (!entry.pending) {
    if (entry.failedAt !== undefined && Date.now() - entry.failedAt < WHOAMI_RETRY_AFTER_MS) {
      return undefined;
    }
    const e = entry;
    e.pending = fetchIsolation(params)
      .then((value) => {
        e.value = value;
        e.failedAt = undefined;
        return value;
      })
      .catch((err: unknown) => {
        e.failedAt = Date.now();
        console.warn(`[synap] could not read the account's isolation mode (whoami): ${errText(err)}`);
        return null;
      })
      .finally(() => {
        e.pending = undefined;
      });
  }
  const answer = await raceTimeout(entry.pending!, params.timeoutMs);
  return answer ?? undefined;
}

async function fetchIsolation(params: ReadIsolationParams): Promise<string | null> {
  const { credentials, baseUrl } = params;
  const res = await (params.fetchImpl ?? fetch)(`${baseUrl}/api/v1/auth/whoami`, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${credentials.api_key}`,
      'X-Client-ID': credentials.client_id,
      'X-Instance-ID': credentials.instance_id,
      'X-Correlation-ID': newCorrelationId(),
      'Accept': 'application/json',
      'User-Agent': USER_AGENT,
    },
    // Bounded on its own: callers stop waiting at their recall timeout, but
    // the read carries on so the next call can use it.
    signal: withTimeout(undefined, 10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as Record<string, unknown>;
  const iso = data['user_context_isolation'];
  return typeof iso === 'string' && iso ? iso : null;
}

/** `p`, or null when it has not settled within `ms`. */
export function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  if (!(ms > 0)) return Promise.resolve(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export function errText(err: unknown): string {
  if (err instanceof Error) return err.name === 'AbortError' ? 'timed out' : err.message;
  return String(err);
}

// ─── Per-call identity ────────────────────────────────────────────────────────

/** The ids a call can name. */
export interface SynapIdentity {
  userId?: string;
  customerId?: string;
  conversationId?: string;
}

/** The ids a call goes out with, after the account's rules are applied. */
export interface ResolvedIdentity {
  userId: string;
  /** Absent on an individual-user account, and whenever none was configured. */
  customerId?: string;
  conversationId: string;
}

/**
 * Applies the account's isolation rules to configured ids. One per
 * `synapMemory()` instance, so its warnings are logged once per instance.
 */
export class IdentityResolver {
  private warnedDropped = false;
  private warnedNoUser = false;
  private readonly minted = new Map<string, string>();

  constructor(
    private readonly params: {
      credentials: Credentials;
      baseUrl: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  /**
   * The ids for one call, or null when there is no user (memory is skipped for
   * that call, with one log line per instance; never a shared default user).
   *
   * @throws SynapConfigError on a company account with no customer id.
   */
  async resolve(ids: SynapIdentity, timeoutMs: number): Promise<ResolvedIdentity | null> {
    const userId = clean(ids.userId);
    if (!userId) {
      if (!this.warnedNoUser) {
        this.warnedNoUser = true;
        console.warn(
          '[synap] no userId for this call, so memory is skipped for it. Set userId in '
          + 'synapMemory({ userId }) or providerOptions.synap.userId.',
        );
      }
      return null;
    }
    let customerId = clean(ids.customerId);
    const isolation = await readIsolation({ ...this.params, timeoutMs });

    if (isolation === B2C_ISOLATION && customerId) {
      if (!this.warnedDropped) {
        this.warnedDropped = true;
        console.warn(
          '[synap] this Synap account is an individual-user account '
          + "(user_context_isolation='equals_customer'), which does not accept a customer id. "
          + 'customerId is ignored; remove it from your config.',
        );
      }
      customerId = undefined;
    }
    if (isolation === B2B_ISOLATION && !customerId) {
      throw new SynapConfigError(
        "This Synap account is a company account (user_context_isolation='strict'), which "
        + 'requires a customer id on every call. Set `customerId` in synapMemory({ customerId }) '
        + 'or pass it per call as providerOptions.synap.customerId.',
      );
    }

    const conversationId = clean(ids.conversationId) ?? this.mint(userId, customerId);
    return { userId, ...(customerId ? { customerId } : {}), conversationId };
  }

  /**
   * A conversation id for calls that named none: one per user (and customer)
   * per instance, so a user's turns go to one conversation for the life of the
   * process. Pass `conversationId` to keep threads apart or stable across
   * restarts.
   */
  private mint(userId: string, customerId: string | undefined): string {
    const key = `${customerId ?? ''}\u0000${userId}`;
    let id = this.minted.get(key);
    if (!id) {
      id = `vercel-ai:${newCorrelationId()}`;
      this.minted.set(key, id);
    }
    return id;
  }
}

function clean(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}
