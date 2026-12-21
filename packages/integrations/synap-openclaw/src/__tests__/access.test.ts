/**
 * F-T5: with conversation access off, the plugin says once, clearly, what the
 * operator must set. It never fails silently.
 */
import { describe, expect, it } from 'vitest';
import { registerSynap } from '../plugin.js';
import { ENV, fakeApi, fakeSynap } from './helpers.js';

const KEY = 'plugins.entries.synap.hooks.allowConversationAccess';

function logsFor(allow: boolean | undefined, pluginConfig: Record<string, unknown> = {}, dmScope = 'per-channel-peer') {
  const api = fakeApi({
    pluginConfig,
    config: {
      session: { dmScope },
      plugins: { entries: { synap: allow === undefined ? {} : { hooks: { allowConversationAccess: allow } } } },
    },
  });
  registerSynap(api, { fetchImpl: fakeSynap().fetchImpl, env: ENV });
  return api.logs;
}

describe('conversation access notice', () => {
  it('unset: one warning naming the key and the value to set', () => {
    const logs = logsFor(undefined).filter((l) => l.message.includes(KEY));
    expect(logs).toHaveLength(1);
    expect(logs[0]!.level).toBe('warn');
    expect(logs[0]!.message).toContain(`${KEY}: true`);
    expect(logs[0]!.message).toContain('only the memory tools work');
  });

  it('explicitly false: one error saying the hooks are blocked', () => {
    const logs = logsFor(false).filter((l) => l.message.includes(KEY));
    expect(logs).toHaveLength(1);
    expect(logs[0]!.level).toBe('error');
    expect(logs[0]!.message).toContain('blocks auto-recall and auto-capture');
  });

  it('true: no notice', () => {
    expect(logsFor(true).filter((l) => l.message.includes(KEY))).toHaveLength(0);
  });

  it('no notice when both hooks are switched off (tools only)', () => {
    expect(logsFor(undefined, { autoRecall: false, autoCapture: false }).filter((l) => l.message.includes(KEY))).toHaveLength(0);
  });

  it('the hooks are still registered, so OpenClaw also reports the block itself', () => {
    const api = fakeApi({ config: { plugins: { entries: { synap: {} } } } });
    registerSynap(api, { fetchImpl: fakeSynap().fetchImpl, env: ENV });
    expect([...api.hooks.keys()].sort()).toEqual(['agent_end', 'before_prompt_build']);
  });
});

describe('dmScope notice', () => {
  it('warns once when DMs share the main session', () => {
    const logs = logsFor(true, {}, 'main').filter((l) => l.message.includes('session.dmScope'));
    expect(logs).toHaveLength(1);
    expect(logs[0]!.message).toContain('per-channel-peer');
  });

  it('is quiet with per-channel-peer', () => {
    expect(logsFor(true).filter((l) => l.message.includes('session.dmScope'))).toHaveLength(0);
  });
});
