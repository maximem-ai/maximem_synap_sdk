'use strict';

const { baseUrl } = require('../lib/config');
const sample = require('../lib/samples').memoryGet;

const statusOf = (err) => {
  try {
    return JSON.parse(err.message).status;
  } catch (e) {
    return undefined;
  }
};

const perform = async (z, bundle) => {
  const id = encodeURIComponent(String(bundle.inputData.memory_id).trim());
  try {
    const response = await z.request({ url: `${baseUrl()}/v1/memories/${id}`, method: 'GET' });
    return [{ id: response.data.memory_id, ...response.data }];
  } catch (err) {
    // A search that finds nothing returns an empty list, not an error.
    if (statusOf(err) === 404) return [];
    throw err;
  }
};

module.exports = {
  key: 'get_memory',
  noun: 'Memory',
  display: {
    label: 'Get Memory',
    description: 'Finds one memory by its ID. Does not use credits.',
  },
  operation: {
    perform,
    inputFields: [{ key: 'memory_id', label: 'Memory ID', required: true }],
    sample,
    outputFields: [
      { key: 'id', label: 'Memory ID', type: 'string' },
      { key: 'content', label: 'Content', type: 'string' },
      { key: 'memory_type', label: 'Memory Type', type: 'string' },
      { key: 'category', label: 'Category', type: 'string' },
      { key: 'confidence', label: 'Confidence', type: 'number' },
      { key: 'created_at', label: 'Created At', type: 'datetime' },
      { key: 'updated_at', label: 'Updated At', type: 'datetime' },
      { key: 'source_document_id', label: 'Source Document ID', type: 'string' },
    ],
  },
};
