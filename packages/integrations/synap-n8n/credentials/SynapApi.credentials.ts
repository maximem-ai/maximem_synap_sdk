import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	Icon,
	INodeProperties,
} from 'n8n-workflow';

export class SynapApi implements ICredentialType {
	name = 'synapApi';

	displayName = 'Maximem Synap API';

	icon: Icon = { light: 'file:../nodes/Synap/synap.svg', dark: 'file:../nodes/Synap/synap.dark.svg' };

	documentationUrl = 'https://docs.maximem.ai/integrations/nocode/n8n';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				'Your Synap API key. It starts with synap_. Create one in the Synap dashboard (https://synap.maximem.ai) under API Keys.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.maximem.ai',
			description: 'Leave as is. Change it only to test against staging (https://api-staging.maximem.ai).',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{($credentials.baseUrl || "https://api.maximem.ai").replace(/\\/+$/, "")}}',
			url: '/v1/me',
			method: 'GET',
		},
		rules: [
			{
				type: 'responseCode',
				properties: {
					value: 401,
					message: 'Your Synap API key is invalid or revoked. Create a new key in the Synap dashboard.',
				},
			},
		],
	};
}
