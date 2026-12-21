'use strict';

// Samples mirror integrations/nocode/fixtures, so the Zap editor shows the same
// shapes the API returns.
const rankedItems = [
  {
    id: 'mem_003',
    rank: 1,
    content: 'Prefers morning meetings',
    category: 'scheduling',
    confidence: 0.92,
    source: 'memory',
    source_document_id: 'doc_1',
  },
  {
    id: 'mem_002',
    rank: 2,
    content: 'Works at Acme as a product manager',
    category: 'work',
    confidence: 0.88,
    source: 'memory',
    source_document_id: 'doc_1',
  },
];

module.exports = {
  memoryListItem: {
    id: 'mem_003',
    content: 'Prefers morning meetings',
    memory_type: 'preference',
    category: 'scheduling',
    confidence: 0.92,
    user_id: 'nocode-user-1',
    customer_id: null,
    scope: 'user',
    created_at: '2026-12-15T10:02:00Z',
    source_document_id: 'doc_1',
  },
  ingestion: {
    ingestion_id: 'ing_123',
    document_id: 'doc_1',
    status: 'queued',
    queued_at: '2026-12-15T10:00:00Z',
  },
  message: {
    message_id: 'msg_1',
    conversation_id: 'conv_1',
    session_id: 'sess_1',
    recorded_at: '2026-12-15T10:00:00Z',
    attachments: [],
  },
  memoryGet: {
    id: 'mem_003',
    memory_id: 'mem_003',
    memory_type: 'preference',
    content: 'Prefers morning meetings',
    category: 'scheduling',
    subcategory: null,
    confidence: 0.92,
    created_at: '2026-12-15T10:02:00Z',
    updated_at: null,
    source_document_id: 'doc_1',
  },
  memoryDelete: {
    id: 'mem_003',
    memory_id: 'mem_003',
    deleted_at: '2026-12-15T11:00:00Z',
    status: 'deleted',
    permanent: false,
    purge_after: '2027-01-14T11:00:00Z',
    fully_removed: true,
    source_text_kept: false,
    still_present_in: [],
  },
  dataDelete: {
    scope: 'user',
    dry_run: false,
    status: 'deleted',
    continue: false,
    requests_made: 1,
  },
  search: {
    context_text: '- Prefers morning meetings\n- Works at Acme as a product manager',
    count: 2,
    items: rankedItems,
    context: {
      items: rankedItems,
      earliest_event_date: null,
      latest_event_date: null,
    },
  },
};
