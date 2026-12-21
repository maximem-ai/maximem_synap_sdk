'use strict';

const { baseUrl, compact, idempotencyKey } = require('../lib/config');
const { customerIdDynamic, userIdField } = require('../lib/fields');
const sample = require('../lib/samples').message;

// integrations/nocode/README.md rule 5: a conversation can repeat a short
// message ("yes"), so the key's content part is role|timestamp|content and the
// key is sent only when the source message's time is mapped. With no timestamp
// there's no key: a retry may log the message twice, which beats dropping a
// real repeat.
const logMessageHeaders = ({ role, content, user_id, customer_id, conversation_id, timestamp }) => {
  if (timestamp === undefined || timestamp === null || timestamp === '') return {};
  const part = (v) => (v === undefined || v === null ? '' : String(v));
  return {
    'Idempotency-Key': idempotencyKey('log_message', {
      userId: user_id,
      customerId: customer_id,
      conversationId: conversation_id,
      content: [part(role), part(timestamp), part(content)].join('|'),
    }),
  };
};

const perform = async (z, bundle) => {
  const { conversation_id, role, content, user_id, customer_id, session_id, timestamp } = bundle.inputData;
  const response = await z.request({
    url: `${baseUrl()}/v1/conversations/messages`,
    method: 'POST',
    headers: logMessageHeaders({ role, content, user_id, customer_id, conversation_id, timestamp }),
    body: compact({ conversation_id, role, content, user_id, customer_id, session_id, timestamp }),
  });
  return response.data;
};

module.exports = {
  key: 'log_message',
  noun: 'Message',
  display: {
    label: 'Log Conversation Message',
    description:
      'Records one message of a conversation so Synap can extract memories from it. Uses Synap credits. Memories appear within a few minutes, not instantly.',
  },
  operation: {
    perform,
    inputFields: [
      {
        key: 'conversation_id',
        label: 'Conversation ID',
        required: true,
        helpText: 'Your id for the conversation, for example a chat thread or ticket id.',
      },
      {
        key: 'role',
        label: 'Role',
        required: true,
        choices: { user: 'User', assistant: 'Assistant' },
        default: 'user',
        helpText: 'Who wrote the message.',
      },
      {
        key: 'content',
        label: 'Message',
        type: 'text',
        required: true,
        helpText: 'The message text.',
      },
      {
        key: 'timestamp',
        label: 'Message Time',
        type: 'datetime',
        required: false,
        helpText:
          "Map the time the message was sent in the source app, for example the chat message's timestamp. When it's set, a Zapier retry can't log the same message twice. Leave blank to use the time Synap receives it; a retry may then log the message twice.",
      },
      userIdField(),
      customerIdDynamic(),
      {
        key: 'session_id',
        label: 'Session ID',
        required: false,
        helpText: 'Optional. Leave blank and Synap assigns one.',
      },
    ],
    sample,
    outputFields: [
      { key: 'message_id', label: 'Message ID', type: 'string' },
      { key: 'conversation_id', label: 'Conversation ID', type: 'string' },
      { key: 'session_id', label: 'Session ID', type: 'string' },
      { key: 'recorded_at', label: 'Recorded At', type: 'datetime' },
    ],
  },
};
