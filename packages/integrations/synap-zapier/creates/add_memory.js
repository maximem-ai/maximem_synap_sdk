'use strict';

const { baseUrl, compact, idempotencyKey } = require('../lib/config');
const { customerIdDynamic, userIdField } = require('../lib/fields');
const { ingestionOutputFields } = require('../lib/outputs');
const sample = require('../lib/samples').ingestion;

const perform = async (z, bundle) => {
  const { document, user_id, customer_id, conversation_id, document_type, metadata } =
    bundle.inputData;
  const response = await z.request({
    url: `${baseUrl()}/v1/memories`,
    method: 'POST',
    headers: {
      'Idempotency-Key': idempotencyKey('add_memory', {
        userId: user_id,
        customerId: customer_id,
        conversationId: conversation_id,
        content: document,
      }),
    },
    body: compact({ document, user_id, customer_id, conversation_id, document_type, metadata }),
  });
  return response.data;
};

module.exports = {
  key: 'add_memory',
  noun: 'Memory',
  display: {
    label: 'Add Memory',
    description:
      'Sends text to Synap, which extracts memories from it in the background. Uses Synap credits. The memories appear in New Memory and Search Memory within a few minutes, not instantly.',
  },
  operation: {
    perform,
    inputFields: [
      {
        key: 'document',
        label: 'Text',
        type: 'text',
        required: true,
        helpText: 'The text to remember: a message, a note, a transcript or an email body.',
      },
      userIdField(),
      customerIdDynamic(),
      {
        key: 'conversation_id',
        label: 'Conversation ID',
        required: false,
        helpText: 'Optional. Groups this text with others from the same conversation.',
      },
      {
        key: 'document_type',
        label: 'Document Type',
        required: false,
        helpText:
          'Optional. What kind of text this is, for example `ai-chat-conversation` (the default), `document` or `email`.',
      },
      {
        key: 'metadata',
        label: 'Metadata',
        dict: true,
        required: false,
        helpText: 'Optional key-value pairs stored with the text.',
      },
    ],
    sample,
    outputFields: ingestionOutputFields,
  },
};
