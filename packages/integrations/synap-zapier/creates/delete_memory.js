'use strict';

const { baseUrl } = require('../lib/config');
const sample = require('../lib/samples').memoryDelete;

const perform = async (z, bundle) => {
  const id = encodeURIComponent(String(bundle.inputData.memory_id).trim());
  const response = await z.request({ url: `${baseUrl()}/v1/memories/${id}`, method: 'DELETE' });
  return { id: response.data.memory_id, ...response.data };
};

module.exports = {
  key: 'delete_memory',
  noun: 'Memory',
  display: {
    label: 'Delete Memory',
    description:
      'Deletes one memory by its ID. Does not use credits. The memory can be restored until the date in Purge After.',
  },
  operation: {
    perform,
    inputFields: [
      {
        key: 'memory_id',
        label: 'Memory ID',
        required: true,
        helpText: 'The ID of the memory, for example from New Memory or Search Memory.',
      },
    ],
    sample,
    outputFields: [
      { key: 'memory_id', label: 'Memory ID', type: 'string' },
      { key: 'deleted_at', label: 'Deleted At', type: 'datetime' },
      { key: 'status', label: 'Status', type: 'string' },
      { key: 'permanent', label: 'Permanent', type: 'boolean' },
      { key: 'purge_after', label: 'Purge After', type: 'datetime' },
      { key: 'fully_removed', label: 'Fully Removed', type: 'boolean' },
    ],
  },
};
