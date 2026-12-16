import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyWebhookSignature, InvalidInputError } from '../index.js';
import { hmacSha256Hex } from '../util/sha256.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// CONTRACT/ exists only in the monorepo; see surface-parity.test.ts.
const inPublicMirror = !existsSync(path.resolve(here, '../../../CONTRACT'));

describe('hmacSha256Hex agrees with node:crypto', () => {
  it('for every block boundary and for keys longer than a block', () => {
    for (const keyLength of [1, 32, 63, 64, 65, 70, 200]) {
      for (let length = 0; length <= 200; length++) {
        const key = new Uint8Array(keyLength).map((_, i) => (i * 7 + 3) & 0xff);
        const message = new Uint8Array(length).map((_, i) => (i * 31 + keyLength) & 0xff);
        expect(hmacSha256Hex(key, message)).toBe(createHmac('sha256', key).update(message).digest('hex'));
      }
    }
  });
});

describe.skipIf(inPublicMirror)('verifyWebhookSignature', () => {
  if (inPublicMirror) return;
  const corpus = JSON.parse(
    readFileSync(path.resolve(here, '../../../CONTRACT/conformance/webhook_signature.json'), 'utf8'),
  ) as { now: number; cases: { name: string; body: string; headers: Record<string, string>; secrets: string[] }[] };
  const NOW = corpus.now;

  const load = (name = 'completed event') => {
    const c = corpus.cases.find((x) => x.name === name)!;
    return { body: new TextEncoder().encode(c.body), headers: { ...c.headers }, secrets: c.secrets, secret: c.secrets[0]! };
  };
  const at = (seconds: number) => vi.setSystemTime(seconds * 1000);

  beforeEach(() => { vi.useFakeTimers(); at(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(corpus.cases)('verifies the server-signed request: $name', ({ name }) => {
    const { body, headers, secrets } = load(name);
    for (const secret of secrets) {
      expect(verifyWebhookSignature({ body, headers, secret })).toBe(true);
    }
  });

  it('accepts either secret while both sign', () => {
    const { body, headers, secrets } = load('during a rotation, both secrets sign');
    expect(secrets).toHaveLength(2);
    for (const secret of secrets) expect(verifyWebhookSignature({ body, headers, secret })).toBe(true);
  });

  it('refuses the old secret once the server stops signing with it', () => {
    const { body, headers } = load('after a rotation, the new secret alone');
    expect(verifyWebhookSignature({ body, headers, secret: load().secret })).toBe(false);
  });

  it('matches header names ignoring case, on a plain object, Headers and Map', () => {
    const { body, headers, secret } = load();
    const upper = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toUpperCase(), v]));
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    for (const h of [upper, lower, new Headers(headers), new Map(Object.entries(upper))]) {
      expect(verifyWebhookSignature({ body, headers: h, secret })).toBe(true);
    }
  });

  it('takes the two values instead of headers', () => {
    const { body, headers, secret } = load();
    const signature = headers['X-Synap-Signature']!;
    expect(verifyWebhookSignature({ body, secret, signature, timestamp: headers['X-Synap-Timestamp']! })).toBe(true);
    expect(verifyWebhookSignature({ body, secret, signature, timestamp: NOW })).toBe(true);
  });

  it('verifies a Buffer, an offset view and an ArrayBuffer', () => {
    const { body, headers, secret } = load();
    const padded = new Uint8Array(body.length + 8);
    padded.set(body, 4);
    for (const other of [Buffer.from(body), padded.subarray(4, 4 + body.length), body.slice().buffer]) {
      expect(verifyWebhookSignature({ body: other, headers, secret })).toBe(true);
    }
  });

  it.each([[300, true], [-300, true], [301, false], [-301, false]])(
    'a timestamp %i seconds away is accepted: %s', (offset, accepted) => {
      const { body, headers, secret } = load();
      at(NOW + offset);
      expect(verifyWebhookSignature({ body, headers, secret })).toBe(accepted);
    });

  it('has an adjustable tolerance, in either spelling', () => {
    const { body, headers, secret } = load();
    at(NOW + 400);
    expect(verifyWebhookSignature({ body, headers, secret, tolerance_seconds: 600 })).toBe(true);
    expect(verifyWebhookSignature({ body, headers, secret, toleranceSeconds: 600 })).toBe(true);
    at(NOW + 11);
    expect(verifyWebhookSignature({ body, headers, secret, tolerance_seconds: 10 })).toBe(false);
  });

  it('refuses a changed body, secret or signature', () => {
    const { body, headers, secret } = load();
    const changed = new Uint8Array([...body, 32]);
    expect(verifyWebhookSignature({ body: changed, headers, secret })).toBe(false);
    expect(verifyWebhookSignature({ body, headers, secret: secret.slice('whsec_'.length) })).toBe(false);
    const good = headers['X-Synap-Signature']!;
    for (const signature of ['', 'v1=', 'v1=é', good.slice(3), good.replace('v1=', 'v2=')]) {
      expect(verifyWebhookSignature({ body, secret, signature, timestamp: NOW })).toBe(false);
    }
  });

  it('refuses a missing or unreadable value', () => {
    const { body, headers, secret } = load();
    expect(verifyWebhookSignature({ body, secret })).toBe(false);
    expect(verifyWebhookSignature({ body, secret, headers: {} })).toBe(false);
    for (const name of ['X-Synap-Signature', 'X-Synap-Timestamp']) {
      const partial = { ...headers };
      delete partial[name];
      expect(verifyWebhookSignature({ body, headers: partial, secret })).toBe(false);
    }
    for (const bad of ['', 'soon', `${NOW}.0`, ` ${NOW}`, '9'.repeat(5000)]) {
      expect(verifyWebhookSignature({ body, headers: { ...headers, 'X-Synap-Timestamp': bad }, secret })).toBe(false);
    }
  });

  it('throws InvalidInputError for a caller mistake', () => {
    const { body, headers, secret } = load();
    const call = { body, headers, secret };
    for (const mistake of [
      { body: 'text' }, { body: { type: 'webhook.ping' } }, { secret: '' }, { secret: undefined },
      { tolerance_seconds: -1 }, { tolerance_seconds: NaN },
    ]) {
      expect(() => verifyWebhookSignature({ ...call, ...mistake } as never)).toThrow(InvalidInputError);
    }
  });
});
