import { createHash } from 'crypto';

// Pure helpers for the shared no-code contract (integrations/nocode/README.md).
// No n8n imports here, so the tests can exercise them directly.

export const APP = 'n8n';
export const DEFAULT_BASE_URL = 'https://api.maximem.ai';

export const sha256Hex = (data: string | Buffer): string =>
	createHash('sha256').update(data).digest('hex');

export interface KeyParts {
	userId?: unknown;
	customerId?: unknown;
	conversationId?: unknown;
	content?: unknown;
}

const part = (value: unknown): string =>
	value === undefined || value === null ? '' : String(value);

// README rule 5: sha256 hex of app|module|user_id|customer_id|conversation_id|content,
// a missing part is an empty string.
export const idempotencyKeyFor = (app: string, module: string, parts: KeyParts = {}): string =>
	sha256Hex(
		[app, module, parts.userId, parts.customerId, parts.conversationId, parts.content]
			.map(part)
			.join('|'),
	);

export const idempotencyKey = (module: string, parts: KeyParts = {}): string =>
	idempotencyKeyFor(APP, module, parts);

// README rule 5, Log Conversation Message: the content part is role|timestamp|content,
// and the key is only sent when a timestamp is set.
export const logMessageKeyFor = (
	app: string,
	parts: { userId?: unknown; customerId?: unknown; conversationId?: unknown; role?: unknown; timestamp?: unknown; content?: unknown },
): string | undefined => {
	if (parts.timestamp === undefined || parts.timestamp === null || parts.timestamp === '') {
		return undefined;
	}
	return idempotencyKeyFor(app, 'log_message', {
		userId: parts.userId,
		customerId: parts.customerId,
		conversationId: parts.conversationId,
		content: [part(parts.role), part(parts.timestamp), part(parts.content)].join('|'),
	});
};

// Drop empty optional values so the API sees them as absent.
export const compact = (obj: Record<string, unknown>): Record<string, unknown> => {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (v === undefined || v === null || v === '') continue;
		if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0) {
			continue;
		}
		out[k] = v;
	}
	return out;
};

export const normalizeBaseUrl = (value: unknown): string =>
	(typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_BASE_URL).replace(/\/+$/, '');

export interface RankedItem {
	id?: string;
	content?: string;
	[key: string]: unknown;
}

// README rule 3: each item's content on its own line, in rank order, prefixed with "- ".
export const shapeSearch = (data: Record<string, unknown>) => {
	const context = (data && (data.context as Record<string, unknown>)) || {};
	const items = (Array.isArray(context.items) ? context.items : []) as RankedItem[];
	return {
		...data,
		context_text: items.map((i) => `- ${i.content ?? ''}`).join('\n'),
		count: items.length,
		items,
	};
};

// Messages copied from integrations/nocode/modules.json ("errors"). The package is
// published on its own, so it can't read that file at runtime; the tests fail if
// the two drift apart.
export const MESSAGES = {
	401: 'Your Synap API key is invalid or revoked. Reconnect your Maximem Synap account.',
	402: 'Your Synap account is out of credits. Top up at https://synap.maximem.ai.',
	403: "This API key isn't allowed to do that. Create a key with the needed access in the Synap dashboard.",
	customer_id_not_accepted_on_b2c: 'This is an individual-user account: leave Customer ID blank.',
	customer_id_required: 'This is a company account: fill in Customer ID.',
	confirm_mismatch: 'The confirmation must match the User ID exactly. Nothing was deleted.',
	idempotency_key_in_progress: 'The same request is still being processed.',
	idempotency_key_reused: 'The same request key was used with different data.',
	429: 'Synap rate limit reached.',
} as const;

export interface ReadError {
	code?: string;
	message?: string;
	haystack: string;
}

// ErrorBody is {error, message, detail}; detail may be a string, an object with
// error/code and message, or FastAPI's list of validation problems.
export const readError = (data: unknown): ReadError => {
	let body: Record<string, unknown> = {};
	if (data && typeof data === 'object' && !Buffer.isBuffer(data)) {
		body = data as Record<string, unknown>;
	} else if (typeof data === 'string' || Buffer.isBuffer(data)) {
		try {
			body = JSON.parse(String(data));
		} catch {
			body = {};
		}
	}
	const detail = body.detail as unknown;
	let code = body.error as string | undefined;
	let message = body.message as string | undefined;
	if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
		const d = detail as Record<string, unknown>;
		code = code || (d.error as string) || (d.code as string);
		message = message || (d.message as string);
	} else if (typeof detail === 'string') {
		message = message || detail;
	} else if (Array.isArray(detail)) {
		message =
			message ||
			detail
				.map((d) => (d && typeof d === 'object' ? (d as { msg?: string }).msg : '') || '')
				.filter(Boolean)
				.join('; ');
	}
	const haystack = [message, typeof detail === 'string' ? detail : JSON.stringify(detail || '')].join(
		' ',
	);
	return { code, message, haystack };
};

export type ErrorBehaviour = 'halt' | 'retry' | 'throttle' | 'reauth';

export interface MappedError {
	message: string;
	behaviour: ErrorBehaviour;
	code?: string;
}

// The error table in modules.json, as a pure function of status + body.
export const mapError = (status: number, data: unknown): MappedError => {
	const { code, message, haystack } = readError(data);
	if (status === 401) return { message: MESSAGES[401], behaviour: 'reauth', code };
	if (status === 429) return { message: MESSAGES[429], behaviour: 'throttle', code };
	if (status === 409 && code === 'idempotency_key_in_progress') {
		return { message: MESSAGES.idempotency_key_in_progress, behaviour: 'retry', code };
	}
	if (status >= 500) {
		return {
			message: message || `Synap returned an error (HTTP ${status}). Try again shortly.`,
			behaviour: 'retry',
			code,
		};
	}
	let friendly: string | undefined;
	if (status === 402) friendly = MESSAGES[402];
	else if (status === 403) friendly = MESSAGES[403];
	else if (code === 'customer_id_not_accepted_on_b2c') friendly = MESSAGES.customer_id_not_accepted_on_b2c;
	else if (code === 'confirm_mismatch') friendly = MESSAGES.confirm_mismatch;
	else if (code === 'idempotency_key_reused') friendly = MESSAGES.idempotency_key_reused;
	else if ((status === 400 || status === 422) && /customer_id is required/i.test(haystack)) {
		friendly = MESSAGES.customer_id_required;
	}
	return {
		message: friendly || message || `Synap rejected the request (HTTP ${status}).`,
		behaviour: 'halt',
		code,
	};
};

// Retry-After is either seconds or an HTTP date.
export const parseRetryAfter = (value: unknown, now: number = Date.now()): number | undefined => {
	if (value === undefined || value === null || value === '') return undefined;
	const raw = Array.isArray(value) ? value[0] : value;
	const secs = parseInt(String(raw), 10);
	if (!Number.isNaN(secs) && /^\s*\d+\s*$/.test(String(raw))) return Math.max(secs, 0);
	const at = Date.parse(String(raw));
	if (Number.isNaN(at)) return undefined;
	return Math.max(Math.ceil((at - now) / 1000), 0);
};

// Multipart body built by hand, so the package needs no runtime dependency.
export interface MultipartFile {
	name: string;
	filename: string;
	contentType: string;
	data: Buffer;
}

export const buildMultipart = (
	fields: Record<string, string | undefined>,
	file: MultipartFile,
	boundary: string = `----synapn8n${sha256Hex(String(Math.random())).slice(0, 24)}`,
): { body: Buffer; contentType: string } => {
	const chunks: Buffer[] = [];
	const quote = (s: string) => s.replace(/["\r\n]/g, '_');
	for (const [name, value] of Object.entries(fields)) {
		if (value === undefined || value === '') continue;
		chunks.push(
			Buffer.from(
				`--${boundary}\r\nContent-Disposition: form-data; name="${quote(name)}"\r\n\r\n${value}\r\n`,
				'utf8',
			),
		);
	}
	chunks.push(
		Buffer.from(
			`--${boundary}\r\nContent-Disposition: form-data; name="${quote(file.name)}"; filename="${quote(
				file.filename,
			)}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
			'utf8',
		),
	);
	chunks.push(file.data);
	chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
	return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
};

// New Memory trigger state (README rule 4: newest first, dedupe by id).
export interface TriggerState {
	lastCreatedAt?: string;
	lastIds?: string[];
}

export interface MemoryItem {
	id: string;
	created_at?: string;
	[key: string]: unknown;
}

const ts = (value: unknown): number => {
	const t = Date.parse(String(value ?? ''));
	return Number.isNaN(t) ? 0 : t;
};

// Returns the items newer than the state (oldest first, so workflows run in order)
// and the next state: the newest created_at, plus the ids seen at that instant.
export const selectNew = (
	items: MemoryItem[],
	state: TriggerState,
): { fresh: MemoryItem[]; next: TriggerState } => {
	const lastT = state.lastCreatedAt ? ts(state.lastCreatedAt) : -Infinity;
	const seen = new Set(state.lastIds || []);
	const fresh = items.filter((m) => {
		const t = ts(m.created_at);
		return t > lastT || (t === lastT && !seen.has(m.id));
	});
	let nextT = lastT;
	let nextAt = state.lastCreatedAt;
	for (const m of items) {
		const t = ts(m.created_at);
		if (t > nextT) {
			nextT = t;
			nextAt = m.created_at;
		}
	}
	const idsAtNext = new Set<string>(nextT === lastT ? state.lastIds || [] : []);
	for (const m of items) if (ts(m.created_at) === nextT) idsAtNext.add(m.id);
	// Keep the set small: a burst at one instant is bounded by the page size anyway.
	const lastIds = Array.from(idsAtNext).slice(-200);
	fresh.sort((a, b) => ts(a.created_at) - ts(b.created_at));
	return { fresh, next: nextAt === undefined ? {} : { lastCreatedAt: nextAt, lastIds } };
};
