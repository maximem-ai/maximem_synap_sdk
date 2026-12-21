'use strict';

const crypto = require('crypto');

const DEFAULT_BASE_URL = 'https://api.maximem.ai';
const APP = 'zapier';

// Read at call time: Zapier copies the version's environment (set with
// `zapier-platform env:set`) into process.env for each run, and tests set it
// directly.
const baseUrl = () =>
  (process.env.SYNAP_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');

const isSynapUrl = (url) => typeof url === 'string' && url.startsWith(`${baseUrl()}/`);

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

// integrations/nocode/README.md rule 5: sha256 hex of
// app|module|user_id|customer_id|conversation_id|content, missing parts empty.
const idempotencyKey = (module, { userId, customerId, conversationId, content } = {}) =>
  sha256Hex(
    [APP, module, userId, customerId, conversationId, content]
      .map((part) => (part === undefined || part === null ? '' : String(part)))
      .join('|'),
  );

// Drop empty optional values so the API sees them as absent.
const compact = (obj) => {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) continue;
    out[k] = v;
  }
  return out;
};

const ISOLATION_LABELS = {
  equals_customer: 'individual users',
  strict: 'companies',
};

module.exports = {
  APP,
  DEFAULT_BASE_URL,
  ISOLATION_LABELS,
  baseUrl,
  compact,
  idempotencyKey,
  isSynapUrl,
  sha256Hex,
};
