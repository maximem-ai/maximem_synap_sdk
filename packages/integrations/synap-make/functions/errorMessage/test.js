it("maps 401 to a reconnect message", () => {
    assert.strictEqual(
        errorMessage(401, { error: "invalid_api_key", message: "The API key is invalid or revoked." }),
        "[401] Your Synap API key is invalid or revoked. Reconnect your Maximem Synap account."
    );
    assert.strictEqual(
        errorMessage(401, { detail: "Invalid credentials" }),
        "[401] Your Synap API key is invalid or revoked. Reconnect your Maximem Synap account."
    );
});
it("maps 402 to a top-up message", () => {
    assert.strictEqual(
        errorMessage(402, { error: "insufficient_credits", message: "Your credit balance is used up." }),
        "[402] Your Synap account is out of credits. Top up at https://synap.maximem.ai."
    );
});
it("maps 403 to an access message", () => {
    assert.strictEqual(
        errorMessage(403, { detail: "Forbidden" }),
        "[403] This API key isn't allowed to do that. Create a key with the needed access in the Synap dashboard."
    );
});
it("maps a B2C call with customer_id, from the top level or from detail", () => {
    const expected = "[400] This is an individual-user account: leave Customer ID blank.";
    assert.strictEqual(errorMessage(400, { error: "customer_id_not_accepted_on_b2c", message: "x" }), expected);
    assert.strictEqual(errorMessage(400, { detail: { code: "customer_id_not_accepted_on_b2c", message: "x" } }), expected);
});
it("maps a missing customer_id on B2B, on 400 and 422", () => {
    const body = { error: "validation_error", message: "customer_id is required on a B2B instance. On a B2C instance send user_id only." };
    assert.strictEqual(errorMessage(422, body), "[422] This is a company account: fill in Customer ID.");
    assert.strictEqual(errorMessage(400, { detail: "customer_id is required" }), "[400] This is a company account: fill in Customer ID.");
    assert.strictEqual(
        errorMessage(422, { detail: [{ loc: ["body"], msg: "customer_id is required on a B2B instance." }] }),
        "[422] This is a company account: fill in Customer ID."
    );
});
it("maps confirm_mismatch", () => {
    assert.strictEqual(
        errorMessage(400, { error: "confirm_mismatch", message: "x" }),
        "[400] The confirmation must match the User ID exactly. Nothing was deleted."
    );
});
it("maps both 409 codes", () => {
    assert.strictEqual(
        errorMessage(409, { error: "idempotency_key_in_progress", message: "x" }),
        "[409] The same request is still being processed."
    );
    assert.strictEqual(
        errorMessage(409, { detail: { code: "idempotency_key_reused", message: "x" } }),
        "[409] The same request key was used with different data."
    );
});
it("maps 429", () => {
    assert.strictEqual(errorMessage(429, { error: "rate_limited", message: "Too many requests." }), "[429] Synap rate limit reached.");
});
it("passes the API message through on 5xx", () => {
    assert.strictEqual(errorMessage(503, { message: "Upstream timeout." }), "[503] Upstream timeout.");
    assert.strictEqual(errorMessage(502, "<html>Bad gateway</html>"), "[502] <html>Bad gateway</html>");
    assert.strictEqual(errorMessage(500, null), "[500] Synap is temporarily unavailable.");
});
it("falls back to the API message for other errors", () => {
    assert.strictEqual(errorMessage(404, { detail: "Memory not found" }), "[404] Memory not found");
    assert.strictEqual(errorMessage(404, undefined), "[404] The request failed.");
});
