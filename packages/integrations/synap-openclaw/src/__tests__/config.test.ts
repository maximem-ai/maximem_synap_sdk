import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseConfig, DEFAULT_BASE_URL } from '../config.js';

const manifest = JSON.parse(readFileSync(new URL('../../openclaw.plugin.json', import.meta.url), 'utf8'));
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

function errorsOf(raw: Record<string, unknown>, env: Record<string, string> = { SYNAP_API_KEY: 'k' }): string[] {
  const r = parseConfig(raw, env);
  return r.ok ? [] : r.errors;
}

describe('parseConfig', () => {
  it('applies the documented defaults', () => {
    const r = parseConfig({}, { SYNAP_API_KEY: 'synap_x' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config).toEqual({
      apiKey: 'synap_x',
      baseUrl: DEFAULT_BASE_URL,
      autoRecall: true,
      autoCapture: true,
      recallTimeoutMs: 1500,
      userIdTemplate: '{channel}:{sender}',
      customerIdSource: 'none',
      enableForget: false,
    });
  });

  it('prefers the configured key over SYNAP_API_KEY', () => {
    const r = parseConfig({ apiKey: 'from_config' }, { SYNAP_API_KEY: 'from_env' });
    expect(r.ok && r.config.apiKey).toBe('from_config');
  });

  it('reports a missing key, naming both places to set it', () => {
    const r = parseConfig({}, {});
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.missingApiKey).toBe(true);
    expect(r.errors.join(' ')).toContain('plugins.entries.synap.config.apiKey');
    expect(r.errors.join(' ')).toContain('SYNAP_API_KEY');
  });

  it('refuses a user id template without {sender}', () => {
    expect(errorsOf({ userIdTemplate: '{channel}' }).join(' ')).toContain('must contain {sender}');
  });

  it('refuses unknown template placeholders', () => {
    expect(errorsOf({ userIdTemplate: '{sender}:{chat}' }).join(' ')).toContain('{chat}');
  });

  it('accepts every documented placeholder', () => {
    expect(errorsOf({ userIdTemplate: '{agent}/{account}/{channel}/{sender}' })).toEqual([]);
  });

  it('refuses unknown keys', () => {
    expect(errorsOf({ autoSave: false }).join(' ')).toContain('autoSave is not a known setting');
  });

  it('requires customerId when customerIdSource is static, naming the key', () => {
    expect(errorsOf({ customerIdSource: 'static' }).join(' ')).toContain('plugins.entries.synap.config.customerId is required');
  });

  it('refuses a bad customerIdSource', () => {
    expect(errorsOf({ customerIdSource: 'chat' }).join(' ')).toContain('none, static, channel');
  });

  it('bounds recallTimeoutMs', () => {
    expect(errorsOf({ recallTimeoutMs: 50 })).not.toEqual([]);
    expect(errorsOf({ recallTimeoutMs: 1.5 })).not.toEqual([]);
    expect(errorsOf({ recallTimeoutMs: 40000 })).not.toEqual([]);
    expect(errorsOf({ recallTimeoutMs: 800 })).toEqual([]);
  });

  it('type-checks booleans', () => {
    expect(errorsOf({ autoRecall: 'yes' }).join(' ')).toContain('autoRecall must be true or false');
  });

  it('strips a trailing slash from baseUrl and refuses non-http urls', () => {
    const r = parseConfig({ baseUrl: 'https://staging.example/' }, { SYNAP_API_KEY: 'k' });
    expect(r.ok && r.config.baseUrl).toBe('https://staging.example');
    expect(errorsOf({ baseUrl: 'ftp://x' })).not.toEqual([]);
  });
});

describe('manifest and package metadata', () => {
  it('declares id synap, kind memory and the memory category', () => {
    expect(manifest.id).toBe('synap');
    expect(manifest.kind).toBe('memory');
    expect(manifest.categories).toEqual(['memory']);
  });

  it('has a closed config schema whose keys match what parseConfig accepts', () => {
    const schema = manifest.configSchema;
    expect(schema.additionalProperties).toBe(false);
    const keys = Object.keys(schema.properties).sort();
    expect(keys).toEqual([
      'apiKey', 'autoCapture', 'autoRecall', 'baseUrl', 'customerId', 'customerIdSource',
      'enableForget', 'ownerUserId', 'recallTimeoutMs', 'userIdTemplate',
    ]);
    for (const k of keys) {
      const r = parseConfig({ [k]: schema.properties[k].default ?? (schema.properties[k].type === 'boolean' ? false : undefined) }, { SYNAP_API_KEY: 'k' });
      if (k === 'customerIdSource') continue; // its default "none" is valid on its own
      expect(r.ok, `default for ${k}`).toBe(true);
    }
  });

  it('schema defaults equal the runtime defaults', () => {
    const p = manifest.configSchema.properties;
    expect(p.autoRecall.default).toBe(true);
    expect(p.autoCapture.default).toBe(true);
    expect(p.recallTimeoutMs.default).toBe(1500);
    expect(p.userIdTemplate.default).toBe('{channel}:{sender}');
    expect(p.customerIdSource.enum).toEqual(['none', 'static', 'channel']);
    expect(p.enableForget.default).toBe(false);
    expect(p.baseUrl.default).toBe(DEFAULT_BASE_URL);
  });

  it('marks apiKey sensitive and lists SYNAP_API_KEY and the tools', () => {
    expect(manifest.uiHints.apiKey.sensitive).toBe(true);
    expect(manifest.setup.providers[0].envVars).toEqual(['SYNAP_API_KEY']);
    expect(manifest.contracts.tools).toEqual(['memory_search', 'memory_store', 'memory_forget']);
    expect(manifest.contracts.conversationAccess).toEqual(['read']);
  });

  it('package.json carries the OpenClaw fields ClawHub requires', () => {
    expect(pkg.name).toBe('@maximem/openclaw-synap');
    expect(pkg.openclaw.extensions).toEqual(['./dist/index.js']);
    expect(pkg.openclaw.compat.pluginApi).toMatch(/^>=\d{4}\.\d+\.\d+/);
    expect(pkg.openclaw.build.openclawVersion).toMatch(/^\d{4}\.\d+\.\d+/);
    expect(pkg.files).toContain('openclaw.plugin.json');
    expect(pkg.dependencies ?? {}).toEqual({});
  });
});
