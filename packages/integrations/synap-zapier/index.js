'use strict';

const authentication = require('./authentication');
const middleware = require('./lib/middleware');
const newMemory = require('./triggers/new_memory');
const addMemory = require('./creates/add_memory');
const logMessage = require('./creates/log_message');
const uploadDocument = require('./creates/upload_document');
const deleteMemory = require('./creates/delete_memory');
const deleteUserData = require('./creates/delete_user_data');
const searchMemory = require('./searches/search_memory');
const getMemory = require('./searches/get_memory');

const byKey = (...items) => Object.fromEntries(items.map((i) => [i.key, i]));

module.exports = {
  version: require('./package.json').version,
  platformVersion: require('zapier-platform-core').version,
  // Our code drops empty optional values itself (lib/config.js compact).
  flags: { cleanInputData: false },
  authentication,
  beforeRequest: middleware.befores,
  afterResponse: middleware.afters,
  triggers: byKey(newMemory),
  creates: byKey(addMemory, logMessage, uploadDocument, deleteMemory, deleteUserData),
  searches: byKey(searchMemory, getMemory),
};
