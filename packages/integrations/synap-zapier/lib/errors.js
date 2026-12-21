'use strict';

const { isSynapUrl } = require('./config');

// Copied from integrations/nocode/modules.json ("errors"). The package is
// pushed to Zapier on its own, so it can't read that file at runtime;
// test/errors.test.js fails if the two drift apart.
const MESSAGES = {
  401: 'Your Synap API key is invalid or revoked. Reconnect your Maximem Synap account.',
  402: 'Your Synap account is out of credits. Top up at https://synap.maximem.ai.',
  403: "This API key isn't allowed to do that. Create a key with the needed access in the Synap dashboard.",
  customer_id_not_accepted_on_b2c: 'This is an individual-user account: leave Customer ID blank.',
  customer_id_required: 'This is a company account: fill in Customer ID.',
  confirm_mismatch: 'The confirmation must match the User ID exactly. Nothing was deleted.',
  idempotency_key_in_progress: 'The same request is still being processed.',
  idempotency_key_reused: 'The same request key was used with different data.',
  429: 'Synap rate limit reached.',
};

// Seconds to wait before Zapier retries a request whose twin is still running.
const IN_PROGRESS_DELAY = 5;

const parseRetryAfter = (value) => {
  if (!value) return undefined;
  const secs = parseInt(value, 10);
  if (!Number.isNaN(secs)) return Math.max(secs, 0);
  const at = Date.parse(value);
  if (Number.isNaN(at)) return undefined;
  return Math.max(Math.ceil((at - Date.now()) / 1000), 0);
};

// ErrorBody is {error, message, detail}; detail may be a string, an object with
// error/code and message, or FastAPI's list of validation problems.
const readError = (data) => {
  const body = data && typeof data === 'object' ? data : {};
  const detail = body.detail;
  let code = body.error;
  let message = body.message;
  if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
    code = code || detail.error || detail.code;
    message = message || detail.message;
  } else if (typeof detail === 'string') {
    message = message || detail;
  } else if (Array.isArray(detail)) {
    message = message || detail.map((d) => (d && d.msg) || '').filter(Boolean).join('; ');
  }
  const haystack = [message, typeof detail === 'string' ? detail : JSON.stringify(detail || '')]
    .join(' ');
  return { code, message, haystack };
};

// afterResponse middleware: turns Synap's error responses into Zapier errors.
// Responses from other hosts (the file download in Upload Document) are left
// to the caller.
const handleErrors = (response, z) => {
  const request = response.request || {};
  if (!isSynapUrl(request.url) || request.raw) return response;
  const { status } = response;
  if (status < 400) return response;

  const { code, message, haystack } = readError(response.data);

  if (status === 401) throw new z.errors.RefreshAuthError(MESSAGES[401]);
  if (status === 429) {
    throw new z.errors.ThrottledError(
      MESSAGES[429],
      parseRetryAfter(response.headers.get('retry-after')),
    );
  }
  if (status === 409 && code === 'idempotency_key_in_progress') {
    throw new z.errors.ThrottledError(MESSAGES.idempotency_key_in_progress, IN_PROGRESS_DELAY);
  }
  if (status >= 500) {
    // A plain error: Zapier's own retry (Autoreplay, or the next poll for a
    // trigger) picks it up.
    throw new z.errors.Error(
      message || `Synap returned an error (HTTP ${status}). Try again shortly.`,
      code || 'server_error',
      status,
    );
  }

  let friendly;
  if (status === 402) friendly = MESSAGES[402];
  else if (status === 403) friendly = MESSAGES[403];
  else if (code === 'customer_id_not_accepted_on_b2c') friendly = MESSAGES.customer_id_not_accepted_on_b2c;
  else if (code === 'confirm_mismatch') friendly = MESSAGES.confirm_mismatch;
  else if (code === 'idempotency_key_reused') friendly = MESSAGES.idempotency_key_reused;
  else if ((status === 400 || status === 422) && /customer_id is required/i.test(haystack)) {
    friendly = MESSAGES.customer_id_required;
  }
  throw new z.errors.Error(
    friendly || message || `Synap rejected the request (HTTP ${status}).`,
    code || `http_${status}`,
    status,
  );
};

module.exports = { MESSAGES, IN_PROGRESS_DELAY, handleErrors, parseRetryAfter, readError };
