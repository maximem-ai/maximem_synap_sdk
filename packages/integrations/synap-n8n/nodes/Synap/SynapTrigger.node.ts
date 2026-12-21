import type {
	IDataObject,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	IPollFunctions,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

import type { MemoryItem, TriggerState } from './shared/contract';
import { compact, selectNew } from './shared/contract';
import { synapRequest } from './shared/transport';

// Pages fetched per poll when more than one page of new memories arrived. Each
// page is 50 (README rule 4), so one poll sees at most 250 new memories.
export const MAX_PAGES_PER_POLL = 5;
export const PAGE_SIZE = 50;
export const EMPTY_START = '1970-01-01T00:00:00.000Z';

export class SynapTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Maximem Synap Trigger',
		name: 'synapTrigger',
		icon: { light: 'file:synap.svg', dark: 'file:synap.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: 'New memory',
		description:
			'Starts the workflow when Synap saves a new memory. Does not use credits.',
		defaults: {
			name: 'Maximem Synap Trigger',
		},
		polling: true,
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'synapApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Event',
				name: 'event',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'New Memory',
						value: 'newMemory',
						description:
							'A memory was saved. Memories appear a few minutes after the text or document they came from is added.',
					},
				],
				default: 'newMemory',
			},
			{
				displayName: 'Filters',
				name: 'filters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				options: [
					{
						displayName: 'Customer ID',
						name: 'customerId',
						type: 'string',
						default: '',
						description:
							'Only memories for this company. Always blank on individual-user accounts.',
					},
					{
						displayName: 'Memory Type',
						name: 'type',
						type: 'string',
						default: '',
						placeholder: 'fact',
						description: 'Only memories of this type, for example fact or preference',
					},
					{
						displayName: 'User ID',
						name: 'userId',
						type: 'string',
						default: '',
						description: 'Only memories for this user',
					},
				],
			},
		],
	};

	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		const filters = (this.getNodeParameter('filters', {}) as IDataObject) || {};
		const qs = compact({
			limit: PAGE_SIZE,
			user_id: filters.userId,
			customer_id: filters.customerId,
			type: filters.type,
		}) as IDataObject;

		const staticData = this.getWorkflowStaticData('node') as TriggerState & IDataObject;
		const state: TriggerState = {
			lastCreatedAt: staticData.lastCreatedAt as string | undefined,
			lastIds: (staticData.lastIds as string[] | undefined) || [],
		};
		const isManual = this.getMode() === 'manual';
		const firstRun = state.lastCreatedAt === undefined;

		// Newest first; never send `since` (README rule 4). Follow the cursor only while
		// a whole page is new, so a burst between polls isn't lost.
		const collected: MemoryItem[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < MAX_PAGES_PER_POLL; page++) {
			const data = await synapRequest.call(this, {
				method: 'GET',
				path: '/v1/memories',
				qs: cursor ? { ...qs, cursor } : qs,
			});
			const items = (Array.isArray(data.items) ? data.items : []) as MemoryItem[];
			collected.push(...items);
			if (isManual || firstRun) break;
			const { fresh } = selectNew(items, state);
			if (fresh.length < items.length || !data.has_more || !data.next_cursor) break;
			cursor = String(data.next_cursor);
		}

		if (isManual) {
			// Test mode: show the latest memory, and don't move the saved position.
			return collected.length ? [[{ json: collected[0] as IDataObject }]] : null;
		}

		const { fresh, next } = selectNew(collected, state);
		staticData.lastCreatedAt = next.lastCreatedAt;
		staticData.lastIds = next.lastIds;
		if (firstRun) {
			// The first run only records where we are, so activating a workflow doesn't
			// replay every existing memory.
			// With no memories yet, start from the epoch so the first ones are emitted.
			if (next.lastCreatedAt === undefined) {
				staticData.lastCreatedAt = EMPTY_START;
				staticData.lastIds = [];
			}
			return null;
		}
		if (!fresh.length) return null;
		return [fresh.map((m) => ({ json: m as IDataObject }))];
	}
}
