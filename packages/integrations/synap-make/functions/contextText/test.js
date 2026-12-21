it("joins ranked items one per line with a dash", () => {
    const items = [
        { id: "mem_003", rank: 1, content: "Prefers morning meetings" },
        { id: "mem_002", rank: 2, content: "Works at Acme as a product manager" }
    ];
    assert.strictEqual(contextText(items), "- Prefers morning meetings\n- Works at Acme as a product manager");
});
it("orders by rank, not by array position", () => {
    const items = [
        { rank: 2, content: "second" },
        { rank: 1, content: "first" }
    ];
    assert.strictEqual(contextText(items), "- first\n- second");
});
it("keeps array order when rank is missing", () => {
    assert.strictEqual(contextText([{ content: "a" }, { content: "b" }]), "- a\n- b");
});
it("returns an empty string for no items", () => {
    assert.strictEqual(contextText([]), "");
    assert.strictEqual(contextText(null), "");
    assert.strictEqual(contextText(undefined), "");
});
it("skips items without content and keeps 0", () => {
    assert.strictEqual(contextText([{ content: "" }, null, { content: 0 }, { content: "x" }]), "- 0\n- x");
});
it("keeps each item on one line", () => {
    assert.strictEqual(contextText([{ content: "line one\nline two" }]), "- line one line two");
});
