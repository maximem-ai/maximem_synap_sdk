import { createHash } from 'crypto';
import type { IExecuteFunctions } from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';
import { beforeEach, describe, expect, it } from 'vitest';

import { Synap } from '../nodes/Synap/Synap.node';
import { MESSAGES } from '../nodes/Synap/shared/contract';
import { timing } from '../nodes/Synap/shared/transport';
import { fixture, makeContext } from './helpers';
import type { Reply } from './helpers';

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const API = 'https://api.maximem.ai';

const waits: number[] = [];
beforeEach(() => {
	waits.length = 0;
	timing.sleep = async (ms: number) => {
		waits.push(ms);
	};
});

const run = async (
	params: Record<string, unknown>,
	replies: Reply[],
	extra: Partial<Parameters<typeof makeContext>[0]> = {},
) => {
	const ctx = makeContext({ params, replies, ...extra });
	const out = await new Synap().execute.call(ctx as unknown as IExecuteFunctions);
	return { ctx, out: out[0], json: out[0][0]?.json as Record<string, unknown> };
};

const runError = async (params: Record<string, unknown>, replies: Reply[]) => {
	try {
		await run(params, replies);
	} catch (error) {
		return error as NodeApiError;
	}
	throw new Error('expected an error');
};

// Two account modes: individual users (B2C, no customer_id) and companies (B2B).
const MODES = [
	{ mode: 'B2C', customerId: undefined },
	{ mode: 'B2B', customerId: 'acme' },
] as const;

describe.each(MODES)('operations on a $mode account', ({ customerId }) => {
	const add = customerId ? { customerId } : {};

	it('Memory > Add sends the text, identity and an n8n Idempotency-Key', async () => {
		const { ctx, json } = await run(
			{
				resource: 'memory',
				operation: 'add',
				text: 'hello',
				userId: 'u1',
				additionalFields: { ...add, conversationId: 'conv1', documentType: 'email', metadata: '{"source":"crm"}' },
			},
			[{ body: fixture('memory_create') }],
		);
		const call = ctx.calls[0];
		expect(call.credential).toBe('synapApi');
		expect(call.method).toBe('POST');
		expect(call.url).toBe(`${API}/v1/memories`);
		expect(call.body).toEqual({
			document: 'hello',
			user_id: 'u1',
			...(customerId ? { customer_id: customerId } : {}),
			conversation_id: 'conv1',
			document_type: 'email',
			metadata: { source: 'crm' },
		});
		expect(call.headers['Idempotency-Key']).toBe(
			sha(`n8n|add_memory|u1|${customerId ?? ''}|conv1|hello`),
		);
		expect(json).toEqual(fixture('memory_create'));
	});

	it('Memory > Search (this user) calls the user fetch, ranked, and adds context_text', async () => {
		const { ctx, json } = await run(
			{
				resource: 'memory',
				operation: 'search',
				searchQuery: 'meeting time',
				searchScope: 'user',
				userId: 'u1',
				additionalFields: add,
				options: { maxResults: 5 },
			},
			[{ body: fixture('context_fetch_ranked') }],
		);
		expect(ctx.calls[0].url).toBe(`${API}/v1/context/user/fetch`);
		expect(ctx.calls[0].body).toEqual({
			search_query: ['meeting time'],
			user_id: 'u1',
			...(customerId ? { customer_id: customerId } : {}),
			max_results: 5,
			response_shape: 'ranked',
		});
		expect(json.context_text).toBe('- Prefers morning meetings\n- Works at Acme as a product manager');
		expect(json.count).toBe(2);
		expect((json.items as unknown[]).length).toBe(2);
		expect(json.context).toBeDefined();
	});

	it('Memory > Get and Delete call the memory by id, with no credits header games', async () => {
		const got = await run({ resource: 'memory', operation: 'get', memoryId: 'mem 003' }, [
			{ body: fixture('memory_get') },
		]);
		expect(got.ctx.calls[0]).toMatchObject({ method: 'GET', url: `${API}/v1/memories/mem%20003` });
		expect(got.json).toMatchObject({ id: 'mem_003', memory_id: 'mem_003', content: 'Prefers morning meetings' });

		const del = await run({ resource: 'memory', operation: 'delete', memoryId: 'mem_003' }, [
			{ body: fixture('memory_delete') },
		]);
		expect(del.ctx.calls[0]).toMatchObject({ method: 'DELETE', url: `${API}/v1/memories/mem_003` });
		expect(del.json).toMatchObject({ id: 'mem_003', status: 'deleted', purge_after: '2027-01-14T11:00:00Z' });
	});

	it('Conversation > Log Message sends timestamp and a role|timestamp|content key', async () => {
		const { ctx, json } = await run(
			{
				resource: 'conversation',
				operation: 'logMessage',
				conversationId: 'conv1',
				role: 'user',
				content: 'yes',
				userId: 'u1',
				additionalFields: { ...add, timestamp: '2026-12-15T10:00:00Z', sessionId: 'sess_1' },
			},
			[{ body: fixture('message_record') }],
		);
		const call = ctx.calls[0];
		expect(call.url).toBe(`${API}/v1/conversations/messages`);
		expect(call.body).toEqual({
			conversation_id: 'conv1',
			role: 'user',
			content: 'yes',
			user_id: 'u1',
			...(customerId ? { customer_id: customerId } : {}),
			session_id: 'sess_1',
			timestamp: '2026-12-15T10:00:00Z',
		});
		expect(call.headers['Idempotency-Key']).toBe(
			sha(`n8n|log_message|u1|${customerId ?? ''}|conv1|user|2026-12-15T10:00:00Z|yes`),
		);
		expect(json).toEqual(fixture('message_record'));
	});

	it('Conversation > Log Message without a timestamp sends no key', async () => {
		const { ctx } = await run(
			{
				resource: 'conversation',
				operation: 'logMessage',
				conversationId: 'conv1',
				role: 'assistant',
				content: 'yes',
				userId: 'u1',
				additionalFields: add,
			},
			[{ body: fixture('message_record') }],
		);
		expect(ctx.calls[0].headers['Idempotency-Key']).toBeUndefined();
		expect(ctx.calls[0].body).not.toHaveProperty('timestamp');
	});

	it('Document > Upload sends multipart with relationship_type and a file-hash key', async () => {
		const file = Buffer.from('%PDF-1.4 fake');
		const { ctx, json } = await run(
			{
				resource: 'document',
				operation: 'upload',
				binaryPropertyName: 'data',
				userId: 'u1',
				additionalFields: { ...add, documentType: 'document' },
			},
			[{ body: fixture('upload') }],
			{ binary: { data: file, fileName: 'notes.pdf', mimeType: 'application/pdf' } },
		);
		const call = ctx.calls[0];
		expect(call.url).toBe(`${API}/v1/memories/upload`);
		expect(call.json).toBe(false);
		expect(call.headers['Content-Type']).toMatch(/^multipart\/form-data; boundary=/);
		const text = (call.body as Buffer).toString('utf8');
		expect(text).toContain(`name="relationship_type"\r\n\r\n${customerId ? 'b2b' : 'b2c'}\r\n`);
		expect(text).toContain('name="user_id"\r\n\r\nu1\r\n');
		expect(text).toContain('name="document_type"\r\n\r\ndocument\r\n');
		expect(text.includes('name="customer_id"')).toBe(Boolean(customerId));
		expect(text).toContain('filename="notes.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4 fake');
		expect(call.headers['Idempotency-Key']).toBe(
			sha(`n8n|upload_document|u1|${customerId ?? ''}||${sha(file)}`),
		);
		expect(json).toEqual(fixture('upload'));
	});

	it("User Data > Delete sends scope user and the typed confirmation", async () => {
		const { ctx, json } = await run(
			{
				resource: 'userData',
				operation: 'delete',
				userId: 'u1',
				confirm: 'u1',
				additionalFields: add,
			},
			[{ body: fixture('data_delete_done') }],
		);
		expect(ctx.calls[0]).toMatchObject({ method: 'POST', url: `${API}/v1/data/delete` });
		expect(ctx.calls[0].body).toEqual({
			scope: 'user',
			user_id: 'u1',
			...(customerId ? { customer_id: customerId } : {}),
			confirm: 'u1',
		});
		expect(json).toMatchObject({ status: 'deleted', continue: false, requests_made: 1 });
	});
});

describe('Memory > Search, whole company', () => {
	it('calls the customer fetch without user_id', async () => {
		const { ctx } = await run(
			{
				resource: 'memory',
				operation: 'search',
				searchQuery: 'pricing',
				searchScope: 'company',
				customerId: 'acme',
			},
			[{ body: fixture('context_fetch_ranked') }],
		);
		expect(ctx.calls[0].url).toBe(`${API}/v1/context/customer/fetch`);
		expect(ctx.calls[0].body).toEqual({
			search_query: ['pricing'],
			customer_id: 'acme',
			response_shape: 'ranked',
		});
	});

	it('returns count 0 and empty context_text when nothing matches', async () => {
		const { json } = await run(
			{ resource: 'memory', operation: 'search', searchQuery: 'x', searchScope: 'user', userId: 'u1' },
			[{ body: { context: { items: [] } } }],
		);
		expect(json).toMatchObject({ count: 0, context_text: '', items: [] });
	});
});

describe("User Data > Delete, the continue loop", () => {
	const params = { resource: 'userData', operation: 'delete', userId: 'u1', confirm: 'u1' };

	it('repeats while continue is true', async () => {
		const { ctx, json } = await run(params, [
			{ body: fixture('data_delete_continue') },
			{ body: fixture('data_delete_continue') },
			{ body: fixture('data_delete_done') },
		]);
		expect(ctx.calls.length).toBe(3);
		expect(json).toMatchObject({ status: 'deleted', requests_made: 3 });
	});

	it('stops after 10 requests', async () => {
		const replies = Array.from({ length: 12 }, () => ({ body: fixture('data_delete_continue') }));
		const { ctx, json } = await run(params, replies);
		expect(ctx.calls.length).toBe(10);
		expect(json).toMatchObject({ continue: true, requests_made: 10 });
	});

	it('surfaces a confirmation mismatch', async () => {
		const err = await runError({ ...params, confirm: 'u2' }, [
			{ status: 400, body: { error: 'confirm_mismatch', message: 'confirm must equal user_id' } },
		]);
		expect(err.message).toBe(MESSAGES.confirm_mismatch);
	});
});

describe('error mapping to NodeApiError', () => {
	const add = { resource: 'memory', operation: 'add', text: 'hi', userId: 'u1', additionalFields: {} };

	it.each([
		[401, 'error_401', MESSAGES[401]],
		[402, 'error_402', MESSAGES[402]],
		[400, 'error_400_b2c', MESSAGES.customer_id_not_accepted_on_b2c],
		[422, 'error_422_b2b', MESSAGES.customer_id_required],
	])('HTTP %s (%s) shows the friendly message', async (status, name, message) => {
		const err = await runError(add, [{ status, body: fixture(name) }]);
		expect(err).toBeInstanceOf(NodeApiError);
		expect(err.message).toBe(message);
		expect(err.httpCode).toBe(String(status));
		expect(JSON.stringify(err)).not.toContain('synap_test_key');
	});

	it('403 and idempotency_key_reused', async () => {
		expect((await runError(add, [{ status: 403, body: { error: 'forbidden' } }])).message).toBe(MESSAGES[403]);
		expect(
			(await runError(add, [{ status: 409, body: { error: 'idempotency_key_reused', message: 'x' } }])).message,
		).toBe(MESSAGES.idempotency_key_reused);
	});

	it('5xx passes the API message through', async () => {
		const err = await runError(add, [{ status: 503, body: { error: 'unavailable', message: 'Down for maintenance' } }]);
		expect(err.message).toBe('Down for maintenance');
		expect(err.description).toMatch(/Retry On Fail/);
	});

	it('409 in progress is retried after a wait, then succeeds', async () => {
		const { ctx, json } = await run(add, [
			{ status: 409, body: fixture('error_409_in_progress') },
			{ body: fixture('memory_create') },
		]);
		expect(ctx.calls.length).toBe(2);
		expect(ctx.calls[1].headers['Idempotency-Key']).toBe(ctx.calls[0].headers['Idempotency-Key']);
		expect(waits).toEqual([5000]);
		expect(json.status).toBe('queued');
	});

	it('429 honours Retry-After, then gives up with the throttle message', async () => {
		const { ctx } = await run(add, [
			{ status: 429, body: fixture('error_429'), headers: { 'Retry-After': '2' } },
			{ body: fixture('memory_create') },
		]);
		expect(ctx.calls.length).toBe(2);
		expect(waits).toEqual([2000]);

		const err = await runError(add, [
			{ status: 429, body: fixture('error_429'), headers: { 'retry-after': '1' } },
			{ status: 429, body: fixture('error_429'), headers: { 'retry-after': '1' } },
			{ status: 429, body: fixture('error_429'), headers: { 'retry-after': '1' } },
		]);
		expect(err.message).toBe(MESSAGES[429]);
		expect(err.httpCode).toBe('429');
	});

	it('429 with a long Retry-After is not waited on', async () => {
		const err = await runError(add, [{ status: 429, body: fixture('error_429'), headers: { 'retry-after': '600' } }]);
		expect(err.message).toBe(MESSAGES[429]);
		expect(waits).toEqual([]);
	});

	it('continueOnFail returns the error on the item instead of throwing', async () => {
		const { out } = await run(add, [{ status: 402, body: fixture('error_402') }], { continueOnFail: true });
		expect(out[0].json).toEqual({ error: MESSAGES[402] });
		expect(out[0].pairedItem).toEqual({ item: 0 });
	});

	it('rejects metadata that is not a JSON object', async () => {
		await expect(
			run({ ...add, additionalFields: { metadata: '[1,2]' } }, []),
		).rejects.toThrow('Metadata must be a JSON object');
	});
});

describe('staging base URL', () => {
	it('uses the credential base URL', async () => {
		const { ctx } = await run(
			{ resource: 'memory', operation: 'get', memoryId: 'mem_003' },
			[{ body: fixture('memory_get') }],
			{ baseUrl: 'https://api-staging.maximem.ai/' },
		);
		expect(ctx.calls[0].url).toBe('https://api-staging.maximem.ai/v1/memories/mem_003');
	});
});

describe('node description', () => {
	const d = new Synap().description;
	it('is usable as an AI tool and uses the synapApi credential', () => {
		expect(d.usableAsTool).toBe(true);
		expect(d.credentials).toEqual([{ name: 'synapApi', required: true }]);
	});

	it('asks for the User ID twice on Delete User Data', () => {
		const confirm = d.properties.find((p) => p.name === 'confirm');
		expect(confirm).toMatchObject({ displayName: 'Type the User ID Again to Confirm', required: true });
	});

	it('covers every operation', () => {
		const ops = d.properties
			.filter((p) => p.name === 'operation')
			.flatMap((p) =>
				(p.options as Array<{ value: string }>).map(
					(o) => `${(p.displayOptions?.show?.resource as string[])[0]}.${o.value}`,
				),
			);
		expect(ops.sort()).toEqual(
			[
				'conversation.logMessage',
				'document.upload',
				'memory.add',
				'memory.delete',
				'memory.get',
				'memory.search',
				'userData.delete',
			].sort(),
		);
	});
});
