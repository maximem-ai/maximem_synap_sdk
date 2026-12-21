'use strict';

const { isSynapUrl } = require('./config');
const { handleErrors } = require('./errors');

// Adds the API key only to Synap requests, so it never reaches a file host.
const addAuth = (request, z, bundle) => {
  if (isSynapUrl(request.url)) {
    const key = bundle.authData && bundle.authData.api_key;
    if (key) {
      request.headers = request.headers || {};
      request.headers.Authorization = `Bearer ${key}`;
    }
    // Let handleErrors own 429 so it can use Synap's message and Retry-After.
    request.throwForThrottlingEarly = false;
  }
  return request;
};

module.exports = { befores: [addAuth], afters: [handleErrors] };
