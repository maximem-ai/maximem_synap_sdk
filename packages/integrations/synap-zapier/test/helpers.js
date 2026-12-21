'use strict';

const fs = require('fs');
const path = require('path');

const BASE = 'https://synap.test';
process.env.SYNAP_BASE_URL = BASE;

const zapier = require('zapier-platform-core');
const nock = require('nock');
const App = require('../index');

const appTester = zapier.createAppTester(App);
zapier.tools.env.inject();

const FIXTURES = path.resolve(__dirname, '../../nocode/fixtures');
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));

const API_KEY = 'synap_test_key_123';
const bundle = (inputData = {}) => ({ authData: { api_key: API_KEY }, inputData });

// A nock scope for Synap that insists on the Bearer header.
const synap = () => nock(BASE).matchHeader('authorization', `Bearer ${API_KEY}`);

// Run a promise that should fail and return the error.
const failure = async (promise) => {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected a failure');
};

// z.errors.Error and ThrottledError carry a JSON message.
const parsed = (err) => {
  try {
    return JSON.parse(err.message);
  } catch (e) {
    return { message: err.message };
  }
};

const MODES = {
  b2c: { me: 'me_b2c', user: 'telegram:12345', customer: undefined },
  b2b: { me: 'me_b2b', user: 'acme:jane', customer: 'acme' },
};

module.exports = { API_KEY, App, BASE, MODES, appTester, bundle, failure, fixture, nock, parsed, synap };
