import { describe, expect, it } from 'vitest';
import { parseConfig, type SynapPluginConfig } from '../config.js';
import { renderTemplate, resolveIdentity, resolveLinkedIdentity } from '../identity.js';

function cfg(over: Record<string, unknown> = {}): SynapPluginConfig {
  const r = parseConfig(over, { SYNAP_API_KEY: 'k' });
  if (!r.ok) throw new Error(r.errors.join('; '));
  return r.config;
}

const tg = { channel: 'telegram', senderId: '111', chatId: '111', trigger: 'user' };
const links = { alice: ['telegram:111', 'discord:987654321'] };

describe('resolveLinkedIdentity (mirrors OpenClaw resolveLinkedDirectPeerId)', () => {
  it('matches a channel-prefixed peer', () => {
    expect(resolveLinkedIdentity(links, 'telegram', '111')).toBe('alice');
    expect(resolveLinkedIdentity(links, 'discord', '987654321')).toBe('alice');
  });
  it('matches the bare peer id and ignores case', () => {
    expect(resolveLinkedIdentity({ Bob: ['U123ABC'] }, 'slack', 'u123abc')).toBe('Bob');
  });
  it('does not match another channel with the same id', () => {
    expect(resolveLinkedIdentity(links, 'whatsapp', '111')).toBeNull();
  });
  it('tolerates malformed config', () => {
    expect(resolveLinkedIdentity({ x: 'telegram:111' as unknown as string[] }, 'telegram', '111')).toBeNull();
    expect(resolveLinkedIdentity(undefined, 'telegram', '111')).toBeNull();
  });
});

describe('resolveIdentity', () => {
  it('namespaces the sender by channel by default', () => {
    expect(resolveIdentity(tg, cfg(), undefined, 'equals_customer')).toEqual({ ok: true, userId: 'telegram:111', linked: false });
  });

  it('gives two senders two users', () => {
    const a = resolveIdentity(tg, cfg(), undefined, 'equals_customer');
    const b = resolveIdentity({ ...tg, senderId: '222' }, cfg(), undefined, 'equals_customer');
    expect(a.ok && b.ok && a.userId !== b.userId).toBe(true);
  });

  it('keeps the same id on two channels apart', () => {
    const a = resolveIdentity(tg, cfg(), undefined, 'equals_customer');
    const b = resolveIdentity({ ...tg, channel: 'discord' }, cfg(), undefined, 'equals_customer');
    expect(a.ok && b.ok && a.userId !== b.userId).toBe(true);
  });

  it('makes one person linked across two channels one user', () => {
    const a = resolveIdentity(tg, cfg(), links, 'equals_customer');
    const b = resolveIdentity({ channel: 'discord', senderId: '987654321', trigger: 'user' }, cfg(), links, 'equals_customer');
    expect(a).toEqual({ ok: true, userId: 'linked:alice', linked: true });
    expect(b).toEqual(a);
  });

  it('lowercases the channel', () => {
    const r = resolveIdentity({ ...tg, channel: 'Telegram' }, cfg(), undefined, undefined);
    expect(r.ok && r.userId).toBe('telegram:111');
  });

  it('renders a custom template', () => {
    const r = resolveIdentity({ ...tg, accountId: 'bot2', agentId: 'support' }, cfg({ userIdTemplate: '{agent}-{account}-{channel}-{sender}' }), undefined, undefined);
    expect(r.ok && r.userId).toBe('support-bot2-telegram-111');
    expect(renderTemplate('{sender}', { channel: 'c', sender: 's', account: 'a', agent: 'g' })).toBe('s');
  });

  it('maps owner-private audience to ownerUserId', () => {
    const r = resolveIdentity(
      { trigger: 'user', audience: { kind: 'owner-private', agentId: 'main' } },
      cfg({ ownerUserId: 'owner-gaurav' }), undefined, 'equals_customer');
    expect(r).toEqual({ ok: true, userId: 'owner-gaurav', linked: false });
  });

  it('uses ownerUserId even when the owner writes from a channel', () => {
    const r = resolveIdentity({ ...tg, audience: { kind: 'owner-private', agentId: 'main' } }, cfg({ ownerUserId: 'owner' }), undefined, undefined);
    expect(r.ok && r.userId).toBe('owner');
  });

  it('falls back to the sender for owner-private when ownerUserId is unset', () => {
    const r = resolveIdentity({ ...tg, audience: { kind: 'owner-private', agentId: 'main' } }, cfg(), undefined, undefined);
    expect(r.ok && r.userId).toBe('telegram:111');
  });

  it('skips a turn with no sender instead of using a shared user', () => {
    expect(resolveIdentity({ trigger: 'user' }, cfg(), undefined, undefined)).toEqual({ ok: false, reason: 'no_sender' });
    expect(resolveIdentity({ senderId: '1', trigger: 'user' }, cfg(), undefined, undefined)).toEqual({ ok: false, reason: 'no_sender' });
    expect(resolveIdentity({ trigger: 'user', audience: { kind: 'owner-private', agentId: 'main' } }, cfg(), undefined, undefined))
      .toEqual({ ok: false, reason: 'no_sender' });
  });

  it('skips system runs (cron, heartbeat, memory flush)', () => {
    for (const trigger of ['cron', 'heartbeat', 'memory']) {
      expect(resolveIdentity({ ...tg, trigger }, cfg(), undefined, undefined)).toEqual({ ok: false, reason: 'system_run' });
    }
  });

  describe('account modes (spec 3.2)', () => {
    it('B2C never sends a customer id, whatever the config says', () => {
      const r1 = resolveIdentity(tg, cfg({ customerIdSource: 'static', customerId: 'acme' }), undefined, 'equals_customer');
      const r2 = resolveIdentity(tg, cfg({ customerIdSource: 'channel' }), undefined, 'equals_customer');
      expect(r1).toEqual({ ok: true, userId: 'telegram:111', linked: false });
      expect(r2).toEqual({ ok: true, userId: 'telegram:111', linked: false });
    });

    it('strict with a static customer sends it', () => {
      const r = resolveIdentity(tg, cfg({ customerIdSource: 'static', customerId: 'acme' }), undefined, 'strict');
      expect(r).toEqual({ ok: true, userId: 'telegram:111', customerId: 'acme', linked: false });
    });

    it('strict with customerIdSource channel uses {channel}:{chat id}', () => {
      const r = resolveIdentity({ ...tg, chatId: '-100555' }, cfg({ customerIdSource: 'channel' }), undefined, 'strict');
      expect(r.ok && r.customerId).toBe('telegram:-100555');
    });

    it('strict with no customer skips the turn', () => {
      expect(resolveIdentity(tg, cfg(), undefined, 'strict')).toEqual({ ok: false, reason: 'no_customer' });
      expect(resolveIdentity({ ...tg, chatId: undefined }, cfg({ customerIdSource: 'channel' }), undefined, 'strict'))
        .toEqual({ ok: false, reason: 'no_customer' });
    });

    it('unknown mode sends a configured customer and lets the server decide', () => {
      const r = resolveIdentity(tg, cfg({ customerIdSource: 'static', customerId: 'acme' }), undefined, undefined);
      expect(r.ok && r.customerId).toBe('acme');
      const r2 = resolveIdentity(tg, cfg(), undefined, undefined);
      expect(r2).toEqual({ ok: true, userId: 'telegram:111', linked: false });
    });
  });
});
