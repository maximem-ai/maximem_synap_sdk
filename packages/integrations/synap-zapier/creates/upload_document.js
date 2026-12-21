'use strict';

const FormData = require('form-data');

const { baseUrl, idempotencyKey, sha256Hex } = require('../lib/config');
const { customerIdDynamic, userIdField } = require('../lib/fields');
const { ingestionOutputFields } = require('../lib/outputs');
const { loadFile } = require('../lib/files');
const sample = require('../lib/samples').ingestion;

const perform = async (z, bundle) => {
  const { file, user_id, customer_id, document_type } = bundle.inputData;
  const { buffer, filename, contentType } = await loadFile(z, file);

  const form = new FormData();
  form.append('file', buffer, { filename, contentType });
  form.append('user_id', user_id);
  // README rule 7: b2b when customer_id is set, otherwise b2c.
  form.append('relationship_type', customer_id ? 'b2b' : 'b2c');
  if (customer_id) form.append('customer_id', customer_id);
  if (document_type) form.append('document_type', document_type);

  const response = await z.request({
    url: `${baseUrl()}/v1/memories/upload`,
    method: 'POST',
    headers: {
      ...form.getHeaders(),
      'Idempotency-Key': idempotencyKey('upload_document', {
        userId: user_id,
        customerId: customer_id,
        content: sha256Hex(buffer),
      }),
    },
    body: form.getBuffer(),
  });
  return response.data;
};

module.exports = {
  key: 'upload_document',
  noun: 'Document',
  display: {
    label: 'Upload Document',
    description:
      'Uploads a file (PDF, Word, text and other document formats) for Synap to read and extract memories from. Uses Synap credits. The memories appear within a few minutes, not instantly.',
  },
  operation: {
    perform,
    inputFields: [
      {
        key: 'file',
        label: 'File',
        type: 'file',
        required: true,
        helpText: 'The file to upload, usually a file from an earlier step.',
      },
      userIdField(),
      customerIdDynamic(),
      {
        key: 'document_type',
        label: 'Document Type',
        required: false,
        helpText: 'Optional. What kind of document this is, for example `document`. Leave blank and Synap detects it.',
      },
    ],
    sample,
    outputFields: ingestionOutputFields,
  },
};
