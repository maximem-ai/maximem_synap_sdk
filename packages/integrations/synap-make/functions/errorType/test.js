it("asks the user to reconnect on 401", () => {
    assert.strictEqual(errorType(401, {}), "InvalidAccessTokenError");
});
it("halts the scenario on 402 and 403", () => {
    assert.strictEqual(errorType(402, {}), "InvalidConfigurationError");
    assert.strictEqual(errorType(403, {}), "InvalidConfigurationError");
});
it("treats bad input as a data error", () => {
    assert.strictEqual(errorType(400, { error: "customer_id_not_accepted_on_b2c" }), "DataError");
    assert.strictEqual(errorType(422, { error: "validation_error" }), "DataError");
});
it("retries 409 in progress and halts 409 reused", () => {
    assert.strictEqual(errorType(409, { error: "idempotency_key_in_progress" }), "ConnectionError");
    assert.strictEqual(errorType(409, { detail: { code: "idempotency_key_in_progress" } }), "ConnectionError");
    assert.strictEqual(errorType(409, { error: "idempotency_key_reused" }), "DataError");
});
it("keeps Make's defaults for 429, 5xx and other 4xx", () => {
    assert.strictEqual(errorType(429, {}), "RateLimitError");
    assert.strictEqual(errorType(500, "oops"), "ConnectionError");
    assert.strictEqual(errorType(404, {}), "RuntimeError");
});
