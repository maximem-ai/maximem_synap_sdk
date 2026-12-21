/**
 * What the edge test bundles: the package's default entry point, used the way
 * the README shows, over a hand-written V4 model (ai/test is not edge-safe).
 * Bundled by esbuild for the edge and run inside an Edge Runtime VM.
 */
import { generateText, streamText } from 'ai';
import type { LanguageModelV4 } from '@ai-sdk/provider';
import { synapMemory } from '../../index.js';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

export async function run(fetchImpl: typeof fetch): Promise<{ text: string; streamed: string; prompt: string }> {
  const memory = synapMemory({ apiKey: 'sk-edge', userId: 'u1', baseUrl: 'https://synap.test', fetch: fetchImpl });
  const prompts: unknown[] = [];
  const model: LanguageModelV4 = {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'edge-mock',
    supportedUrls: {},
    async doGenerate(o) {
      prompts.push(o.prompt);
      return { content: [{ type: 'text', text: 'edge reply' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
    },
    async doStream(o) {
      prompts.push(o.prompt);
      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'text-start', id: '1' });
            c.enqueue({ type: 'text-delta', id: '1', delta: 'edge stream' });
            c.enqueue({ type: 'text-end', id: '1' });
            c.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage });
            c.close();
          },
        }),
      };
    },
  };
  const wrapped = memory.model(model);
  const { text } = await generateText({ model: wrapped, prompt: 'hello from the edge' });
  const streamed = await streamText({ model: wrapped, prompt: 'and a stream' }).text;
  await memory.flush();
  return { text, streamed, prompt: JSON.stringify(prompts[0]) };
}
