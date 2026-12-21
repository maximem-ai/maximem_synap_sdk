'use strict';

const { baseUrl } = require('./config');

const CUSTOMER_HELP = 'Required for company accounts. Leave blank on individual-user accounts.';

const userIdField = (overrides = {}) => ({
  key: 'user_id',
  label: 'User ID',
  required: true,
  helpText:
    'Your id for the person, for example their email or CRM contact id. Use the same id in every step so their memories stay together.',
  ...overrides,
});

const customerIdField = (overrides = {}) => ({
  key: 'customer_id',
  label: 'Customer ID',
  required: false,
  helpText: CUSTOMER_HELP,
  ...overrides,
});

const fetchMe = async (z) => {
  const response = await z.request({ url: `${baseUrl()}/v1/me`, method: 'GET' });
  return response.data || {};
};

const isIndividualAccount = async (z) => {
  try {
    const me = await fetchMe(z);
    return me.user_context_isolation === 'equals_customer';
  } catch (err) {
    // On any error keep the company fields: the API's error mapping is what
    // makes a wrong choice safe.
    return false;
  }
};

// Dynamic-field function: returns `fields` on company accounts and nothing on
// individual-user accounts (where /v1/me reports equals_customer).
const companyOnly = (...fields) => {
  const fn = async (z) => ((await isIndividualAccount(z)) ? [] : fields);
  return fn;
};

const customerIdDynamic = (overrides) => companyOnly(customerIdField(overrides));

module.exports = {
  CUSTOMER_HELP,
  companyOnly,
  customerIdDynamic,
  customerIdField,
  fetchMe,
  isIndividualAccount,
  userIdField,
};
