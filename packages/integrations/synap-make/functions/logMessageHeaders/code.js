function logMessageHeaders(app, userId, customerId, conversationId, role, timestamp, content) {
    if (timestamp === undefined || timestamp === null || timestamp === '') return {};
    const ts = timestamp instanceof Date ? timestamp.toISOString() : String(timestamp);
    const part = (v) => (v === undefined || v === null ? '' : String(v));
    const contentPart = [part(role), ts, part(content)].join('|');
    return {
        'Idempotency-Key': iml.idempotencyKey(app, 'log_message', userId, customerId, conversationId, contentPart)
    };
}
