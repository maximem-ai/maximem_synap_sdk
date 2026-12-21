it("hashes the empty string", () => {
    assert.strictEqual(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});
it("treats null and undefined as the empty string", () => {
    assert.strictEqual(sha256Hex(null), sha256Hex(""));
    assert.strictEqual(sha256Hex(undefined), sha256Hex(""));
});
it("hashes text as UTF-8", () => {
    assert.strictEqual(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
it("hashes a buffer by its bytes", () => {
    assert.strictEqual(sha256Hex(Buffer.from("abc", "utf8")), sha256Hex("abc"));
});
it("hashes input longer than one block", () => {
    assert.strictEqual(
        sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );
});
