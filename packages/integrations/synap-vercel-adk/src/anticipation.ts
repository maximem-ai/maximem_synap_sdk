/**
 * Streaming anticipation for `synapMemory()`: opt-in, Node only.
 *
 *   import { synapMemory } from '@maximem/synap-vercel-adk';
 *   import { synapAnticipation } from '@maximem/synap-vercel-adk/anticipation';
 *
 *   const memory = synapMemory({ apiKey, userId, anticipation: synapAnticipation() });
 *
 * The first model call opens a gRPC stream to Synap. Turns, tool calls and
 * reasoning go on it, and Synap pushes context it expects the next call to
 * need, which recall then serves from memory with no round trip. When the
 * stream cannot open (Edge, a blocked port) everything falls back to HTTP.
 *
 * This is the only entry point that loads gRPC, and it loads `@grpc/grpc-js`
 * lazily on the first open. An app that never imports it bundles no gRPC.
 */

import { AnticipationCache } from './context/anticipation-cache.js';
import { StreamManager } from './stream.js';
import type { Credentials, StreamSource, SynapAnticipationPlugin } from './types.js';

export interface SynapAnticipationOptions {
  /** gRPC host. Defaults to synap-cloud-prod.maximem.ai. */
  grpcHost?: string;
  /** gRPC port. Defaults to 443. */
  grpcPort?: number;
  /** TLS for gRPC. Defaults to true; false for local development only. */
  grpcUseTls?: boolean;
}

/** Streaming anticipation, to pass as `synapMemory({ anticipation })`. */
export function synapAnticipation(options: SynapAnticipationOptions = {}): SynapAnticipationPlugin {
  const cache = new AnticipationCache();
  return {
    cache,
    start(credentials: () => Credentials | null): StreamSource {
      return new StreamManager(credentials, cache, { ...options, autoListen: true });
    },
  };
}

export { AnticipationCache, StreamManager };
export type { SynapAnticipationPlugin, StreamSource };
