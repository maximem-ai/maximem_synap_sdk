import { describe, expect, it } from 'vitest';

import { SynapApi } from '../credentials/SynapApi.credentials';

describe('synapApi credential', () => {
	const cred = new SynapApi();

	it('is named synapApi', () => {
		expect(cred.name).toBe('synapApi');
	});

	it('stores the API key as a password and the base URL with a prod default', () => {
		const key = cred.properties.find((p) => p.name === 'apiKey');
		const url = cred.properties.find((p) => p.name === 'baseUrl');
		expect(key).toMatchObject({ type: 'string', typeOptions: { password: true }, required: true });
		expect(url).toMatchObject({ type: 'string', default: 'https://api.maximem.ai' });
	});

	it('sends Authorization: Bearer <key>', () => {
		expect(cred.authenticate).toEqual({
			type: 'generic',
			properties: { headers: { Authorization: '=Bearer {{$credentials.apiKey}}' } },
		});
	});

	it('tests the connection with GET /v1/me on the base URL', () => {
		expect(cred.test.request).toMatchObject({ url: '/v1/me', method: 'GET' });
		expect(String(cred.test.request.baseURL)).toContain('$credentials.baseUrl');
		expect(String(cred.test.request.baseURL)).toContain('https://api.maximem.ai');
		expect(cred.test.rules?.[0]).toMatchObject({ type: 'responseCode', properties: { value: 401 } });
	});

	it('strips a trailing slash from the base URL and falls back to prod', () => {
		const expr = String(cred.test.request.baseURL);
		expect(expr).toBe('={{($credentials.baseUrl || "https://api.maximem.ai").replace(/\\/+$/, "")}}');
	});
});
