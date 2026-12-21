/**
 * Plugin config: defaults, validation, and the API key lookup.
 *
 * OpenClaw validates `plugins.entries.synap.config` against the manifest's
 * JSON Schema before the plugin loads. This module repeats the checks that
 * matter at runtime (and the cross-field ones JSON Schema cannot express),
 * so a host that skipped validation still gets a clear error naming the key.
 */

export const DEFAULT_BASE_URL = 'https://synap-cloud-prod.maximem.ai';
export const CONFIG_PREFIX = 'plugins.entries.synap.config';

export type CustomerIdSource = 'none' | 'static' | 'channel';

export interface SynapPluginConfig {
  apiKey: string;
  baseUrl: string;
  autoRecall: boolean;
  autoCapture: boolean;
  recallTimeoutMs: number;
  userIdTemplate: string;
  customerIdSource: CustomerIdSource;
  customerId?: string;
  ownerUserId?: string;
  enableForget: boolean;
}

const KNOWN_KEYS = new Set([
  'apiKey', 'baseUrl', 'autoRecall', 'autoCapture', 'recallTimeoutMs', 'userIdTemplate',
  'customerIdSource', 'customerId', 'ownerUserId', 'enableForget',
]);

const TEMPLATE_PLACEHOLDERS = new Set(['channel', 'sender', 'account', 'agent']);

export type ParseResult =
  | { ok: true; config: SynapPluginConfig }
  | { ok: false; errors: string[]; missingApiKey: boolean };

function optionalString(raw: Record<string, unknown>, key: string, errors: string[]): string | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') {
    errors.push(`${CONFIG_PREFIX}.${key} must be a string`);
    return undefined;
  }
  const t = v.trim();
  return t === '' ? undefined : t;
}

function bool(raw: Record<string, unknown>, key: string, dflt: boolean, errors: string[]): boolean {
  const v = raw[key];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== 'boolean') {
    errors.push(`${CONFIG_PREFIX}.${key} must be true or false`);
    return dflt;
  }
  return v;
}

/** Placeholders used in a template, e.g. `{channel}:{sender}` -> channel, sender. */
export function templatePlaceholders(template: string): string[] {
  return [...template.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1] ?? '');
}

export function parseConfig(
  input: Record<string, unknown> | undefined,
  env: Record<string, string | undefined> = process.env,
): ParseResult {
  const raw = input ?? {};
  const errors: string[] = [];

  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) errors.push(`${CONFIG_PREFIX}.${key} is not a known setting`);
  }

  const apiKey = optionalString(raw, 'apiKey', errors) ?? env['SYNAP_API_KEY']?.trim() ?? '';
  const baseUrl = (optionalString(raw, 'baseUrl', errors) ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(baseUrl)) errors.push(`${CONFIG_PREFIX}.baseUrl must start with http:// or https://`);

  let recallTimeoutMs = 1500;
  const rt = raw['recallTimeoutMs'];
  if (rt !== undefined && rt !== null) {
    if (typeof rt !== 'number' || !Number.isInteger(rt) || rt < 100 || rt > 30000) {
      errors.push(`${CONFIG_PREFIX}.recallTimeoutMs must be a whole number from 100 to 30000`);
    } else {
      recallTimeoutMs = rt;
    }
  }

  const userIdTemplate = optionalString(raw, 'userIdTemplate', errors) ?? '{channel}:{sender}';
  const used = templatePlaceholders(userIdTemplate);
  if (!used.includes('sender')) {
    errors.push(`${CONFIG_PREFIX}.userIdTemplate must contain {sender}, or every sender would share one memory`);
  }
  for (const p of used) {
    if (!TEMPLATE_PLACEHOLDERS.has(p)) {
      errors.push(`${CONFIG_PREFIX}.userIdTemplate has an unknown placeholder {${p}} (use {channel}, {sender}, {account}, {agent})`);
    }
  }

  let customerIdSource: CustomerIdSource = 'none';
  const cs = raw['customerIdSource'];
  if (cs !== undefined && cs !== null) {
    if (cs === 'none' || cs === 'static' || cs === 'channel') customerIdSource = cs;
    else errors.push(`${CONFIG_PREFIX}.customerIdSource must be one of none, static, channel`);
  }
  const customerId = optionalString(raw, 'customerId', errors);
  if (customerIdSource === 'static' && !customerId) {
    errors.push(`${CONFIG_PREFIX}.customerId is required when ${CONFIG_PREFIX}.customerIdSource is "static"`);
  }

  const ownerUserId = optionalString(raw, 'ownerUserId', errors);

  const config: SynapPluginConfig = {
    apiKey,
    baseUrl,
    autoRecall: bool(raw, 'autoRecall', true, errors),
    autoCapture: bool(raw, 'autoCapture', true, errors),
    recallTimeoutMs,
    userIdTemplate,
    customerIdSource,
    ...(customerId ? { customerId } : {}),
    ...(ownerUserId ? { ownerUserId } : {}),
    enableForget: bool(raw, 'enableForget', false, errors),
  };

  const missingApiKey = !apiKey;
  if (missingApiKey) {
    errors.push(`no Synap API key: set ${CONFIG_PREFIX}.apiKey or the SYNAP_API_KEY environment variable`);
  }
  if (errors.length > 0) return { ok: false, errors, missingApiKey };
  return { ok: true, config };
}
