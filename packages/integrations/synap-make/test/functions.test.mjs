// Runs each custom IML function's own test.js (the file pushed to Make with
// `sdk-functions set-test`) in a sandbox that mimics Make's function runtime:
// JavaScript built-ins, Buffer, and the `iml` namespace holding the app's other
// functions. It also checks the functions against the shared fixtures.
// Run: node --test integrations/synap-make/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = join(ROOT, "..", "nocode", "fixtures");
const app = JSON.parse(readFileSync(join(ROOT, "app.json"), "utf8"));
const fixture = (name) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));

function loadFunctions() {
    const iml = {};
    const sandbox = { Buffer, iml };
    vm.createContext(sandbox);
    for (const name of app.functions) {
        const code = readFileSync(join(ROOT, "functions", name, "code.js"), "utf8");
        assert.ok(code.length <= 5000, `${name} is ${code.length} characters; Make allows 5000`);
        vm.runInContext(code, sandbox, { filename: `${name}/code.js`, timeout: 1000 });
        assert.equal(typeof sandbox[name], "function", `${name}/code.js must define function ${name}`);
        iml[name] = sandbox[name];
    }
    return sandbox;
}

test("every function folder is listed in app.json", () => {
    const dirs = readdirSync(join(ROOT, "functions")).sort();
    assert.deepEqual(dirs, [...app.functions].sort());
});

for (const name of app.functions) {
    test(`${name}: Make IML tests (test.js)`, () => {
        const sandbox = loadFunctions();
        const cases = [];
        sandbox.assert = assert;
        sandbox.it = (title, fn) => cases.push([title, fn]);
        vm.runInContext(readFileSync(join(ROOT, "functions", name, "test.js"), "utf8"), sandbox, {
            filename: `${name}/test.js`,
            timeout: 1000,
        });
        assert.ok(cases.length > 0, "no tests found");
        for (const [title, fn] of cases) {
            try {
                fn();
            } catch (err) {
                err.message = `${title}: ${err.message}`;
                throw err;
            }
        }
    });
}

test("sha256Hex agrees with node:crypto on text, unicode and binary", () => {
    const { sha256Hex } = loadFunctions();
    const bin = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 7) % 256));
    for (const input of ["", "hello", "नमस्ते 👋", "x".repeat(55), "x".repeat(56), "x".repeat(64), bin]) {
        assert.equal(sha256Hex(input), createHash("sha256").update(input).digest("hex"));
    }
});

test("idempotency test vector from integrations/nocode/README.md", () => {
    const { idempotencyKey } = loadFunctions();
    assert.equal(
        idempotencyKey("zapier", "add_memory", "u1", "", "conv1", "hello"),
        "5ec57b0609c4b9a63769689bcbb9db38533a876874e6fc0985b7818142b1820b"
    );
});

test("log_message test vector from integrations/nocode/README.md", () => {
    const { logMessageHeaders } = loadFunctions();
    const vector = "zapier|log_message|u1||conv1|user|2026-12-15T10:00:00Z|yes";
    const expected = "f51285de378a432bd09d69eace526785da96e06924f2a2e2d04c3051b152489a";
    assert.equal(createHash("sha256").update(vector).digest("hex"), expected);
    const plain = (v) => JSON.parse(JSON.stringify(v)); // objects from the sandbox have another realm's prototype
    assert.deepEqual(plain(logMessageHeaders("zapier", "u1", "", "conv1", "user", "2026-12-15T10:00:00Z", "yes")), { "Idempotency-Key": expected });
    assert.deepEqual(plain(logMessageHeaders("make", "u1", "", "conv1", "user", undefined, "yes")), {});
});

test("upload key uses the file hash in place of content", () => {
    const { idempotencyKey, sha256Hex } = loadFunctions();
    const file = Buffer.from("%PDF-1.4 synthetic");
    const fileHash = createHash("sha256").update(file).digest("hex");
    const expected = createHash("sha256").update(`make|upload_document|u1|||${fileHash}`).digest("hex");
    assert.equal(idempotencyKey("make", "upload_document", "u1", undefined, "", sha256Hex(file)), expected);
});

test("contextText on the ranked context fixture", () => {
    const { contextText } = loadFunctions();
    const items = fixture("context_fetch_ranked.json").context.items;
    assert.equal(contextText(items), "- Prefers morning meetings\n- Works at Acme as a product manager");
});

test("searchMemories sample matches contextText of its items", () => {
    const { contextText } = loadFunctions();
    const sample = JSON.parse(readFileSync(join(ROOT, "modules/searchMemories/samples.json"), "utf8"));
    assert.equal(sample.context_text, contextText(sample.items));
    assert.equal(sample.count, sample.items.length);
});

test("errorMessage and errorType on every error fixture", () => {
    const { errorMessage, errorType } = loadFunctions();
    const cases = [
        ["error_401.json", 401, "[401] Your Synap API key is invalid or revoked. Reconnect your Maximem Synap account.", "InvalidAccessTokenError"],
        ["error_402.json", 402, "[402] Your Synap account is out of credits. Top up at https://synap.maximem.ai.", "InvalidConfigurationError"],
        ["error_400_b2c.json", 400, "[400] This is an individual-user account: leave Customer ID blank.", "DataError"],
        ["error_422_b2b.json", 422, "[422] This is a company account: fill in Customer ID.", "DataError"],
        ["error_409_in_progress.json", 409, "[409] The same request is still being processed.", "ConnectionError"],
        ["error_429.json", 429, "[429] Synap rate limit reached.", "RateLimitError"],
    ];
    for (const [file, status, message, type] of cases) {
        assert.equal(errorMessage(status, fixture(file)), message, file);
        assert.equal(errorType(status, fixture(file)), type, file);
    }
});

test("error messages match the table in modules.json", () => {
    const { errorMessage } = loadFunctions();
    const table = JSON.parse(readFileSync(join(ROOT, "..", "nocode", "modules.json"), "utf8")).errors;
    const strip = (m) => m.replace(/^\[\d+\] /, "");
    assert.equal(strip(errorMessage(401, {})), table["401"].message);
    assert.equal(strip(errorMessage(402, {})), table["402"].message);
    assert.equal(strip(errorMessage(403, {})), table["403"].message);
    assert.equal(strip(errorMessage(400, { error: "customer_id_not_accepted_on_b2c" })), table["400:customer_id_not_accepted_on_b2c"].message);
    assert.equal(strip(errorMessage(400, { error: "confirm_mismatch" })), table["400:confirm_mismatch"].message);
    assert.equal(strip(errorMessage(422, { message: "customer_id is required" })), table["400|422 message contains 'customer_id is required'"].message);
    assert.equal(strip(errorMessage(409, { error: "idempotency_key_in_progress" })), table["409:idempotency_key_in_progress"].message);
    assert.equal(strip(errorMessage(409, { error: "idempotency_key_reused" })), table["409:idempotency_key_reused"].message);
    assert.equal(strip(errorMessage(429, {})), table["429"].message);
});
