function errorMessage(statusCode, body) {
    let b = body;
    if (typeof b === 'string') {
        try { b = JSON.parse(b); } catch (e) { b = { message: b }; }
    }
    if (!b || typeof b !== 'object') b = {};
    const d = b.detail;
    const dObj = d && typeof d === 'object' && !Array.isArray(d) ? d : {};
    const code = b.error || dObj.code || dObj.error || '';
    let apiMessage = b.message || dObj.message || (typeof d === 'string' ? d : '');
    if (!apiMessage && Array.isArray(d)) {
        apiMessage = d.map((p) => (p && (p.msg || p.message)) || '').filter(Boolean).join('; ');
    }
    let all = '';
    try { all = JSON.stringify(b).toLowerCase(); } catch (e) { all = ''; }
    const s = Number(statusCode);
    let text;
    if (s === 401) text = 'Your Synap API key is invalid or revoked. Reconnect your Maximem Synap account.';
    else if (s === 402) text = 'Your Synap account is out of credits. Top up at https://synap.maximem.ai.';
    else if (s === 403) text = "This API key isn't allowed to do that. Create a key with the needed access in the Synap dashboard.";
    else if (code === 'customer_id_not_accepted_on_b2c') text = 'This is an individual-user account: leave Customer ID blank.';
    else if (code === 'confirm_mismatch') text = 'The confirmation must match the User ID exactly. Nothing was deleted.';
    else if ((s === 400 || s === 422) && all.indexOf('customer_id is required') !== -1) text = 'This is a company account: fill in Customer ID.';
    else if (code === 'idempotency_key_in_progress') text = 'The same request is still being processed.';
    else if (code === 'idempotency_key_reused') text = 'The same request key was used with different data.';
    else if (s === 429) text = 'Synap rate limit reached.';
    else if (s >= 500) text = apiMessage || 'Synap is temporarily unavailable.';
    else text = apiMessage || 'The request failed.';
    return '[' + s + '] ' + text;
}
