/**
 * Telemetry opt-out, matching Python's SDKConfig.telemetry: on by default;
 * `telemetry: false` or SYNAP_TELEMETRY=0 stops the context-audit event.
 * Cache-hit reports are not telemetry here (the server bills from them).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { telemetryEnabled } from '../util/telemetry.js';

let assembled = 0;

beforeEach(() => {
  vi.resetModules();
  assembled = 0;
  delete process.env['SYNAP_TELEMETRY'];
  vi.doMock('../grpc/stream-client.js', () => ({
    GrpcStreamClient: class {
      async connect() {}
      async disconnect() {}
      get isConnected() { return true; }
      sendConversationEvent() {}
      sendSessionControl() {}
      sendContextUsed() {}
      sendContextAssembled() { assembled += 1; }
    },
  }));
});

afterEach(() => { delete process.env['SYNAP_TELEMETRY']; });

async function fetchOnce(options: Record<string, unknown> = {}) {
  const { SynapClient } = await import('../client.js');
  const c = new SynapClient({
    _force_new: true, apiKey: 'k', clientId: 'c', instanceId: 'inst_0123456789abcdef',
    history_search_model: null,
    fetchImpl: (async () => new Response('{}')) as never,
    ...options,
  } as never);
  await c.instance.listen();
  await c.user.context.fetch({ user_id: 'u1', search_query: ['coffee'] } as never);
  await new Promise((r) => setTimeout(r, 0));
  return assembled;
}

describe('telemetryEnabled', () => {
  it('is on by default', () => {
    expect(telemetryEnabled()).toBe(true);
    expect(telemetryEnabled(undefined)).toBe(true);
  });
  it('follows the option', () => {
    expect(telemetryEnabled(false)).toBe(false);
    expect(telemetryEnabled(true)).toBe(true);
  });
  it.each(['0', 'false', 'no', 'off', 'OFF'])('SYNAP_TELEMETRY=%s turns it off', (v) => {
    process.env['SYNAP_TELEMETRY'] = v;
    expect(telemetryEnabled(true)).toBe(false);
  });
  it('the env var wins in both directions', () => {
    process.env['SYNAP_TELEMETRY'] = '1';
    expect(telemetryEnabled(false)).toBe(true);
  });
  it('an unrecognised env value keeps the option', () => {
    process.env['SYNAP_TELEMETRY'] = 'maybe';
    expect(telemetryEnabled(false)).toBe(false);
    expect(telemetryEnabled()).toBe(true);
  });
});

describe('context-audit event', () => {
  it('is sent by default (control)', async () => {
    expect(await fetchOnce()).toBe(1);
  });
  it('is not sent with telemetry: false', async () => {
    expect(await fetchOnce({ telemetry: false })).toBe(0);
  });
  it('is not sent with SYNAP_TELEMETRY=0', async () => {
    process.env['SYNAP_TELEMETRY'] = '0';
    expect(await fetchOnce()).toBe(0);
  });
});
