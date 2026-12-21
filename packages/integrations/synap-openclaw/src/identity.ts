/**
 * Who a turn belongs to, in Synap's terms (user id, optional customer id).
 *
 * Inputs come only from host-supplied context fields (SPIKE.md): the hook's
 * `channel` / `senderId` / `chatId`, or the tool context's `messageChannel` /
 * `requesterSenderId` / `nativeChannelId`, plus the host-minted
 * `memoryAudience`. Nothing is parsed out of prompt text or session keys.
 *
 * Rules:
 * - owner-private audience + `ownerUserId` set -> that id.
 * - otherwise a sender is required; without one the turn is skipped. There is
 *   no shared fallback user.
 * - a sender listed in `session.identityLinks` becomes the link's key, so one
 *   person linked across channels is one Synap user.
 * - customer id follows the account's isolation mode (B2C: never sent).
 */
import type { SynapPluginConfig } from './config.js';
import type { MemoryAudience } from './types.js';

/** What `GET /api/v1/auth/whoami` reports; undefined when the server did not say. */
export type IsolationMode = 'equals_customer' | 'strict' | undefined;

export interface TurnFacts {
  channel?: string;
  senderId?: string;
  chatId?: string;
  accountId?: string;
  agentId?: string;
  audience?: MemoryAudience;
  trigger?: string;
}

export type Identity =
  | { ok: true; userId: string; customerId?: string; linked: boolean }
  | { ok: false; reason: 'system_run' | 'no_sender' | 'no_customer' };

function clean(v: string | undefined): string {
  return (v ?? '').trim();
}

/**
 * The `session.identityLinks` key a sender belongs to, matched the way
 * OpenClaw's own session routing matches it: the bare peer id or
 * `<channel>:<peer id>`, case-insensitively (`resolveLinkedDirectPeerId`).
 */
export function resolveLinkedIdentity(
  identityLinks: Record<string, unknown> | undefined,
  channel: string,
  senderId: string,
): string | null {
  if (!identityLinks || !senderId) return null;
  const candidates = new Set([senderId.toLowerCase()]);
  if (channel) candidates.add(`${channel.toLowerCase()}:${senderId.toLowerCase()}`);
  for (const [key, peers] of Object.entries(identityLinks)) {
    const k = key.trim();
    if (!k || !Array.isArray(peers)) continue;
    for (const p of peers) {
      if (typeof p === 'string' && candidates.has(p.trim().toLowerCase())) return k;
    }
  }
  return null;
}

export function renderTemplate(
  template: string,
  values: { channel: string; sender: string; account: string; agent: string },
): string {
  return template.replace(/\{(channel|sender|account|agent)\}/g, (_m, k: keyof typeof values) => values[k]);
}

export function resolveIdentity(
  facts: TurnFacts,
  cfg: SynapPluginConfig,
  identityLinks: Record<string, unknown> | undefined,
  isolation: IsolationMode,
): Identity {
  const trigger = clean(facts.trigger);
  if (trigger && trigger !== 'user') return { ok: false, reason: 'system_run' };

  const channel = clean(facts.channel).toLowerCase();
  const sender = clean(facts.senderId);

  let userId: string | undefined;
  let linked = false;
  if (facts.audience?.kind === 'owner-private' && cfg.ownerUserId) {
    userId = cfg.ownerUserId;
  } else if (sender && channel) {
    const link = resolveLinkedIdentity(identityLinks, channel, sender);
    linked = link !== null;
    userId = renderTemplate(cfg.userIdTemplate, {
      channel: link !== null ? 'linked' : channel,
      sender: link ?? sender,
      account: clean(facts.accountId) || 'default',
      agent: clean(facts.agentId) || 'main',
    });
  }
  if (!userId) return { ok: false, reason: 'no_sender' };

  // B2C: the server refuses any customer id, so none is ever sent.
  if (isolation === 'equals_customer') return { ok: true, userId, linked };

  let customerId: string | undefined;
  if (cfg.customerIdSource === 'static') {
    customerId = cfg.customerId;
  } else if (cfg.customerIdSource === 'channel') {
    const chat = clean(facts.chatId);
    if (chat && channel) customerId = `${channel}:${chat}`;
  }
  if (!customerId && isolation === 'strict') return { ok: false, reason: 'no_customer' };
  return { ok: true, userId, linked, ...(customerId ? { customerId } : {}) };
}
