// ─── Primary API ──────────────────────────────────────────────────────────────
export { synapMemory } from './memory.js';
export type {
  SynapMemory,
  SynapMemoryConfig,
  SynapModelWrapOptions,
  SynapToolsCallOptions,
} from './memory.js';
export { SynapConfigError } from './identity.js';
export { SynapToolError } from './tools.js';
export type { SynapCallOptions } from './middleware.js';

// ─── Building blocks (advanced use) ───────────────────────────────────────────
export { createSynapMiddleware, DEFAULT_RECALL_TIMEOUT_MS } from './middleware.js';
export type { SynapMiddlewareOptions } from './middleware.js';
export { createSynapTools } from './tools.js';
export type { SynapToolsOptions, SynapTools } from './tools.js';
export { fetchContext } from './context/http-fetcher.js';
export { recordTurn } from './memory/turns.js';
export { SynapScopeError } from './scope-guard.js';
export {
  fetchCompactedHistory,
  spliceHistory,
  compactedHistoryFromResponse,
  isSynapHistory,
} from './history.js';
export type { CompactedHistory } from './history.js';
export {
  buildContextSystemBlock,
  injectContextIntoPrompt,
  extractSearchQuery,
  promptToTranscript,
} from './transform/messages.js';

// ─── Short-term context (HTTP-only) ───────────────────────────────────────────
export {
  fetchShortTermContext,
  buildShortTermSystemBlock,
  injectShortTermIntoPrompt,
} from './short_term.js';
export type {
  SynapShortTermStyle,
  SynapShortTermResponse,
  SynapShortTermOnError,
  FetchShortTermContextOptions,
  BuildShortTermSystemBlockOptions,
  InjectShortTermOptions,
} from './short_term.js';

// ─── Types ────────────────────────────────────────────────────────────────────
export type {
  SynapModelOptions,
  SynapAnticipationPlugin,
  FetchedContext,
  ContextItem,
  ConversationContext,
  Credentials,
  CachedBundle,
} from './types.js';
