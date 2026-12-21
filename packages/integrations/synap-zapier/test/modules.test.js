'use strict';

const { App, MODES, appTester, bundle, fixture, nock, synap } = require('./helpers');
const { idempotencyKey, sha256Hex, baseUrl, DEFAULT_BASE_URL } = require('../lib/config');

const run = (kind, key, input) => appTester(App[kind][key].operation.perform, bundle(input));

describe('idempotency key', () => {
  test('README test vector', () => {
    expect(idempotencyKey('add_memory', { userId: 'u1', conversationId: 'conv1', content: 'hello' })).toBe(
      '5ec57b0609c4b9a63769689bcbb9db38533a876874e6fc0985b7818142b1820b',
    );
  });

  test('default base URL is production', () => {
    const saved = process.env.SYNAP_BASE_URL;
    delete process.env.SYNAP_BASE_URL;
    expect(baseUrl()).toBe('https://api.maximem.ai');
    expect(DEFAULT_BASE_URL).toBe('https://api.maximem.ai');
    process.env.SYNAP_BASE_URL = saved;
  });
});

describe('log_message idempotency (README rule 5)', () => {
  afterEach(() => nock.cleanAll());

  test('README test vector, sent as the header', async () => {
    synap()
      .matchHeader('idempotency-key', 'f51285de378a432bd09d69eace526785da96e06924f2a2e2d04c3051b152489a')
      .post('/v1/conversations/messages', {
        conversation_id: 'conv1', role: 'user', content: 'yes', user_id: 'u1', timestamp: '2026-12-15T10:00:00Z',
      })
      .reply(200, fixture('message_record'));
    await run('creates', 'log_message', {
      conversation_id: 'conv1', role: 'user', content: 'yes', user_id: 'u1', timestamp: '2026-12-15T10:00:00Z',
    });
    expect(nock.isDone()).toBe(true);
  });

  test('the same message at another time gets another key', () => {
    const at = (ts) => idempotencyKey('log_message', { userId: 'u1', conversationId: 'conv1', content: `user|${ts}|yes` });
    expect(at('2026-12-15T10:00:00Z')).not.toBe(at('2026-12-15T10:05:00Z'));
  });
});

describe.each(Object.entries(MODES))('modules, %s account', (mode, ids) => {
  const { user, customer } = ids;
  const withCustomer = (obj) => (customer ? { ...obj, customer_id: customer } : obj);
  afterEach(() => nock.cleanAll());

  test('new_memory polls newest first without since', async () => {
    synap()
      .get('/v1/memories')
      .query((q) => {
        expect(q).toEqual(withCustomer({ limit: '50', user_id: user }));
        return true;
      })
      .reply(200, fixture('memories_list'));
    const items = await run('triggers', 'new_memory', withCustomer({ user_id: user }));
    expect(items.map((i) => i.id)).toEqual(['mem_003', 'mem_002', 'mem_001']);
    expect(nock.isDone()).toBe(true);
  });

  test('add_memory sends the body and an idempotency key', async () => {
    const expectedKey = idempotencyKey('add_memory', {
      userId: user,
      customerId: customer,
      conversationId: 'conv1',
      content: 'I prefer mornings.',
    });
    synap()
      .matchHeader('idempotency-key', expectedKey)
      .post('/v1/memories', withCustomer({ document: 'I prefer mornings.', user_id: user, conversation_id: 'conv1' }))
      .reply(200, fixture('memory_create'));
    const out = await run('creates', 'add_memory', withCustomer({
      document: 'I prefer mornings.',
      user_id: user,
      conversation_id: 'conv1',
      document_type: '',
    }));
    expect(out).toMatchObject({ ingestion_id: 'ing_123', status: 'queued' });
    expect(nock.isDone()).toBe(true);
  });

  test('log_message without a message time sends no idempotency key', async () => {
    synap()
      .matchHeader('idempotency-key', (value) => value === undefined)
      .post('/v1/conversations/messages', withCustomer({ conversation_id: 'conv_1', role: 'user', content: 'Hi', user_id: user }))
      .reply(200, fixture('message_record'));
    const out = await run('creates', 'log_message', withCustomer({
      conversation_id: 'conv_1', role: 'user', content: 'Hi', user_id: user, timestamp: '',
    }));
    expect(out.message_id).toBe('msg_1');
    expect(nock.isDone()).toBe(true);
  });

  test('log_message with a message time sends it and a key over role|timestamp|content', async () => {
    const ts = '2026-12-15T10:00:00Z';
    const expectedKey = idempotencyKey('log_message', {
      userId: user, customerId: customer, conversationId: 'conv_1', content: `user|${ts}|Hi`,
    });
    synap()
      .matchHeader('idempotency-key', expectedKey)
      .post('/v1/conversations/messages', withCustomer({ conversation_id: 'conv_1', role: 'user', content: 'Hi', user_id: user, timestamp: ts }))
      .reply(200, fixture('message_record'));
    const out = await run('creates', 'log_message', withCustomer({
      conversation_id: 'conv_1', role: 'user', content: 'Hi', user_id: user, timestamp: ts,
    }));
    expect(out.message_id).toBe('msg_1');
    expect(nock.isDone()).toBe(true);
  });

  test('upload_document downloads, hashes and sends multipart', async () => {
    const fileBytes = Buffer.from('%PDF-1.4 fake pdf bytes');
    nock('https://files.example.com')
      .get('/docs/contract.pdf')
      .reply(200, fileBytes, { 'Content-Type': 'application/pdf' });
    const expectedKey = idempotencyKey('upload_document', {
      userId: user, customerId: customer, content: sha256Hex(fileBytes),
    });
    let seen;
    synap()
      .matchHeader('idempotency-key', expectedKey)
      .matchHeader('content-type', /^multipart\/form-data; boundary=/)
      .post('/v1/memories/upload', (body) => {
        seen = body;
        return true;
      })
      .reply(200, fixture('upload'));
    const out = await run('creates', 'upload_document', withCustomer({
      file: 'https://files.example.com/docs/contract.pdf', user_id: user, document_type: 'document',
    }));
    expect(out.ingestion_id).toBe('ing_456');
    expect(seen).toMatch(/name="file"; filename="contract.pdf"/);
    expect(seen).toMatch(/Content-Type: application\/pdf/);
    expect(seen).toContain('%PDF-1.4 fake pdf bytes');
    expect(seen).toMatch(new RegExp(`name="user_id"\\r\\n\\r\\n${user}\\r\\n`));
    expect(seen).toMatch(new RegExp(`name="relationship_type"\\r\\n\\r\\n${customer ? 'b2b' : 'b2c'}\\r\\n`));
    expect(seen).toMatch(/name="document_type"\r\n\r\ndocument\r\n/);
    if (customer) expect(seen).toMatch(/name="customer_id"\r\n\r\nacme\r\n/);
    else expect(seen).not.toMatch(/name="customer_id"/);
    expect(nock.isDone()).toBe(true);
  });

  test('search_memory (this user) adds context_text and count', async () => {
    synap()
      .post('/v1/context/user/fetch', withCustomer({
        search_query: ['meeting time'], user_id: user, response_shape: 'ranked', max_results: 5,
      }))
      .reply(200, fixture('context_fetch_ranked'));
    const [out] = await run('searches', 'search_memory', withCustomer({
      search_query: 'meeting time', user_id: user, search_scope: 'user', max_results: '5',
    }));
    expect(out.context_text).toBe('- Prefers morning meetings\n- Works at Acme as a product manager');
    expect(out.count).toBe(2);
    expect(out.items[0].id).toBe('mem_003');
    expect(out.context.items).toHaveLength(2);
  });

  test('search_memory with no results returns an empty list', async () => {
    synap().post('/v1/context/user/fetch').reply(200, { context: { items: [] } });
    const out = await run('searches', 'search_memory', withCustomer({ search_query: 'x', user_id: user }));
    expect(out).toEqual([]);
  });

  test('get_memory', async () => {
    synap().get('/v1/memories/mem_003').reply(200, fixture('memory_get'));
    const [out] = await run('searches', 'get_memory', { memory_id: 'mem_003' });
    expect(out).toMatchObject({ id: 'mem_003', content: 'Prefers morning meetings' });
  });

  test('get_memory not found returns an empty list', async () => {
    synap().get('/v1/memories/nope').reply(404, { error: 'not_found', message: 'Memory not found.' });
    const out = await run('searches', 'get_memory', { memory_id: 'nope' });
    expect(out).toEqual([]);
  });

  test('delete_memory', async () => {
    synap().delete('/v1/memories/mem_003').reply(200, fixture('memory_delete'));
    const out = await run('creates', 'delete_memory', { memory_id: 'mem_003' });
    expect(out).toMatchObject({ id: 'mem_003', status: 'deleted', purge_after: '2027-01-14T11:00:00Z' });
  });

  test('delete_user_data sends scope user and confirm', async () => {
    synap()
      .post('/v1/data/delete', withCustomer({ scope: 'user', user_id: user, confirm: user }))
      .reply(200, fixture('data_delete_done'));
    const out = await run('creates', 'delete_user_data', withCustomer({ user_id: user, confirm: user }));
    expect(out).toMatchObject({ status: 'deleted', continue: false, requests_made: 1 });
  });
});

describe('search_memory whole company', () => {
  afterEach(() => nock.cleanAll());

  test('calls the customer endpoint without user_id', async () => {
    synap()
      .post('/v1/context/customer/fetch', {
        search_query: ['renewal date'], customer_id: 'acme', response_shape: 'ranked',
      })
      .reply(200, fixture('context_fetch_ranked'));
    const [out] = await run('searches', 'search_memory', {
      search_query: 'renewal date', user_id: 'acme:jane', customer_id: 'acme', search_scope: 'company',
    });
    expect(out.count).toBe(2);
  });

  test('needs customer_id', async () => {
    await expect(
      run('searches', 'search_memory', { search_query: 'x', search_scope: 'company' }),
    ).rejects.toThrow(/needs a Customer ID/);
  });
});

describe('delete_user_data continue loop', () => {
  afterEach(() => nock.cleanAll());

  test('repeats while continue is true', async () => {
    synap().post('/v1/data/delete').times(2).reply(200, fixture('data_delete_continue'));
    synap().post('/v1/data/delete').reply(200, fixture('data_delete_done'));
    const out = await run('creates', 'delete_user_data', { user_id: 'u1', confirm: 'u1' });
    expect(out).toMatchObject({ continue: false, requests_made: 3 });
    expect(nock.isDone()).toBe(true);
  });

  test('stops after 10 requests', async () => {
    const scope = synap().post('/v1/data/delete').times(12).reply(200, fixture('data_delete_continue'));
    const out = await run('creates', 'delete_user_data', { user_id: 'u1', confirm: 'u1' });
    expect(out).toMatchObject({ continue: true, requests_made: 10 });
    expect(scope.pendingMocks()).toHaveLength(1); // 2 of 12 unused
  });

  test('confirm field label', () => {
    const f = App.creates.delete_user_data.operation.inputFields.find((x) => x.key === 'confirm');
    expect(f).toMatchObject({ label: 'Type the User ID again to confirm', required: true });
  });
});
