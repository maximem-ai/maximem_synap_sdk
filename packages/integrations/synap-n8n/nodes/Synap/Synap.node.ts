import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { executeOperation } from './shared/operations';

const CUSTOMER_HELP = 'Required for company accounts. Leave blank on individual-user accounts.';
const USER_HELP =
	'Your ID for the person, for example their email or CRM contact ID. Use the same ID in every step so their memories stay together.';

const show = (resource: string, operation: string[]) => ({ show: { resource: [resource], operation } });

export class Synap implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Maximem Synap',
		name: 'synap',
		icon: { light: 'file:synap.svg', dark: 'file:synap.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Long-term memory for AI agents: add, search and delete memories, log conversations and upload documents',
		defaults: {
			name: 'Maximem Synap',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'synapApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Conversation', value: 'conversation' },
					{ name: 'Document', value: 'document' },
					{ name: 'Memory', value: 'memory' },
					{ name: 'User Data', value: 'userData' },
				],
				default: 'memory',
			},

			// ---------------- Operations ----------------
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['memory'] } },
				options: [
					{
						name: 'Add',
						value: 'add',
						description:
							'Send text for Synap to extract memories from. Uses credits. Memories appear within a few minutes, not instantly.',
						action: 'Add a memory',
					},
					{
						name: 'Delete',
						value: 'delete',
						description: 'Delete one memory by ID. Does not use credits.',
						action: 'Delete a memory',
					},
					{
						name: 'Get',
						value: 'get',
						description: 'Get one memory by ID. Does not use credits.',
						action: 'Get a memory',
					},
					{
						name: 'Search',
						value: 'search',
						description:
							'Find the memories most relevant to a question, ranked, with Context Text ready for a prompt. Uses credits.',
						action: 'Search memories',
					},
				],
				default: 'add',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['conversation'] } },
				options: [
					{
						name: 'Log Message',
						value: 'logMessage',
						description:
							'Record one message of a conversation so Synap can extract memories from it. Uses credits.',
						action: 'Log a conversation message',
					},
				],
				default: 'logMessage',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['document'] } },
				options: [
					{
						name: 'Upload',
						value: 'upload',
						description:
							'Upload a file from binary data for Synap to read. Uses credits. Memories appear within a few minutes.',
						action: 'Upload a document',
					},
				],
				default: 'upload',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['userData'] } },
				options: [
					{
						name: 'Delete',
						value: 'delete',
						description:
							"Delete everything Synap stores for one user. Does not use credits. Needs an API key with delete access.",
						action: 'Delete all data for a user',
					},
				],
				default: 'delete',
			},

			// ---------------- Memory: Add ----------------
			{
				displayName: 'Text',
				name: 'text',
				type: 'string',
				typeOptions: { rows: 4 },
				required: true,
				default: '',
				displayOptions: show('memory', ['add']),
				description: 'The text to remember: a message, a note, a transcript or an email body',
			},

			// ---------------- Memory: Search ----------------
			{
				displayName: 'Search For',
				name: 'searchQuery',
				type: 'string',
				required: true,
				default: '',
				displayOptions: show('memory', ['search']),
				placeholder: 'When does the user like meetings?',
				description: 'A question or topic to find memories about',
			},
			{
				displayName: 'Search Scope',
				name: 'searchScope',
				type: 'options',
				required: true,
				noDataExpression: true,
				options: [
					{ name: 'This User', value: 'user' },
					{
						name: 'Whole Company',
						value: 'company',
						description: 'Memories shared across the company in Customer ID (company accounts only)',
					},
				],
				default: 'user',
				displayOptions: show('memory', ['search']),
			},

			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: show('memory', ['search']),
				options: [
					{
						displayName: 'Max Results',
						name: 'maxResults',
						type: 'number',
						typeOptions: { minValue: 1 },
						default: 10,
						description: 'How many memories to return. Default 10.',
					},
				],
			},

			// ---------------- Memory: Get / Delete ----------------
			{
				displayName: 'Memory ID',
				name: 'memoryId',
				type: 'string',
				required: true,
				default: '',
				displayOptions: show('memory', ['get', 'delete']),
				description: 'The ID of the memory, for example from the trigger or a search',
			},

			// ---------------- Conversation: Log Message ----------------
			{
				displayName: 'Conversation ID',
				name: 'conversationId',
				type: 'string',
				required: true,
				default: '',
				displayOptions: show('conversation', ['logMessage']),
				description: 'Your ID for the conversation, for example a chat thread or ticket ID',
			},
			{
				displayName: 'Role',
				name: 'role',
				type: 'options',
				required: true,
				options: [
					{ name: 'User', value: 'user' },
					{ name: 'Assistant', value: 'assistant' },
				],
				default: 'user',
				displayOptions: show('conversation', ['logMessage']),
				description: 'Who wrote the message',
			},
			{
				displayName: 'Message',
				name: 'content',
				type: 'string',
				typeOptions: { rows: 3 },
				required: true,
				default: '',
				displayOptions: show('conversation', ['logMessage']),
				description: 'The message text',
			},

			// ---------------- Document: Upload ----------------
			{
				displayName: 'Input Binary Field',
				name: 'binaryPropertyName',
				type: 'string',
				required: true,
				default: 'data',
				displayOptions: show('document', ['upload']),
				hint: 'The name of the input binary field containing the file to upload',
			},

			// ---------------- User ID (every user-scoped operation) ----------------
			{
				displayName: 'User ID',
				name: 'userId',
				type: 'string',
				required: true,
				default: '',
				displayOptions: show('memory', ['add']),
				description: USER_HELP,
			},
			{
				displayName: 'User ID',
				name: 'userId',
				type: 'string',
				required: true,
				default: '',
				displayOptions: show('conversation', ['logMessage']),
				description: USER_HELP,
			},
			{
				displayName: 'User ID',
				name: 'userId',
				type: 'string',
				required: true,
				default: '',
				displayOptions: show('document', ['upload']),
				description: USER_HELP,
			},
			{
				displayName: 'User ID',
				name: 'userId',
				type: 'string',
				required: true,
				default: '',
				displayOptions: show('userData', ['delete']),
				description: 'The user whose memories, messages and documents are deleted',
			},
			{
				displayName: 'User ID',
				name: 'userId',
				type: 'string',
				required: true,
				default: '',
				displayOptions: {
					show: { resource: ['memory'], operation: ['search'], searchScope: ['user'] },
				},
				description: 'The user whose memories to search',
			},
			{
				displayName: 'Customer ID',
				name: 'customerId',
				type: 'string',
				required: true,
				default: '',
				displayOptions: {
					show: { resource: ['memory'], operation: ['search'], searchScope: ['company'] },
				},
				description: 'The company whose shared memories to search',
			},

			// ---------------- User Data: Delete ----------------
			{
				displayName: 'Type the User ID Again to Confirm',
				name: 'confirm',
				type: 'string',
				required: true,
				default: '',
				displayOptions: show('userData', ['delete']),
				description:
					'Must match User ID exactly. If it does not, nothing is deleted. Data can be restored until the purge date in the output.',
			},

			// ---------------- Additional fields ----------------
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: show('memory', ['add']),
				options: [
					{
						displayName: 'Conversation ID',
						name: 'conversationId',
						type: 'string',
						default: '',
						description: 'Groups this text with others from the same conversation',
					},
					{
						displayName: 'Customer ID',
						name: 'customerId',
						type: 'string',
						default: '',
						description: CUSTOMER_HELP,
					},
					{
						displayName: 'Document Type',
						name: 'documentType',
						type: 'string',
						default: '',
						placeholder: 'ai-chat-conversation',
						description:
							'What kind of text this is, for example ai-chat-conversation (the default), document or email',
					},
					{
						displayName: 'Metadata (JSON)',
						name: 'metadata',
						type: 'string',
						default: '',
						placeholder: '{"source": "crm"}',
						description: 'A JSON object of key-value pairs stored with the text',
					},
				],
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: show('conversation', ['logMessage']),
				options: [
					{
						displayName: 'Customer ID',
						name: 'customerId',
						type: 'string',
						default: '',
						description: CUSTOMER_HELP,
					},
					{
						displayName: 'Message Time',
						name: 'timestamp',
						type: 'string',
						default: '',
						placeholder: '2026-12-15T10:00:00Z',
						description:
							"Map the source message's time (ISO 8601). When set, a retried step logs the message only once; when blank, a retry may log it twice.",
					},
					{
						displayName: 'Session ID',
						name: 'sessionId',
						type: 'string',
						default: '',
						description: 'Leave blank and Synap assigns one',
					},
				],
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: show('document', ['upload']),
				options: [
					{
						displayName: 'Customer ID',
						name: 'customerId',
						type: 'string',
						default: '',
						description: CUSTOMER_HELP,
					},
					{
						displayName: 'Document Type',
						name: 'documentType',
						type: 'string',
						default: '',
						placeholder: 'document',
						description: 'What kind of document this is. Leave blank and Synap detects it.',
					},
				],
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: {
					show: { resource: ['memory'], operation: ['search'], searchScope: ['user'] },
				},
				options: [
					{
						displayName: 'Customer ID',
						name: 'customerId',
						type: 'string',
						default: '',
						description: CUSTOMER_HELP,
					},
				],
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: show('userData', ['delete']),
				options: [
					{
						displayName: 'Customer ID',
						name: 'customerId',
						type: 'string',
						default: '',
						description: CUSTOMER_HELP,
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				const json: IDataObject = await executeOperation.call(this, resource, operation, i);
				returnData.push({ json, pairedItem: { item: i } });
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: (error as Error).message },
						pairedItem: { item: i },
					});
					continue;
				}
				if (error instanceof NodeApiError) {
					// Already mapped to Synap's friendly message; the constructor returns it as is.
					throw new NodeApiError(this.getNode(), error as unknown as JsonObject, { itemIndex: i });
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}

		return [returnData];
	}
}
