it("matches the shared test vector", () => {
    assert.strictEqual(
        idempotencyKey("zapier", "add_memory", "u1", "", "conv1", "hello"),
        "5ec57b0609c4b9a63769689bcbb9db38533a876874e6fc0985b7818142b1820b"
    );
});
it("treats missing parts as empty strings", () => {
    assert.strictEqual(
        idempotencyKey("zapier", "add_memory", "u1", undefined, "conv1", "hello"),
        idempotencyKey("zapier", "add_memory", "u1", null, "conv1", "hello")
    );
    assert.strictEqual(
        idempotencyKey("zapier", "add_memory", "u1", null, "conv1", "hello"),
        "5ec57b0609c4b9a63769689bcbb9db38533a876874e6fc0985b7818142b1820b"
    );
});
it("keeps 0 and false as values", () => {
    assert.notStrictEqual(
        idempotencyKey("make", "log_message", "u1", "", "c", 0),
        idempotencyKey("make", "log_message", "u1", "", "c", "")
    );
});
it("changes with the app name", () => {
    assert.notStrictEqual(
        idempotencyKey("make", "add_memory", "u1", "", "conv1", "hello"),
        idempotencyKey("zapier", "add_memory", "u1", "", "conv1", "hello")
    );
});
it("returns 64 hex characters", () => {
    assert.ok(/^[0-9a-f]{64}$/.test(idempotencyKey("make", "upload_document", "u1", "", "", iml.sha256Hex("file"))));
});
