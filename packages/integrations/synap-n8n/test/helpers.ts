// Copies of integrations/nocode/fixtures and modules.json. The public mirror only
// carries this package, so the tests keep their own copy; test/contract-sync.test.ts
// fails in the monorepo if the copies drift from the originals.
import fx_context_fetch_ranked from './fixtures/context_fetch_ranked.json';
import fx_data_delete_continue from './fixtures/data_delete_continue.json';
import fx_data_delete_done from './fixtures/data_delete_done.json';
import fx_error_400_b2c from './fixtures/error_400_b2c.json';
import fx_error_401 from './fixtures/error_401.json';
import fx_error_402 from './fixtures/error_402.json';
import fx_error_409_in_progress from './fixtures/error_409_in_progress.json';
import fx_error_422_b2b from './fixtures/error_422_b2b.json';
import fx_error_429 from './fixtures/error_429.json';
import fx_me_b2b from './fixtures/me_b2b.json';
import fx_me_b2c from './fixtures/me_b2c.json';
import fx_memories_list from './fixtures/memories_list.json';
import fx_memory_create from './fixtures/memory_create.json';
import fx_memory_delete from './fixtures/memory_delete.json';
import fx_memory_get from './fixtures/memory_get.json';
import fx_message_record from './fixtures/message_record.json';
import fx_upload from './fixtures/upload.json';
import modules from './fixtures/modules.json';

const FIXTURES: Record<string, unknown> = {
	context_fetch_ranked: fx_context_fetch_ranked,
	data_delete_continue: fx_data_delete_continue,
	data_delete_done: fx_data_delete_done,
	error_400_b2c: fx_error_400_b2c,
	error_401: fx_error_401,
	error_402: fx_error_402,
	error_409_in_progress: fx_error_409_in_progress,
	error_422_b2b: fx_error_422_b2b,
	error_429: fx_error_429,
	me_b2b: fx_me_b2b,
	me_b2c: fx_me_b2c,
	memories_list: fx_memories_list,
	memory_create: fx_memory_create,
	memory_delete: fx_memory_delete,
	memory_get: fx_memory_get,
	message_record: fx_message_record,
	upload: fx_upload,
};

export const fixture = (name: string): Record<string, unknown> => {
	const value = FIXTURES[name];
	if (!value) throw new Error(`Unknown fixture ${name}`);
	return JSON.parse(JSON.stringify(value));
};

export const modulesJson = (): Record<string, unknown> => JSON.parse(JSON.stringify(modules));

export interface Reply {
	status?: number;
	body?: unknown;
	headers?: Record<string, string>;
}

export interface Call {
	credential: string;
	method: string;
	url: string;
	headers: Record<string, string>;
	qs?: Record<string, unknown>;
	body?: unknown;
	json?: boolean;
}

export const NODE = {
	id: 'n1',
	name: 'Maximem Synap',
	type: '@maximem/n8n-nodes-synap.synap',
	typeVersion: 1,
	position: [0, 0] as [number, number],
	parameters: {},
};

// A minimal stand-in for n8n's IExecuteFunctions / IPollFunctions. Parameters are per
// item; replies are served in order.
export const makeContext = (opts: {
	params: Array<Record<string, unknown>> | Record<string, unknown>;
	replies: Reply[];
	binary?: { data: Buffer; fileName?: string; mimeType?: string };
	baseUrl?: string;
	mode?: 'manual' | 'trigger';
	staticData?: Record<string, unknown>;
	continueOnFail?: boolean;
}) => {
	const paramsList = Array.isArray(opts.params) ? opts.params : [opts.params];
	const calls: Call[] = [];
	const replies = [...opts.replies];
	const staticData = opts.staticData ?? {};
	const ctx = {
		calls,
		staticData,
		getInputData: () => paramsList.map(() => ({ json: {} })),
		getNodeParameter: (name: string, a?: unknown, b?: unknown) => {
			// execute: (name, itemIndex, fallback); poll: (name, fallback)
			const isPoll = typeof a !== 'number';
			const params = paramsList[isPoll ? 0 : (a as number)];
			const fallback = isPoll ? a : b;
			if (name in params) return params[name];
			if (fallback !== undefined) return fallback;
			throw new Error(`Could not get parameter "${name}"`);
		},
		getCredentials: async () => ({
			apiKey: 'synap_test_key',
			baseUrl: opts.baseUrl ?? 'https://api.maximem.ai',
		}),
		getNode: () => NODE,
		getMode: () => opts.mode ?? 'trigger',
		getWorkflowStaticData: () => staticData,
		continueOnFail: () => opts.continueOnFail ?? false,
		helpers: {
			httpRequestWithAuthentication: async function (
				credential: string,
				request: Record<string, unknown>,
			) {
				calls.push({
					credential,
					method: request.method as string,
					url: request.url as string,
					headers: (request.headers as Record<string, string>) || {},
					qs: request.qs as Record<string, unknown> | undefined,
					body: request.body,
					json: request.json as boolean | undefined,
				});
				const reply = replies.shift();
				if (!reply) throw new Error(`No reply queued for ${String(request.method)} ${String(request.url)}`);
				return {
					statusCode: reply.status ?? 200,
					headers: reply.headers ?? {},
					body: reply.body ?? {},
				};
			},
			assertBinaryData: () => {
				if (!opts.binary) throw new Error('No binary data');
				return {
					data: opts.binary.data.toString('base64'),
					fileName: opts.binary.fileName,
					mimeType: opts.binary.mimeType ?? 'application/octet-stream',
				};
			},
			getBinaryDataBuffer: async () => {
				if (!opts.binary) throw new Error('No binary data');
				return opts.binary.data;
			},
		},
	};
	return ctx;
};
