'use strict';

const { App, appTester, bundle, fixture, nock, synap } = require('./helpers');

const USER_MODULES = [
  ['triggers', 'new_memory'],
  ['creates', 'add_memory'],
  ['creates', 'log_message'],
  ['creates', 'upload_document'],
  ['creates', 'delete_user_data'],
  ['searches', 'search_memory'],
];

const keysFor = async (kind, key) => {
  const fields = await appTester(App[kind][key].operation.inputFields, bundle());
  return fields.map((f) => f.key);
};

describe.each(USER_MODULES)('dynamic customer_id on %s.%s', (kind, key) => {
  afterEach(() => nock.cleanAll());

  test('hidden on individual-user accounts', async () => {
    synap().get('/v1/me').reply(200, fixture('me_b2c'));
    const keys = await keysFor(kind, key);
    expect(keys).not.toContain('customer_id');
    expect(keys).not.toContain('search_scope');
    expect(keys).toContain('user_id');
  });

  test('shown on company accounts', async () => {
    synap().get('/v1/me').reply(200, fixture('me_b2b'));
    const keys = await keysFor(kind, key);
    expect(keys).toContain('customer_id');
    if (key === 'search_memory') expect(keys).toContain('search_scope');
  });

  test('kept when /v1/me fails', async () => {
    synap().get('/v1/me').reply(500, { error: 'boom', message: 'boom' });
    const keys = await keysFor(kind, key);
    expect(keys).toContain('customer_id');
  });
});

describe('help text', () => {
  const all = { ...App.triggers, ...App.creates, ...App.searches };
  const charged = ['add_memory', 'log_message', 'upload_document', 'search_memory'];

  test.each(Object.keys(all))('%s states credit use', (key) => {
    const text = all[key].display.description;
    if (charged.includes(key)) expect(text).toMatch(/Uses Synap credits/);
    else expect(text).toMatch(/Does not use credits/);
  });

  test.each(['add_memory', 'upload_document'])('%s says memories take minutes', (key) => {
    expect(all[key].display.description).toMatch(/within a few minutes, not instantly/);
  });

  test('delete_user_data needs delete access', () => {
    expect(all.delete_user_data.display.description).toMatch(/delete access/);
  });
});
