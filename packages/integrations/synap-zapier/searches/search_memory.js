'use strict';

const { baseUrl, compact } = require('../lib/config');
const { companyOnly, customerIdField } = require('../lib/fields');
const sample = require('../lib/samples').search;

const perform = async (z, bundle) => {
  const { search_query, user_id, customer_id, search_scope, max_results } = bundle.inputData;
  const wholeCompany = search_scope === 'company';
  if (wholeCompany && !customer_id) {
    throw new z.errors.Error('Whole company search needs a Customer ID.', 'customer_id_missing', 400);
  }
  if (!wholeCompany && !user_id) {
    throw new z.errors.Error('Fill in User ID, or pick "Whole company" as the search scope.', 'user_id_missing', 400);
  }
  const body = compact({
    search_query: [search_query],
    user_id: wholeCompany ? undefined : user_id,
    customer_id,
    max_results: max_results ? parseInt(max_results, 10) : undefined,
    response_shape: 'ranked',
  });
  const response = await z.request({
    url: `${baseUrl()}/v1/context/${wholeCompany ? 'customer' : 'user'}/fetch`,
    method: 'POST',
    body,
  });
  const data = response.data || {};
  const items = (data.context && data.context.items) || [];
  if (items.length === 0) return [];
  return [
    {
      ...data,
      id: items[0].id,
      context_text: items.map((i) => `- ${i.content}`).join('\n'),
      count: items.length,
      items,
    },
  ];
};

module.exports = {
  key: 'search_memory',
  noun: 'Memory',
  display: {
    label: 'Search Memory',
    description:
      "Finds the memories most relevant to a question, ranked, with Context Text ready to paste into an AI prompt step. Uses Synap credits. Memories added in the last few minutes may not be found yet.",
  },
  operation: {
    perform,
    inputFields: [
      {
        key: 'search_query',
        label: 'Search For',
        required: true,
        helpText: 'A question or topic, for example "When does the user like meetings?"',
      },
      {
        key: 'user_id',
        label: 'User ID',
        required: false,
        helpText: 'The user whose memories to search. Required unless Search Scope is "Whole company".',
      },
      companyOnly(
        {
          key: 'search_scope',
          label: 'Search Scope',
          required: false,
          choices: { user: 'This user', company: 'Whole company' },
          default: 'user',
          helpText: '"Whole company" searches memories shared across the company in Customer ID.',
        },
        customerIdField({
          helpText:
            'Required for company accounts and for "Whole company" search. Leave blank on individual-user accounts.',
        }),
      ),
      {
        key: 'max_results',
        label: 'Max Results',
        type: 'integer',
        required: false,
        helpText: 'How many memories to return. Default 10.',
      },
    ],
    sample,
    outputFields: [
      { key: 'context_text', label: 'Context Text', type: 'string' },
      { key: 'count', label: 'Count', type: 'integer' },
      { key: 'items[]id', label: 'Item ID', type: 'string' },
      { key: 'items[]content', label: 'Item Content', type: 'string' },
      { key: 'items[]category', label: 'Item Category', type: 'string' },
      { key: 'items[]confidence', label: 'Item Confidence', type: 'number' },
      { key: 'items[]rank', label: 'Item Rank', type: 'integer' },
    ],
  },
};
