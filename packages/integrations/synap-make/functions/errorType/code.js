function errorType(statusCode, body) {
    let b = body;
    if (typeof b === 'string') {
        try { b = JSON.parse(b); } catch (e) { b = {}; }
    }
    if (!b || typeof b !== 'object') b = {};
    const d = b.detail && typeof b.detail === 'object' && !Array.isArray(b.detail) ? b.detail : {};
    const code = b.error || d.code || d.error || '';
    const s = Number(statusCode);
    if (s === 401) return 'InvalidAccessTokenError';
    if (s === 402 || s === 403) return 'InvalidConfigurationError';
    if (s === 409) return code === 'idempotency_key_in_progress' ? 'ConnectionError' : 'DataError';
    if (s === 400 || s === 422) return 'DataError';
    if (s === 429) return 'RateLimitError';
    if (s >= 500) return 'ConnectionError';
    return 'RuntimeError';
}
