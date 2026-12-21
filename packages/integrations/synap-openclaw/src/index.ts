/**
 * Maximem Synap memory plugin for OpenClaw.
 *
 * One OpenClaw gateway, many people: each sender gets their own Synap memory,
 * keyed by channel and sender id (`{channel}:{sender}` by default), with
 * `session.identityLinks` merging one person's identities across channels.
 *
 * The default export is the plugin entry OpenClaw loads. It is a plain
 * object with the same shape `definePluginEntry` returns, so the package has
 * no runtime dependency on `openclaw`. The manifest (`openclaw.plugin.json`)
 * carries the id, kind and config schema that OpenClaw reads before loading.
 */
import { createRequire } from 'node:module';
import { registerSynap, type PluginDeps } from './plugin.js';
import type { OpenClawPluginApiLike } from './types.js';

export { registerSynap, SynapRuntime, withTimeout, PLUGIN_ID } from './plugin.js';
export { parseConfig, type SynapPluginConfig, type CustomerIdSource } from './config.js';
export { resolveIdentity, resolveLinkedIdentity, renderTemplate, type Identity, type IsolationMode } from './identity.js';
export { SynapClient, SynapHttpError } from './client.js';
export { SDK_VERSION } from './version.js';
export type * from './types.js';

// The manifest sits at the package root, one level above both src/ and dist/.
const manifest = createRequire(import.meta.url)('../openclaw.plugin.json') as {
  description: string;
  configSchema: Record<string, unknown>;
};

/** Builds a plugin entry; tests pass a fake `fetch` and environment. */
export function createSynapPlugin(deps: PluginDeps = {}) {
  return {
    id: 'synap',
    name: 'Maximem Synap Memory',
    description: manifest.description,
    kind: 'memory' as const,
    configSchema: manifest.configSchema,
    register(api: OpenClawPluginApiLike): void {
      registerSynap(api, deps);
    },
  };
}

const plugin = createSynapPlugin();
export default plugin;
