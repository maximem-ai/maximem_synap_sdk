/**
 * Verify a memory status webhook delivery.
 *
 * `X-Synap-Timestamp` is unix seconds. `X-Synap-Signature` holds one or more
 * comma-separated `v1=<hex>` values (two while a rotated secret still signs),
 * each the HMAC-SHA256 of `timestamp + "." + body`, keyed with the whole signing
 * secret including its `whsec_` prefix.
 *
 * Mirrors Python's `maximem_synap/webhooks.py`; both assert against
 * `CONTRACT/conformance/webhook_signature.json`.
 */
import { InvalidInputError } from './errors.js';
import { hmacSha256Hex } from './util/sha256.js';

/** A Fetch `Headers` or `Map`, or a plain object such as Node's `req.headers`. */
export type WebhookHeaders =
  | { forEach(callback: (value: string, key: string) => void): void }
  | Record<string, string | string[] | undefined>;

export interface VerifyWebhookSignatureOptions {
  /** The request body exactly as received, before any JSON parsing. */
  body: Uint8Array | ArrayBuffer;
  /** The instance's signing secret (`whsec_...`). */
  secret: string;
  /** The request headers. Names are matched ignoring case. */
  headers?: WebhookHeaders | undefined;
  /** The `X-Synap-Signature` value, instead of `headers`. */
  signature?: string | string[] | null | undefined;
  /** The `X-Synap-Timestamp` value, instead of `headers`. */
  timestamp?: string | string[] | number | null | undefined;
  /** How far the timestamp may be from now. Default 300. */
  tolerance_seconds?: number | undefined;
  toleranceSeconds?: number | undefined;
}

function header(headers: WebhookHeaders | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const values: string[] = [];
  const take = (value: unknown, key: string): void => {
    if (key.toLowerCase() === name && value !== undefined) values.push(String(value));
  };
  if (typeof headers.forEach === 'function') {
    (headers.forEach as (cb: typeof take) => void).call(headers, take);
  } else {
    for (const [key, value] of Object.entries(headers)) take(value, key);
  }
  return values.length ? values.join(',') : undefined;
}

/** Compares without stopping at the first difference. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Whether a webhook request was signed by Synap with this secret, recently.
 *
 * Returns false when no signature matches, the timestamp is outside the
 * tolerance, or either value is missing. Throws `InvalidInputError` when `body`
 * is not bytes, `secret` is empty, or the tolerance is negative. Synchronous.
 */
export function verifyWebhookSignature(options: VerifyWebhookSignatureOptions): boolean {
  const { body, secret, headers } = options;
  const isBuffer = Object.prototype.toString.call(body) === '[object ArrayBuffer]';
  if (!isBuffer && !ArrayBuffer.isView(body)) {
    throw new InvalidInputError('body must be the raw request body as bytes');
  }
  if (typeof secret !== 'string' || !secret) {
    throw new InvalidInputError('secret must be a non-empty string');
  }
  const tolerance = options.tolerance_seconds ?? options.toleranceSeconds ?? 300;
  if (!(tolerance >= 0)) {
    throw new InvalidInputError('tolerance_seconds must be zero or greater');
  }

  const signature = options.signature ?? header(headers, 'x-synap-signature');
  const rawTimestamp = options.timestamp ?? header(headers, 'x-synap-timestamp');
  if (signature === undefined || rawTimestamp === undefined) return false;
  const timestamp = String(rawTimestamp);
  if (!/^[0-9]{1,15}$/.test(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > tolerance) return false;

  const bytes = ArrayBuffer.isView(body)
    ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    : new Uint8Array(body);
  const encoder = new TextEncoder();
  const prefix = encoder.encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.length + bytes.length);
  signed.set(prefix);
  signed.set(bytes, prefix.length);
  const expected = `v1=${hmacSha256Hex(encoder.encode(secret), signed)}`;

  let matched = false;
  for (const value of String(signature).split(',')) {
    matched = constantTimeEqual(value.trim(), expected) || matched;
  }
  return matched;
}
