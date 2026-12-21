/**
 * C-T3: the default entry point builds for the edge with no gRPC in it, and
 * runs in the Edge Runtime.
 *
 *  - esbuild bundles `src/index.ts` (through a fixture that uses it as the
 *    README does) for `platform: 'neutral'` with the edge export conditions.
 *    A Node built-in anywhere in the graph fails that build; the test then
 *    checks no `@grpc/*`, proto loader or stream client is in it.
 *  - The bundle is evaluated in `@edge-runtime/vm` (the runtime behind Vercel
 *    Edge Functions) and generates and streams with recall and save.
 *  - Control: the `./anticipation` entry point does pull the gRPC client in,
 *    so the check above is looking at the right thing.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { build, type Metafile } from 'esbuild';
import { EdgeVM } from '@edge-runtime/vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');

const EDGE = {
  bundle: true,
  platform: 'neutral' as const,
  conditions: ['edge-light', 'worker', 'browser'],
  mainFields: ['module', 'main'],
  write: false,
  metafile: true,
  logLevel: 'silent' as const,
};

const GRPC = /@grpc[\\/]|proto-loader|grpc[\\/]stream-client|[\\/]stream\.ts$/;

let edgeCode = '';
let edgeInputs: string[] = [];

beforeAll(async () => {
  const r = await build({
    ...EDGE,
    entryPoints: [path.join(here, 'fixtures/edge-entry.ts')],
    format: 'iife',
    globalName: 'SynapEdge',
  });
  edgeCode = r.outputFiles![0]!.text;
  edgeInputs = Object.keys((r.metafile as Metafile).inputs);
}, 60_000);

describe('C-T3: the edge bundle', () => {
  it('contains the package and the AI SDK', () => {
    expect(edgeInputs.some((i) => i.endsWith('src/memory.ts'))).toBe(true);
    expect(edgeInputs.some((i) => i.endsWith('src/middleware.ts'))).toBe(true);
    expect(edgeInputs.some((i) => i.includes('node_modules/ai/'))).toBe(true);
  });

  it('has no @grpc/grpc-js, proto loader or stream client in it', () => {
    expect(edgeInputs.filter((i) => GRPC.test(i))).toEqual([]);
    expect(edgeCode).not.toContain('@grpc/grpc-js');
    expect(edgeCode).not.toContain('@grpc/proto-loader');
  });

  it('the library entry alone (no fixture) has none either', async () => {
    const r = await build({
      ...EDGE,
      entryPoints: [path.join(root, 'src/index.ts')],
      format: 'esm',
      external: ['ai', 'zod', '@ai-sdk/*'],
    });
    const inputs = Object.keys((r.metafile as Metafile).inputs);
    expect(inputs.filter((i) => GRPC.test(i))).toEqual([]);
    expect(r.outputFiles![0]!.text).not.toContain('@grpc/grpc-js');
  });

  it('runs in the Edge Runtime: recalls before the call and saves after', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const vm = new EdgeVM();
    vm.context['stubFetch'] = async (url: string, init?: { body?: string }) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
      const payload = String(url).includes('/v1/context/')
        ? { items_by_type: { facts: { items: [{ item_id: 'f', content: 'Edge fact', context_type: 'fact' }] } } }
        : {};
      return new vm.context.Response(JSON.stringify(payload), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    };
    vm.evaluate(edgeCode);
    const out = await vm.evaluate<Promise<{ text: string; streamed: string; prompt: string }>>(
      'SynapEdge.run(stubFetch)',
    );
    expect(out.text).toBe('edge reply');
    expect(out.streamed).toBe('edge stream');
    expect(out.prompt).toContain('Edge fact');
    const saves = calls.filter((c) => c.url.endsWith('/v1/conversations/messages'));
    expect(saves.map((c) => (c.body as { role: string }).role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });
});

describe('control: streaming anticipation is where gRPC lives', () => {
  it('the ./anticipation entry point bundles the stream client and loads @grpc/grpc-js', async () => {
    const r = await build({
      entryPoints: [path.join(root, 'src/anticipation.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      write: false,
      metafile: true,
      logLevel: 'silent',
      external: ['@grpc/*'],
    });
    const inputs = Object.keys((r.metafile as Metafile).inputs);
    expect(inputs.some((i) => i.endsWith('grpc/stream-client.ts'))).toBe(true);
    expect(r.outputFiles![0]!.text).toContain('@grpc/grpc-js');
  });
});
