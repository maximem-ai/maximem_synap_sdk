import type { IPollFunctions } from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import { EMPTY_START, SynapTrigger } from '../nodes/Synap/SynapTrigger.node';
import { MESSAGES } from '../nodes/Synap/shared/contract';
import { fixture, makeContext } from './helpers';
import type { Reply } from './helpers';

type Item = { id: string; created_at: string; [k: string]: unknown };

const listOf = (items: Item[], more: Partial<{ has_more: boolean; next_cursor: string | null }> = {}) => ({
	body: { items, next_cursor: null, has_more: false, ...more },
});

const poll = async (
	replies: Reply[],
	staticData: Record<string, unknown>,
	opts: { mode?: 'manual' | 'trigger'; filters?: Record<string, unknown> } = {},
) => {
	const ctx = makeContext({
		params: { event: 'newMemory', filters: opts.filters ?? {} },
		replies,
		staticData,
		mode: opts.mode ?? 'trigger',
	});
	const out = await new SynapTrigger().poll.call(ctx as unknown as IPollFunctions);
	return { ctx, ids: out ? out[0].map((i) => i.json.id) : null, out };
};

const base = fixture('memories_list').items as Item[];
const mem = (id: string, at: string): Item => ({ ...base[0], id, created_at: at });

describe('New Memory trigger', () => {
	it('sends limit 50 and the filters, never since', async () => {
		const { ctx } = await poll([listOf(base)], {}, {
			filters: { userId: 'u1', customerId: 'acme', type: 'fact' },
		});
		expect(ctx.calls[0]).toMatchObject({
			method: 'GET',
			url: 'https://api.maximem.ai/v1/memories',
			qs: { limit: 50, user_id: 'u1', customer_id: 'acme', type: 'fact' },
		});
		expect(ctx.calls[0].qs).not.toHaveProperty('since');
	});

	it('first run records the newest position and emits nothing', async () => {
		const state: Record<string, unknown> = {};
		const { ids } = await poll([listOf(base)], state);
		expect(ids).toBeNull();
		expect(state).toEqual({ lastCreatedAt: '2026-12-15T10:02:00Z', lastIds: ['mem_003'] });
	});

	it('manual test returns the latest memory and leaves the state alone', async () => {
		const state: Record<string, unknown> = {};
		const { ids } = await poll([listOf(base)], state, { mode: 'manual' });
		expect(ids).toEqual(['mem_003']);
		expect(state).toEqual({});
	});

	it('dedupes across polls: emits only new memories, once each', async () => {
		const state: Record<string, unknown> = {};
		await poll([listOf(base)], state);

		// Poll 2: nothing new.
		expect((await poll([listOf(base)], state)).ids).toBeNull();

		// Poll 3: two new memories, one sharing the newest timestamp of poll 1.
		const p3 = [mem('mem_005', '2026-12-15T10:05:00Z'), mem('mem_004', '2026-12-15T10:02:00Z'), ...base];
		expect((await poll([listOf(p3)], state)).ids).toEqual(['mem_004', 'mem_005']);
		expect(state).toEqual({ lastCreatedAt: '2026-12-15T10:05:00Z', lastIds: ['mem_005'] });

		// Poll 4: the same page again emits nothing.
		expect((await poll([listOf(p3)], state)).ids).toBeNull();

		// Poll 5: another memory at the same instant as mem_005.
		const p5 = [mem('mem_006', '2026-12-15T10:05:00Z'), ...p3];
		expect((await poll([listOf(p5)], state)).ids).toEqual(['mem_006']);
		expect((state.lastIds as string[]).sort()).toEqual(['mem_005', 'mem_006']);
	});

	it('follows the cursor while a whole page is new', async () => {
		const state: Record<string, unknown> = { lastCreatedAt: '2026-12-15T10:00:00Z', lastIds: ['mem_001'] };
		const page1 = [mem('mem_011', '2026-12-15T11:02:00Z'), mem('mem_010', '2026-12-15T11:01:00Z')];
		const page2 = [mem('mem_009', '2026-12-15T11:00:00Z'), ...base];
		const { ctx, ids } = await poll(
			[listOf(page1, { has_more: true, next_cursor: 'c2' }), listOf(page2, { has_more: true, next_cursor: 'c3' })],
			state,
		);
		expect(ctx.calls.length).toBe(2);
		expect(ctx.calls[1].qs).toMatchObject({ limit: 50, cursor: 'c2' });
		expect(ids).toEqual(['mem_002', 'mem_003', 'mem_009', 'mem_010', 'mem_011']);
	});

	it('an empty account starts from the epoch, so the first memory is emitted', async () => {
		const state: Record<string, unknown> = {};
		expect((await poll([listOf([])], state)).ids).toBeNull();
		expect(state.lastCreatedAt).toBe(EMPTY_START);
		expect((await poll([listOf([base[2]])], state)).ids).toEqual(['mem_001']);
	});

	it('maps errors to NodeApiError', async () => {
		await expect(poll([{ status: 401, body: fixture('error_401') }], {})).rejects.toBeInstanceOf(NodeApiError);
		await expect(poll([{ status: 401, body: fixture('error_401') }], {})).rejects.toThrow(MESSAGES[401]);
	});

	it('is a polling trigger and not an AI tool', () => {
		const d = new SynapTrigger().description;
		expect(d.polling).toBe(true);
		expect(d.inputs).toEqual([]);
		expect(d.usableAsTool).toBeUndefined();
	});
});
