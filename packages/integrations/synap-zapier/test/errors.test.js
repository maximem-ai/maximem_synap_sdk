'use strict';

const fs = require('fs');
const path = require('path');
const { App, BASE, appTester, bundle, failure, fixture, nock, parsed, synap } = require('./helpers');
const { MESSAGES, parseRetryAfter } = require('../lib/errors');

const catalog = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../nocode/modules.json'), 'utf8'),
);

const addMemory = (input = {}) =>
  appTester(
    App.creates.add_memory.operation.perform,
    bundle({ document: 'hello', user_id: 'u1', ...input }),
  );

const replyWith = (status, body, headers) =>
  synap().post('/v1/memories').reply(status, body, headers);

describe('error mapping (modules.json errors)', () => {
  afterEach(() => nock.cleanAll());

  test('messages match modules.json', () => {
    const e = catalog.errors;
    expect(MESSAGES[401]).toBe(e['401'].message);
    expect(MESSAGES[402]).toBe(e['402'].message);
    expect(MESSAGES[403]).toBe(e['403'].message);
    expect(MESSAGES[429]).toBe(e['429'].message);
    expect(MESSAGES.customer_id_not_accepted_on_b2c).toBe(e['400:customer_id_not_accepted_on_b2c'].message);
    expect(MESSAGES.customer_id_required).toBe(e["400|422 message contains 'customer_id is required'"].message);
    expect(MESSAGES.confirm_mismatch).toBe(e['400:confirm_mismatch'].message);
    expect(MESSAGES.idempotency_key_in_progress).toBe(e['409:idempotency_key_in_progress'].message);
    expect(MESSAGES.idempotency_key_reused).toBe(e['409:idempotency_key_reused'].message);
  });

  test('401 -> RefreshAuthError', async () => {
    replyWith(401, fixture('error_401'));
    const err = await failure(addMemory());
    expect(err.name).toBe('RefreshAuthError');
  });

  test('402 -> halt with the top-up message', async () => {
    replyWith(402, fixture('error_402'));
    const err = await failure(addMemory());
    expect(err.name).toBe('AppError');
    expect(parsed(err)).toMatchObject({ message: MESSAGES[402], status: 402 });
  });

  test('403 -> halt with the key-access message', async () => {
    replyWith(403, { error: 'forbidden', message: 'Missing scope.' });
    const err = await failure(addMemory());
    expect(parsed(err)).toMatchObject({ message: MESSAGES[403], status: 403 });
  });

  test('400 customer_id_not_accepted_on_b2c', async () => {
    replyWith(400, fixture('error_400_b2c'));
    const err = await failure(addMemory({ customer_id: 'acme' }));
    expect(parsed(err)).toMatchObject({
      message: MESSAGES.customer_id_not_accepted_on_b2c,
      code: 'customer_id_not_accepted_on_b2c',
    });
  });

  test('422 "customer_id is required" on a company account', async () => {
    replyWith(422, fixture('error_422_b2b'));
    const err = await failure(addMemory());
    expect(parsed(err)).toMatchObject({ message: MESSAGES.customer_id_required, status: 422 });
  });

  test('400 "customer_id is required" inside detail', async () => {
    replyWith(400, { detail: { error: 'missing_customer', message: 'customer_id is required on B2B.' } });
    const err = await failure(addMemory());
    expect(parsed(err).message).toBe(MESSAGES.customer_id_required);
  });

  test('400 confirm_mismatch', async () => {
    synap()
      .post('/v1/data/delete')
      .reply(400, { error: 'confirm_mismatch', message: 'confirm must equal user_id' });
    const err = await failure(
      appTester(
        App.creates.delete_user_data.operation.perform,
        bundle({ user_id: 'u1', confirm: 'u2' }),
      ),
    );
    expect(parsed(err)).toMatchObject({ message: MESSAGES.confirm_mismatch, code: 'confirm_mismatch' });
  });

  test('409 idempotency_key_in_progress -> ThrottledError with a short delay', async () => {
    replyWith(409, fixture('error_409_in_progress'));
    const err = await failure(addMemory());
    expect(err.name).toBe('ThrottledError');
    expect(parsed(err)).toEqual({ message: MESSAGES.idempotency_key_in_progress, delay: 5 });
  });

  test('409 idempotency_key_reused -> halt', async () => {
    replyWith(409, { error: 'idempotency_key_reused', message: 'reused' });
    const err = await failure(addMemory());
    expect(err.name).toBe('AppError');
    expect(parsed(err).message).toBe(MESSAGES.idempotency_key_reused);
  });

  test('429 -> ThrottledError honouring Retry-After', async () => {
    replyWith(429, fixture('error_429'), { 'Retry-After': '30' });
    const err = await failure(addMemory());
    expect(err.name).toBe('ThrottledError');
    expect(parsed(err)).toEqual({ message: MESSAGES[429], delay: 30 });
  });

  test('429 without Retry-After leaves the delay to Zapier', async () => {
    replyWith(429, fixture('error_429'));
    const err = await failure(addMemory());
    expect(err.name).toBe('ThrottledError');
    expect(parsed(err).delay).toBeUndefined();
  });

  test('5xx -> thrown with the API message', async () => {
    replyWith(503, { error: 'unavailable', message: 'Synap is busy, try again.' });
    const err = await failure(addMemory());
    expect(parsed(err)).toMatchObject({ message: 'Synap is busy, try again.', status: 503 });
  });

  test('other 4xx -> the API message', async () => {
    replyWith(404, { error: 'not_found', message: 'No such instance.' });
    const err = await failure(addMemory());
    expect(parsed(err)).toMatchObject({ message: 'No such instance.', code: 'not_found', status: 404 });
  });

  test('Retry-After as an HTTP date', () => {
    const inTen = new Date(Date.now() + 10000).toUTCString();
    expect(parseRetryAfter(inTen)).toBeGreaterThanOrEqual(8);
    expect(parseRetryAfter('garbage')).toBeUndefined();
  });

  test('the API key is never sent to another host', async () => {
    nock('https://files.example.com')
      .get('/a.txt')
      .reply(function () {
        return [200, this.req.headers.authorization ? 'LEAK' : 'clean'];
      });
    synap()
      .post('/v1/memories/upload', (body) => body.includes('clean') && !body.includes('LEAK'))
      .reply(200, fixture('upload'));
    await appTester(
      App.creates.upload_document.operation.perform,
      bundle({ file: 'https://files.example.com/a.txt', user_id: 'u1' }),
    );
    expect(nock.isDone()).toBe(true);
  });

  test('base URL is overridable', () => {
    expect(BASE).toBe(process.env.SYNAP_BASE_URL);
  });
});
