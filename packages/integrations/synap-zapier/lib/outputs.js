'use strict';

const ingestionOutputFields = [
  { key: 'ingestion_id', label: 'Ingestion ID', type: 'string' },
  { key: 'document_id', label: 'Document ID', type: 'string' },
  { key: 'status', label: 'Status', type: 'string' },
  { key: 'queued_at', label: 'Queued At', type: 'datetime' },
];

module.exports = { ingestionOutputFields };
