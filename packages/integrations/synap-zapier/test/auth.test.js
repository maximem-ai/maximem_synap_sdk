'use strict';

const _ = require('lodash');
const { App, appTester, bundle, failure, fixture, nock, synap } = require('./helpers');

// Renders connectionLabel the way `zapier-platform invoke auth label` does.
const renderLabel = (testResult) =>
  _.template(App.authentication.connectionLabel, { interpolate: /{{([\s\S]+?)}}/g })({
    bundle: { inputData: testResult },
  });

describe('authentication', () => {
  afterEach(() => nock.cleanAll());

  test('individual-user account (equals_customer)', async () => {
    synap().get('/v1/me').reply(200, fixture('me_b2c'));
    const result = await appTester(App.authentication.test, bundle());
    expect(result.instance_id).toBe('inst_00112233445566aa');
    expect(renderLabel(result)).toBe('inst_00112233445566aa (individual users)');
    expect(nock.isDone()).toBe(true);
  });

  test('company account (strict)', async () => {
    synap().get('/v1/me').reply(200, fixture('me_b2b'));
    const result = await appTester(App.authentication.test, bundle());
    expect(renderLabel(result)).toBe('inst_00112233445566bb (companies)');
  });

  test('a bad key asks the user to reconnect', async () => {
    synap().get('/v1/me').reply(401, fixture('error_401'));
    const err = await failure(appTester(App.authentication.test, bundle()));
    expect(err.name).toBe('RefreshAuthError');
    expect(err.message).toMatch(/invalid or revoked/);
    expect(err.message).not.toMatch(/synap_test_key/);
  });

  test('api_key is a password field', () => {
    const field = App.authentication.fields.find((f) => f.key === 'api_key');
    expect(field.type).toBe('password');
    expect(App.authentication.type).toBe('custom');
  });
});
