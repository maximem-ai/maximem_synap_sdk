'use strict';

const { ISOLATION_LABELS, baseUrl } = require('./lib/config');

const test = async (z) => {
  const response = await z.request({ url: `${baseUrl()}/v1/me`, method: 'GET' });
  const me = response.data || {};
  return {
    ...me,
    // Used by connectionLabel; a template can't branch on the mode itself.
    account_mode_label: ISOLATION_LABELS[me.user_context_isolation] || 'unknown mode',
  };
};

module.exports = {
  type: 'custom',
  fields: [
    {
      key: 'api_key',
      label: 'API Key',
      type: 'password',
      required: true,
      helpText:
        'Your Synap API key (it starts with `synap_`). Create one in the [Synap dashboard](https://synap.maximem.ai) under API Keys.',
    },
  ],
  test,
  connectionLabel: '{{bundle.inputData.instance_id}} ({{bundle.inputData.account_mode_label}})',
};
