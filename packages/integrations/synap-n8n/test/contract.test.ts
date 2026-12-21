import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';

import {
	MESSAGES,
	buildMultipart,
	idempotencyKey,
	idempotencyKeyFor,
	logMessageKeyFor,
	mapError,
	normalizeBaseUrl,
	parseRetryAfter,
	selectNew,
	shapeSearch,
} from '../nodes/Synap/shared/contract';
import { fixture, modulesJson } from './helpers';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('idempotency key (README rule 5)', () => {
	it('matches the README test vector with app zapier', () => {
		expect(
			idempotencyKeyFor('zapier', 'add_memory', { userId: 'u1', conversationId: 'conv1', content: 'hello' }),
		).toBe('5ec57b0609c4b9a63769689bcbb9db38533a876874e6fc0985b7818142b1820b');
	});

	it('uses app n8n in this package', () => {
		const key = idempotencyKey('add_memory', { userId: 'u1', conversationId: 'conv1', content: 'hello' });
		expect(key).toBe(sha('n8n|add_memory|u1||conv1|hello'));
		expect(key).not.toBe('5ec57b0609c4b9a63769689bcbb9db38533a876874e6fc0985b7818142b1820b');
	});

	it('treats missing parts as empty strings', () => {
		expect(idempotencyKey('add_memory', {})).toBe(sha('n8n|add_memory||||'));
		expect(idempotencyKey('add_memory', { userId: null, customerId: undefined, content: 'x' })).toBe(
			sha('n8n|add_memory||||x'),
		);
	});

	it('Log Conversation Message: matches the README vector (role|timestamp|content)', () => {
		expect(
			logMessageKeyFor('zapier', {
				userId: 'u1',
				conversationId: 'conv1',
				role: 'user',
				timestamp: '2026-12-15T10:00:00Z',
				content: 'yes',
			}),
		).toBe('f51285de378a432bd09d69eace526785da96e06924f2a2e2d04c3051b152489a');
	});

	it('Log Conversation Message: n8n key, and no key without a timestamp', () => {
		const parts = { userId: 'u1', conversationId: 'conv1', role: 'user', content: 'yes' };
		expect(logMessageKeyFor('n8n', { ...parts, timestamp: '2026-12-15T10:00:00Z' })).toBe(
			sha('n8n|log_message|u1||conv1|user|2026-12-15T10:00:00Z|yes'),
		);
		expect(logMessageKeyFor('n8n', parts)).toBeUndefined();
		expect(logMessageKeyFor('n8n', { ...parts, timestamp: '' })).toBeUndefined();
	});
});

describe('error messages', () => {
	it('match integrations/nocode/modules.json', () => {
		const errors = modulesJson().errors as Record<string, { message: string }>;
		expect(MESSAGES[401]).toBe(errors['401'].message);
		expect(MESSAGES[402]).toBe(errors['402'].message);
		expect(MESSAGES[403]).toBe(errors['403'].message);
		expect(MESSAGES[429]).toBe(errors['429'].message);
		expect(MESSAGES.customer_id_not_accepted_on_b2c).toBe(
			errors['400:customer_id_not_accepted_on_b2c'].message,
		);
		expect(MESSAGES.customer_id_required).toBe(
			errors["400|422 message contains 'customer_id is required'"].message,
		);
		expect(MESSAGES.confirm_mismatch).toBe(errors['400:confirm_mismatch'].message);
		expect(MESSAGES.idempotency_key_in_progress).toBe(
			errors['409:idempotency_key_in_progress'].message,
		);
		expect(MESSAGES.idempotency_key_reused).toBe(errors['409:idempotency_key_reused'].message);
	});

	it('map every row of the table', () => {
		expect(mapError(401, fixture('error_401'))).toMatchObject({ message: MESSAGES[401], behaviour: 'reauth' });
		expect(mapError(402, fixture('error_402'))).toMatchObject({ message: MESSAGES[402], behaviour: 'halt' });
		expect(mapError(403, { error: 'forbidden', message: 'no' })).toMatchObject({ message: MESSAGES[403] });
		expect(mapError(400, fixture('error_400_b2c'))).toMatchObject({
			message: MESSAGES.customer_id_not_accepted_on_b2c,
			behaviour: 'halt',
		});
		expect(mapError(422, fixture('error_422_b2b'))).toMatchObject({
			message: MESSAGES.customer_id_required,
			behaviour: 'halt',
		});
		expect(mapError(400, { detail: 'customer_id is required on a B2B instance' })).toMatchObject({
			message: MESSAGES.customer_id_required,
		});
		expect(mapError(422, { detail: [{ msg: 'customer_id is required' }] })).toMatchObject({
			message: MESSAGES.customer_id_required,
		});
		expect(mapError(400, { error: 'confirm_mismatch', message: 'x' })).toMatchObject({
			message: MESSAGES.confirm_mismatch,
		});
		expect(mapError(409, fixture('error_409_in_progress'))).toMatchObject({
			message: MESSAGES.idempotency_key_in_progress,
			behaviour: 'retry',
		});
		expect(mapError(409, { error: 'idempotency_key_reused', message: 'x' })).toMatchObject({
			message: MESSAGES.idempotency_key_reused,
			behaviour: 'halt',
		});
		expect(mapError(429, fixture('error_429'))).toMatchObject({ message: MESSAGES[429], behaviour: 'throttle' });
		expect(mapError(503, { error: 'unavailable', message: 'Down for maintenance' })).toMatchObject({
			message: 'Down for maintenance',
			behaviour: 'retry',
		});
		expect(mapError(500, 'not json').message).toMatch(/HTTP 500/);
		expect(mapError(404, { error: 'not_found', message: 'Memory not found' })).toMatchObject({
			message: 'Memory not found',
			behaviour: 'halt',
		});
	});
});

describe('helpers', () => {
	it('parses Retry-After seconds and dates', () => {
		expect(parseRetryAfter('7')).toBe(7);
		expect(parseRetryAfter(undefined)).toBeUndefined();
		expect(parseRetryAfter('garbage')).toBeUndefined();
		const now = Date.parse('2026-12-15T10:00:00Z');
		expect(parseRetryAfter('Tue, 15 Dec 2026 10:00:10 GMT', now)).toBe(10);
	});

	it('normalises the base URL', () => {
		expect(normalizeBaseUrl('https://api-staging.maximem.ai/')).toBe('https://api-staging.maximem.ai');
		expect(normalizeBaseUrl('')).toBe('https://api.maximem.ai');
		expect(normalizeBaseUrl(undefined)).toBe('https://api.maximem.ai');
	});

	it('shapes a ranked search into context_text and count', () => {
		const out = shapeSearch(fixture('context_fetch_ranked'));
		expect(out.context_text).toBe('- Prefers morning meetings\n- Works at Acme as a product manager');
		expect(out.count).toBe(2);
		expect(out.items[0].id).toBe('mem_003');
		expect(out.context).toBeDefined();
		expect(shapeSearch({ context: { items: [] } })).toMatchObject({ context_text: '', count: 0 });
	});

	it('builds a multipart body with fields and the file', () => {
		const { body, contentType } = buildMultipart(
			{ user_id: 'u1', relationship_type: 'b2c', customer_id: undefined },
			{ name: 'file', filename: 'a"b.txt', contentType: 'text/plain', data: Buffer.from('hello') },
			'BOUND',
		);
		expect(contentType).toBe('multipart/form-data; boundary=BOUND');
		const text = body.toString('utf8');
		expect(text).toContain('--BOUND\r\nContent-Disposition: form-data; name="user_id"\r\n\r\nu1\r\n');
		expect(text).toContain('name="relationship_type"\r\n\r\nb2c\r\n');
		expect(text).not.toContain('customer_id');
		expect(text).toContain('name="file"; filename="a_b.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--BOUND--\r\n');
	});
});

describe('trigger dedupe (selectNew)', () => {
	const items = fixture('memories_list').items as Array<{ id: string; created_at: string }>;

	it('emits only items newer than the saved position, oldest first', () => {
		const { fresh, next } = selectNew(items, { lastCreatedAt: '2026-12-15T10:00:00Z', lastIds: ['mem_001'] });
		expect(fresh.map((m) => m.id)).toEqual(['mem_002', 'mem_003']);
		expect(next).toEqual({ lastCreatedAt: '2026-12-15T10:02:00Z', lastIds: ['mem_003'] });
	});

	it('emits a new item that shares the saved timestamp but not its id', () => {
		const same = [{ id: 'mem_004', created_at: '2026-12-15T10:02:00Z' }, ...items];
		const { fresh, next } = selectNew(same, { lastCreatedAt: '2026-12-15T10:02:00Z', lastIds: ['mem_003'] });
		expect(fresh.map((m) => m.id)).toEqual(['mem_004']);
		expect(next.lastIds?.sort()).toEqual(['mem_003', 'mem_004']);
	});

	it('emits nothing and keeps the state when nothing is new', () => {
		const state = { lastCreatedAt: '2026-12-15T10:02:00Z', lastIds: ['mem_003'] };
		const { fresh, next } = selectNew(items, state);
		expect(fresh).toEqual([]);
		expect(next).toEqual(state);
	});
});
