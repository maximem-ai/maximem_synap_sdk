import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import {
	buildMultipart,
	compact as compactRecord,
	idempotencyKey,
	logMessageKeyFor,
	APP,
	sha256Hex,
	shapeSearch,
} from './contract';
import { synapRequest } from './transport';

// README rule 6: repeat while the response has continue: true, at most 10 times.
export const MAX_DELETE_REQUESTS = 10;

const compact = (obj: Record<string, unknown>): IDataObject => compactRecord(obj) as IDataObject;

const str = (value: unknown): string | undefined => {
	if (value === undefined || value === null) return undefined;
	const s = String(value).trim();
	return s === '' ? undefined : s;
};

// The node is programmatic because six of its eight operations need code that
// declarative routing can't express: content hashing for Idempotency-Key, a
// hand-built multipart body, the `continue` loop and the context_text shaping.
export async function executeOperation(
	this: IExecuteFunctions,
	resource: string,
	operation: string,
	i: number,
): Promise<IDataObject> {
	const extra = (name: string) =>
		(this.getNodeParameter(name, i, {}) as IDataObject) || ({} as IDataObject);

	if (resource === 'memory' && operation === 'add') {
		const add = extra('additionalFields');
		const document = this.getNodeParameter('text', i) as string;
		const userId = str(this.getNodeParameter('userId', i));
		const customerId = str(add.customerId);
		const conversationId = str(add.conversationId);
		let metadata: unknown;
		if (str(add.metadata)) {
			try {
				metadata = typeof add.metadata === 'string' ? JSON.parse(add.metadata) : add.metadata;
			} catch {
				throw new NodeOperationError(this.getNode(), 'Metadata must be a JSON object', {
					itemIndex: i,
				});
			}
			if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
				throw new NodeOperationError(this.getNode(), 'Metadata must be a JSON object', {
					itemIndex: i,
				});
			}
		}
		return await synapRequest.call(this, {
			method: 'POST',
			path: '/v1/memories',
			headers: {
				'Idempotency-Key': idempotencyKey('add_memory', {
					userId,
					customerId,
					conversationId,
					content: document,
				}),
			},
			body: compact({
				document,
				user_id: userId,
				customer_id: customerId,
				conversation_id: conversationId,
				document_type: str(add.documentType),
				metadata,
			}),
			itemIndex: i,
		});
	}

	if (resource === 'memory' && operation === 'search') {
		const scope = this.getNodeParameter('searchScope', i, 'user') as string;
		const wholeCompany = scope === 'company';
		const customerId = wholeCompany
			? str(this.getNodeParameter('customerId', i))
			: str(extra('additionalFields').customerId);
		const userId = wholeCompany ? undefined : str(this.getNodeParameter('userId', i));
		if (wholeCompany && !customerId) {
			throw new NodeOperationError(this.getNode(), 'Whole company search needs a Customer ID', {
				itemIndex: i,
			});
		}
		if (!wholeCompany && !userId) {
			throw new NodeOperationError(
				this.getNode(),
				'Fill in User ID, or pick "Whole Company" as the search scope',
				{ itemIndex: i },
			);
		}
		const limit = extra('options').maxResults as number | undefined;
		const data = await synapRequest.call(this, {
			method: 'POST',
			path: `/v1/context/${wholeCompany ? 'customer' : 'user'}/fetch`,
			body: compact({
				search_query: [this.getNodeParameter('searchQuery', i) as string],
				user_id: userId,
				customer_id: customerId,
				max_results: limit ? Math.floor(Number(limit)) : undefined,
				response_shape: 'ranked',
			}),
			itemIndex: i,
		});
		return shapeSearch(data) as IDataObject;
	}

	if (resource === 'memory' && (operation === 'get' || operation === 'delete')) {
		const memoryId = str(this.getNodeParameter('memoryId', i));
		if (!memoryId) {
			throw new NodeOperationError(this.getNode(), 'Memory ID is empty', { itemIndex: i });
		}
		const data = await synapRequest.call(this, {
			method: operation === 'get' ? 'GET' : 'DELETE',
			path: `/v1/memories/${encodeURIComponent(memoryId)}`,
			itemIndex: i,
		});
		return { id: data.memory_id ?? memoryId, ...data };
	}

	if (resource === 'conversation' && operation === 'logMessage') {
		const add = extra('additionalFields');
		const conversationId = this.getNodeParameter('conversationId', i) as string;
		const role = this.getNodeParameter('role', i) as string;
		const content = this.getNodeParameter('content', i) as string;
		const userId = str(this.getNodeParameter('userId', i));
		const customerId = str(add.customerId);
		const timestamp = str(add.timestamp);
		// README rule 5: the key is sent only when a timestamp is set, and its content
		// part is role|timestamp|content.
		const key = logMessageKeyFor(APP, {
			userId,
			customerId,
			conversationId,
			role,
			timestamp,
			content,
		});
		return await synapRequest.call(this, {
			method: 'POST',
			path: '/v1/conversations/messages',
			headers: key ? { 'Idempotency-Key': key } : {},
			body: compact({
				conversation_id: conversationId,
				role,
				content,
				user_id: userId,
				customer_id: customerId,
				session_id: str(add.sessionId),
				timestamp,
			}),
			itemIndex: i,
		});
	}

	if (resource === 'document' && operation === 'upload') {
		const add = extra('additionalFields');
		const binaryPropertyName = this.getNodeParameter('binaryPropertyName', i) as string;
		const binary = this.helpers.assertBinaryData(i, binaryPropertyName);
		const buffer = await this.helpers.getBinaryDataBuffer(i, binaryPropertyName);
		const userId = str(this.getNodeParameter('userId', i)) as string;
		const customerId = str(add.customerId);
		const { body, contentType } = buildMultipart(
			{
				user_id: userId,
				// README rule 7: b2b when customer_id is set, otherwise b2c.
				relationship_type: customerId ? 'b2b' : 'b2c',
				customer_id: customerId,
				document_type: str(add.documentType),
			},
			{
				name: 'file',
				filename: binary.fileName || 'document',
				contentType: binary.mimeType || 'application/octet-stream',
				data: buffer,
			},
		);
		return await synapRequest.call(this, {
			method: 'POST',
			path: '/v1/memories/upload',
			headers: {
				'Content-Type': contentType,
				'Idempotency-Key': idempotencyKey('upload_document', {
					userId,
					customerId,
					content: sha256Hex(buffer),
				}),
			},
			body,
			itemIndex: i,
		});
	}

	if (resource === 'userData' && operation === 'delete') {
		const userId = str(this.getNodeParameter('userId', i));
		// Passed through as typed: the server refuses unless confirm equals user_id.
		const confirm = this.getNodeParameter('confirm', i) as string;
		const body = compact({
			scope: 'user',
			user_id: userId,
			customer_id: str(extra('additionalFields').customerId),
			confirm,
		});
		let data: IDataObject = {};
		let requests = 0;
		do {
			data = await synapRequest.call(this, {
				method: 'POST',
				path: '/v1/data/delete',
				body,
				itemIndex: i,
			});
			requests += 1;
		} while (data.continue === true && requests < MAX_DELETE_REQUESTS);
		return { ...data, requests_made: requests };
	}

	throw new NodeOperationError(
		this.getNode(),
		`The operation "${operation}" is not supported for "${resource}"`,
		{ itemIndex: i },
	);
}
