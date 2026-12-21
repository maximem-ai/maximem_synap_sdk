'use strict';

const { baseUrl, compact } = require('../lib/config');
const { customerIdDynamic } = require('../lib/fields');
const sample = require('../lib/samples').memoryListItem;

const perform = async (z, bundle) => {
  const { user_id, customer_id, type } = bundle.inputData;
  // Newest first; never send `since`. Zapier dedupes by `id`.
  const response = await z.request({
    url: `${baseUrl()}/v1/memories`,
    method: 'GET',
    params: compact({ limit: 50, user_id, customer_id, type }),
  });
  return (response.data && response.data.items) || [];
};

module.exports = {
  key: 'new_memory',
  noun: 'Memory',
  display: {
    label: 'New Memory',
    description:
      'Triggers when Synap saves a new memory. Does not use credits. Memories appear a few minutes after the text or document they came from is added.',
  },
  operation: {
    type: 'polling',
    perform,
    inputFields: [
      {
        key: 'user_id',
        label: 'User ID',
        required: false,
        helpText: 'Only memories for this user. Leave blank for all users.',
      },
      customerIdDynamic({
        helpText:
          'Only memories for this company. Leave blank for all companies, and always blank on individual-user accounts.',
      }),
      {
        key: 'type',
        label: 'Memory Type',
        required: false,
        helpText: 'Only memories of this type, for example `fact` or `preference`. Leave blank for all types.',
      },
    ],
    sample,
    outputFields: [
      { key: 'id', label: 'Memory ID', type: 'string' },
      { key: 'content', label: 'Content', type: 'string' },
      { key: 'memory_type', label: 'Memory Type', type: 'string' },
      { key: 'category', label: 'Category', type: 'string' },
      { key: 'confidence', label: 'Confidence', type: 'number' },
      { key: 'user_id', label: 'User ID', type: 'string' },
      { key: 'customer_id', label: 'Customer ID', type: 'string' },
      { key: 'scope', label: 'Scope', type: 'string' },
      { key: 'created_at', label: 'Created At', type: 'datetime' },
      { key: 'source_document_id', label: 'Source Document ID', type: 'string' },
    ],
  },
};
