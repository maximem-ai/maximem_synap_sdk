'use strict';

const { baseUrl, compact } = require('../lib/config');
const { customerIdDynamic, userIdField } = require('../lib/fields');
const sample = require('../lib/samples').dataDelete;

// README rule 6: repeat while the response has continue: true, at most 10 times.
const MAX_REQUESTS = 10;

const perform = async (z, bundle) => {
  const { user_id, customer_id, confirm } = bundle.inputData;
  const body = compact({ scope: 'user', user_id, customer_id, confirm });
  let data = {};
  let requests = 0;
  do {
    const response = await z.request({ url: `${baseUrl()}/v1/data/delete`, method: 'POST', body });
    data = response.data || {};
    requests += 1;
  } while (data.continue === true && requests < MAX_REQUESTS);
  return { ...data, requests_made: requests };
};

module.exports = {
  key: 'delete_user_data',
  noun: 'User Data',
  display: {
    label: "Delete User's Data",
    description:
      "Deletes everything Synap stores for one user. Does not use credits. Needs an API key with delete access; a key without it fails with a 'not allowed' message. Data can be restored until the purge date.",
  },
  operation: {
    perform,
    inputFields: [
      userIdField({ helpText: 'The user whose memories, messages and documents are deleted.' }),
      customerIdDynamic(),
      {
        key: 'confirm',
        label: 'Type the User ID again to confirm',
        required: true,
        helpText: 'Must match User ID exactly. If it does not, nothing is deleted.',
      },
    ],
    sample,
    outputFields: [
      { key: 'scope', label: 'Scope', type: 'string' },
      { key: 'status', label: 'Status', type: 'string' },
      { key: 'continue', label: 'More To Delete', type: 'boolean' },
      { key: 'requests_made', label: 'Requests Made', type: 'integer' },
    ],
  },
};
