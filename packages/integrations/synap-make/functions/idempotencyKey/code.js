function idempotencyKey(app, moduleKey, userId, customerId, conversationId, content) {
    const parts = [app, moduleKey, userId, customerId, conversationId, content].map(
        (v) => (v === undefined || v === null ? '' : String(v))
    );
    return iml.sha256Hex(parts.join('|'));
}
