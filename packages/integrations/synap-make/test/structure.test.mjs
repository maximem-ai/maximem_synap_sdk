// Static checks over every component file: valid JSON, the sections each module
// type needs, references that resolve, Make's review rules we can check offline,
// and that what each module sends matches nocode-ops.json.
// Run: node --test integrations/synap-make/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));
const app = read("app.json");
const ops = read("nocode-ops.json");
const catalog = JSON.parse(readFileSync(join(ROOT, "..", "nocode", "modules.json"), "utf8"));

function walk(dir) {
    return readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        if (n === "node_modules") return [];
        return statSync(p).isDirectory() ? walk(p) : [p];
    });
}

const SECTIONS = {
    1: { required: ["api", "parameters", "interface", "samples", "epoch"], allowed: ["api", "parameters", "interface", "samples", "epoch"] },
    4: { required: ["api", "expect", "interface", "samples"], allowed: ["api", "parameters", "expect", "interface", "samples"] },
    12: { required: ["api", "expect", "interface", "samples"], allowed: ["api", "parameters", "expect", "interface", "samples"] },
};

test("every .json file parses", () => {
    for (const f of walk(ROOT).filter((p) => p.endsWith(".json"))) {
        assert.doesNotThrow(() => JSON.parse(readFileSync(f, "utf8")), relative(ROOT, f));
    }
});

test("module folders match app.json, with the right sections per module type", () => {
    const dirs = readdirSync(join(ROOT, "modules")).sort();
    assert.deepEqual(dirs, app.modules.map((m) => m.name).sort());
    for (const m of app.modules) {
        const spec = SECTIONS[m.typeId];
        assert.ok(spec, `${m.name}: unexpected typeId ${m.typeId}`);
        const files = readdirSync(join(ROOT, "modules", m.name)).map((f) => f.replace(/\.json$/, ""));
        for (const s of spec.required) assert.ok(files.includes(s), `${m.name} is missing ${s}.json`);
        for (const s of files) assert.ok(spec.allowed.includes(s), `${m.name} has unexpected ${s}.json`);
        assert.match(m.name, /^[a-zA-Z][0-9a-zA-Z]+[0-9a-zA-Z]$/);
        assert.ok(m.name.length >= 3 && m.name.length <= 48);
    }
});

test("every catalog module is implemented, plus the universal module", () => {
    const keys = app.modules.map((m) => m.catalogKey).sort();
    assert.deepEqual(keys, catalog.modules.map((m) => m.key).sort());
    assert.equal(app.modules.filter((m) => m.typeId === 12).length, 1, "exactly one universal module");
});

test("labels are sentence case and descriptions state credit use", () => {
    for (const m of app.modules) {
        assert.equal(m.label[0], m.label[0].toUpperCase(), m.name);
        assert.ok(!/\b[A-Z][a-z]+\b/.test(m.label.slice(1).replace(/\bAPI\b/g, "")), `${m.name} label must be sentence case`);
        if (m.credits === true) assert.match(m.description, /Uses credits\./, m.name);
        if (m.credits === false) assert.match(m.description, /Doesn't use credits\./, m.name);
    }
    for (const key of ["addMemory", "uploadDocument", "logMessage"]) {
        assert.match(app.modules.find((m) => m.name === key).description, /within minutes, not instantly/);
    }
});

test("base sets the URL, auth header, error handling and log sanitising", () => {
    const base = read("base.json");
    assert.equal(base.baseUrl, catalog.base_url);
    assert.equal(base.headers.authorization, "Bearer {{connection.apiKey}}");
    assert.ok(base.log.sanitize.includes("request.headers.authorization"));
    for (const s of ["400", "401", "402", "403", "409", "422", "429"]) assert.ok(base.response.error[s], `no error entry for ${s}`);
    assert.match(base.response.error.message, /errorMessage\(statusCode, body\)/);
});

test("connection: one password field, validated by GET /v1/me, sanitised, with metadata", () => {
    const params = read("connection/parameters.json");
    assert.equal(params.length, 1);
    assert.deepEqual([params[0].name, params[0].type, params[0].required], ["apiKey", "password", true]);
    const api = read("connection/api.json");
    assert.equal(api.url, `${catalog.base_url}${catalog.connection_test.path}`);
    assert.equal(api.method, catalog.connection_test.method);
    assert.equal(api.headers.authorization, "Bearer {{parameters.apiKey}}");
    assert.ok(api.log.sanitize.includes("request.headers.authorization"));
    assert.ok(api.response.error["401"]);
    assert.match(api.response.metadata.value, /instance_id/);
    assert.match(api.response.metadata.value, /individual users/);
    assert.match(api.response.metadata.value, /companies/);
});

test("no file sends the API key anywhere but the authorization header", () => {
    for (const f of walk(ROOT).filter((p) => /\.(json|js)$/.test(p))) {
        const text = readFileSync(f, "utf8");
        const uses = text.match(/(connection|parameters)\.apiKey/g) || [];
        if (!uses.length) continue;
        assert.ok(["base.json", "connection/api.json"].includes(relative(ROOT, f)), `${relative(ROOT, f)} reads the API key`);
    }
});

test("rpc:// references and custom function calls resolve", () => {
    const rpcs = app.rpcs.map((r) => r.name);
    assert.deepEqual(readdirSync(join(ROOT, "rpcs")).sort(), [...rpcs].sort());
    for (const r of rpcs) {
        assert.ok(existsSync(join(ROOT, "rpcs", r, "api.json")));
        assert.ok(existsSync(join(ROOT, "rpcs", r, "parameters.json")));
    }
    const known = new Set(app.functions);
    for (const f of walk(ROOT).filter((p) => p.endsWith(".json"))) {
        const text = readFileSync(f, "utf8");
        for (const [, name] of text.matchAll(/rpc:\/\/([A-Za-z0-9]+)/g)) assert.ok(rpcs.includes(name), `${relative(ROOT, f)}: unknown rpc ${name}`);
        for (const fn of ["sha256Hex", "idempotencyKey", "contextText", "errorMessage", "errorType", "logMessageHeaders"]) {
            if (text.includes(`${fn}(`)) assert.ok(known.has(fn), `${relative(ROOT, f)} calls ${fn}`);
        }
    }
});

test("every module that takes a user offers the customer_id RPC field", () => {
    for (const m of app.modules) {
        const file = m.typeId === 1 ? "parameters" : "expect";
        const params = read(`modules/${m.name}/${file}.json`);
        const names = params.filter((p) => typeof p === "object").map((p) => p.name);
        if (names.includes("user_id")) assert.ok(params.includes("rpc://customerIdField"), m.name);
        for (const p of params.filter((p) => typeof p === "object")) {
            assert.ok(p.label, `${m.name}.${p.name} has no label`);
            if (p.help) assert.match(p.help, /\.$|\)$/, `${m.name}.${p.name} hint must end with a period`);
        }
    }
});

test("trigger: date trigger, newest first, limit, pagination, epoch", () => {
    const api = read("modules/watchNewMemories/api.json");
    assert.deepEqual(api.response.trigger, { id: "{{item.id}}", date: "{{item.created_at}}", type: "date", order: "desc" });
    assert.equal(api.response.limit, "{{parameters.limit}}");
    assert.equal(api.qs.limit, 50);
    assert.ok(!("since" in api.qs), "never send since");
    assert.equal(api.pagination.condition, "{{body.has_more}}");
    const params = read("modules/watchNewMemories/parameters.json");
    assert.equal(params.at(-1).name, "limit", "Limit is the last field");
    assert.equal(params.at(-1).required, true);
    const epoch = read("modules/watchNewMemories/epoch.json");
    assert.deepEqual(Object.keys(epoch.response.output).sort(), ["date", "label"]);
});

test("search: ranked shape, a limit, context_text and count", () => {
    const api = read("modules/searchMemories/api.json");
    assert.equal(api.body.response_shape, "ranked");
    assert.ok(Array.isArray(api.body.search_query));
    assert.equal(api.body.max_results, "{{parameters.max_results}}");
    assert.match(api.response.output.context_text, /contextText\(body\.context\.items\)/);
    assert.ok(api.response.output.count);
    assert.ok(read("modules/searchMemories/expect.json").some((p) => p.name === "max_results" && p.label === "Limit"));
});

test("writes send an Idempotency-Key in the shared format", () => {
    for (const [name, key] of [["addMemory", "add_memory"], ["uploadDocument", "upload_document"]]) {
        const h = read(`modules/${name}/api.json`).headers["Idempotency-Key"];
        assert.match(h, new RegExp(`^\\{\\{idempotencyKey\\('make', '${key}', parameters\\.user_id, parameters\\.customer_id, `), name);
    }
    assert.match(read("modules/uploadDocument/api.json").headers["Idempotency-Key"], /sha256Hex\(parameters\.data\)/);
});

test("log message: optional Message time sent as timestamp; key only when it's set", () => {
    const api = read("modules/logMessage/api.json");
    assert.deepEqual(Object.keys(api.headers), ["{{...}}"], "headers merge with the base, so authorization survives");
    assert.equal(
        api.headers["{{...}}"],
        "{{logMessageHeaders('make', parameters.user_id, parameters.customer_id, parameters.conversation_id, parameters.role, parameters.timestamp, parameters.content)}}"
    );
    assert.equal(api.body.timestamp, "{{parameters.timestamp}}");
    const field = read("modules/logMessage/expect.json").find((p) => p.name === "timestamp");
    assert.deepEqual([field.label, field.type, field.required], ["Message time", "date", false]);
    assert.match(field.help, /time the message was sent in the source app/);
});

test("upload: multipart with file name and data, relationship_type derived", () => {
    const api = read("modules/uploadDocument/api.json");
    assert.equal(api.type, "multipart/form-data");
    assert.equal(api.body.file.value, "{{parameters.data}}");
    assert.equal(api.body.file.options.filename, "{{parameters.fileName}}");
    assert.equal(api.body.relationship_type, "{{if(parameters.customer_id, 'b2b', 'b2c')}}");
    const expect = read("modules/uploadDocument/expect.json");
    assert.equal(expect.find((p) => p.name === "data").type, "buffer");
    assert.equal(expect.find((p) => p.name === "data").semantic, "file:data");
    assert.equal(expect.find((p) => p.name === "fileName").semantic, "file:name");
});

test("delete user data: scope user, confirm passed through, repeats while continue (max 10)", () => {
    const api = read("modules/deleteUserData/api.json");
    assert.equal(api.body.scope, "user");
    assert.equal(api.body.confirm, "{{parameters.confirm}}");
    assert.equal(api.repeat.condition, "{{temp.continue}}");
    assert.equal(api.repeat.limit, 10);
});

test("universal module uses a path relative to the API host", () => {
    const api = read("modules/makeApiCall/api.json");
    assert.equal(api.url, `${catalog.base_url}/{{parameters.url}}`);
    assert.match(read("modules/makeApiCall/expect.json")[0].help, /`\/v1\/me`/);
});

test("fields each module sends match nocode-ops.json", () => {
    const byKey = new Map(app.modules.map((m) => [m.catalogKey, m.name]));
    const opFields = new Map();
    for (const o of ops.ops) opFields.set(o.module, new Set([...(opFields.get(o.module) || []), ...o.fields]));
    for (const [key, fields] of opFields) {
        const api = read(`modules/${byKey.get(key)}/api.json`);
        const sent = new Set([
            ...Object.keys(api.body || {}),
            ...Object.keys(api.qs || {}),
            ...Object.keys(api.headers || {}).filter((h) => h !== "{{...}}"),
            ...(String(api.headers?.["{{...}}"] || "").includes("logMessageHeaders(") ? ["Idempotency-Key"] : []),
            ...Object.keys(api.pagination?.qs || {}),
            ...[...(api.url || "").matchAll(/\{\{parameters\.([a-z_]+)\}\}/g)].map((x) => x[1]),
        ]);
        assert.deepEqual([...sent].sort(), [...fields].sort(), key);
    }
});

test("samples only use fields the interface declares", () => {
    for (const m of app.modules) {
        const names = new Set(read(`modules/${m.name}/interface.json`).map((f) => f.name));
        for (const k of Object.keys(read(`modules/${m.name}/samples.json`))) {
            assert.ok(names.has(k), `${m.name}: sample field ${k} not in interface`);
        }
    }
});
