it("matches the shared log_message test vector", () => {
    assert.deepStrictEqual(
        logMessageHeaders("zapier", "u1", "", "conv1", "user", "2026-12-15T10:00:00Z", "yes"),
        { "Idempotency-Key": "f51285de378a432bd09d69eace526785da96e06924f2a2e2d04c3051b152489a" }
    );
});
it("sends no key without a message time", () => {
    assert.deepStrictEqual(logMessageHeaders("make", "u1", "", "conv1", "user", undefined, "yes"), {});
    assert.deepStrictEqual(logMessageHeaders("make", "u1", "", "conv1", "user", null, "yes"), {});
    assert.deepStrictEqual(logMessageHeaders("make", "u1", "", "conv1", "user", "", "yes"), {});
});
it("tells a repeated message apart by its time", () => {
    const a = logMessageHeaders("make", "u1", "", "conv1", "user", "2026-12-15T10:00:00Z", "yes");
    const b = logMessageHeaders("make", "u1", "", "conv1", "user", "2026-12-15T10:05:00Z", "yes");
    assert.notStrictEqual(a["Idempotency-Key"], b["Idempotency-Key"]);
});
it("tells the user and the assistant apart", () => {
    const a = logMessageHeaders("make", "u1", "", "conv1", "user", "2026-12-15T10:00:00Z", "yes");
    const b = logMessageHeaders("make", "u1", "", "conv1", "assistant", "2026-12-15T10:00:00Z", "yes");
    assert.notStrictEqual(a["Idempotency-Key"], b["Idempotency-Key"]);
});
it("accepts a Date as the message time", () => {
    assert.deepStrictEqual(
        logMessageHeaders("zapier", "u1", "", "conv1", "user", new Date("2026-12-15T10:00:00Z"), "yes"),
        logMessageHeaders("zapier", "u1", "", "conv1", "user", "2026-12-15T10:00:00.000Z", "yes")
    );
});
