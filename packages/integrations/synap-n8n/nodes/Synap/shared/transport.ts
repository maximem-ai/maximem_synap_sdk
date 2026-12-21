import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	IPollFunctions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, sleep } from 'n8n-workflow';

import { mapError, normalizeBaseUrl, parseRetryAfter } from './contract';

export const CREDENTIAL = 'synapApi';

type Ctx = IExecuteFunctions | IPollFunctions;

export interface SynapRequest {
	method: IHttpRequestMethods;
	path: string;
	body?: IDataObject | Buffer;
	qs?: IDataObject;
	headers?: IDataObject;
	itemIndex?: number;
}

interface FullResponse {
	statusCode: number;
	headers?: Record<string, unknown>;
	body: unknown;
}

// A request whose twin is still running (409 idempotency_key_in_progress) is retried
// after a short wait; a 429 is retried after Retry-After. Both a bounded number of
// times, then the error surfaces and the node's own "Retry On Fail" setting applies.
export const RETRY_WAIT_SECONDS = { inProgress: 5, maxThrottle: 30 };
export const MAX_ATTEMPTS = 3;

// Indirection so tests can skip the real wait.
export const timing = { sleep: async (ms: number): Promise<void> => await sleep(ms) };

const header = (headers: Record<string, unknown> | undefined, name: string): unknown => {
	if (!headers) return undefined;
	const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
	return key ? headers[key] : undefined;
};

export async function synapRequest(this: Ctx, req: SynapRequest): Promise<IDataObject> {
	const credentials = await this.getCredentials(CREDENTIAL);
	const baseUrl = normalizeBaseUrl(credentials.baseUrl);
	const isBuffer = Buffer.isBuffer(req.body);
	const options: IHttpRequestOptions = {
		method: req.method,
		url: `${baseUrl}${req.path}`,
		headers: { Accept: 'application/json', ...(req.headers || {}) },
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
		json: !isBuffer,
	};
	if (req.qs && Object.keys(req.qs).length) options.qs = req.qs;
	if (req.body !== undefined) options.body = req.body;

	for (let attempt = 1; ; attempt++) {
		const response = (await this.helpers.httpRequestWithAuthentication.call(
			this,
			CREDENTIAL,
			options,
		)) as FullResponse;
		const status = response.statusCode;
		let body = response.body;
		if (typeof body === 'string' || Buffer.isBuffer(body)) {
			try {
				body = JSON.parse(String(body));
			} catch {
				// leave as-is
			}
		}
		if (status < 400) return (body && typeof body === 'object' ? body : {}) as IDataObject;

		const mapped = mapError(status, body);
		if (attempt < MAX_ATTEMPTS) {
			if (mapped.behaviour === 'retry' && status === 409) {
				await timing.sleep(RETRY_WAIT_SECONDS.inProgress * 1000);
				continue;
			}
			if (mapped.behaviour === 'throttle') {
				const wait = parseRetryAfter(header(response.headers, 'retry-after'));
				if (wait !== undefined && wait <= RETRY_WAIT_SECONDS.maxThrottle) {
					await timing.sleep(wait * 1000);
					continue;
				}
			}
		}
		const errorBody = (body && typeof body === 'object' ? body : { message: String(body ?? '') }) as JsonObject;
		const retryAfter = header(response.headers, 'retry-after');
		let description: string | undefined;
		if (mapped.behaviour === 'throttle') {
			description = retryAfter
				? `Synap asked to wait ${String(retryAfter)} seconds. Turn on "Retry On Fail" in the node settings to retry automatically.`
				: 'Turn on "Retry On Fail" in the node settings to retry automatically.';
		} else if (mapped.behaviour === 'retry') {
			description = 'Turn on "Retry On Fail" in the node settings to retry automatically.';
		}
		throw new NodeApiError(this.getNode(), errorBody, {
			message: mapped.message,
			description,
			httpCode: String(status),
			itemIndex: req.itemIndex,
		});
	}
}
