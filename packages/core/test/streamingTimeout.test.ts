import { describe, expect, it } from 'vitest';
import {
  OpenAITranslator,
  TranslationTimeoutError,
  type HttpByteStreamReader,
  type HttpFetch,
  type HttpResponseLike,
  type ProgressEvent,
  type SourceBlock,
} from '../src/index.js';

function sseChunk(obj: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`);
}

function makeStreamResponse(
  chunks: Array<() => Promise<Uint8Array | 'wait'>>
): HttpResponseLike {
  let idx = 0;
  const reader: HttpByteStreamReader = {
    async read() {
      if (idx >= chunks.length) return { done: true };
      const step = await chunks[idx++]();
      if (step === 'wait') {
        return new Promise(() => {});
      }
      return { done: false, value: step };
    },
    async cancel() {},
  };
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : null) },
    body: { getReader: () => reader },
    async json() {
      throw new Error('should stream');
    },
    async text() {
      return '';
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  };
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('SSE streaming and idle timeout recovery', () => {
  it('decodes multi-byte UTF-8 split across chunks and keeps alive on reasoning deltas and heartbeats', async () => {
    const jsonBytes = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"{\\"b0\\": \\"你好世界\\"}"}}]}\n\n');
    // Split directly inside the UTF-8 byte sequence for '你'
    const splitAt = jsonBytes.indexOf(0xe4) + 1;
    const partA = jsonBytes.slice(0, splitAt);
    const partB = jsonBytes.slice(splitAt);

    const progressEvents: ProgressEvent[] = [];
    const fetchImpl: HttpFetch = async () =>
      makeStreamResponse([
        async () => {
          await delay(60);
          return new TextEncoder().encode(': OPENROUTER PROCESSING\n\n');
        },
        async () => {
          await delay(60);
          return sseChunk({ choices: [{ delta: { reasoning_content: 'thinking...' } }] });
        },
        async () => {
          await delay(60);
          return partA;
        },
        async () => {
          await delay(60);
          return partB;
        },
        async () => new TextEncoder().encode('data: [DONE]\n\n'),
      ]);

    const translator = new OpenAITranslator({
      baseUrl: 'https://test.invalid',
      apiKey: '',
      model: 'mock',
      timeoutMs: 120,
      setTimeoutImpl: (fn, ms) => setTimeout(fn, ms === 120 ? 120 : ms),
      fetchImpl,
    });

    const blocks: SourceBlock[] = [{ id: 'b0', page: 0, type: 'text', src: 'Hello world' }];
    const result = await translator.translateBlocks(blocks, {
      onProgress: (ev) => progressEvents.push(ev),
    });

    expect(result[0].translated).toBe('你好世界');
    expect(progressEvents.some((e) => e.ephemeral)).toBe(true);
  });

  it('salvages completed pairs on mid-stream stall and splits the remainder', async () => {
    const calls: string[][] = [];
    const blocks: SourceBlock[] = [
      { id: 'b0', page: 0, type: 'text', src: 'Zero' },
      { id: 'b1', page: 0, type: 'text', src: 'One' },
      { id: 'b2', page: 0, type: 'text', src: 'Two' },
    ];

    const fetchImpl: HttpFetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      const user = body.messages[1].content;
      const req = JSON.parse(user.slice(user.lastIndexOf('\n{') + 1)) as Record<string, string>;
      const keys = Object.keys(req);
      calls.push(keys);

      if (calls.length === 1) {
        return makeStreamResponse([
          async () => sseChunk({ choices: [{ delta: { content: '{"b0":"零","b1":"cut' } }] }),
          async () => 'wait',
        ]);
      }

      const out = Object.fromEntries(keys.map((k) => [k, `译-${k}`]));
      return makeStreamResponse([
        async () => sseChunk({ choices: [{ delta: { content: JSON.stringify(out) }, finish_reason: 'stop' }] }),
        async () => new TextEncoder().encode('data: [DONE]\n\n'),
      ]);
    };

    const translator = new OpenAITranslator({
      baseUrl: 'https://test.invalid',
      apiKey: '',
      model: 'mock',
      timeoutMs: 80,
      setTimeoutImpl: (fn, ms) => setTimeout(fn, ms === 80 ? 80 : ms),
      sleepImpl: async () => {},
      fetchImpl,
    });

    const result = await translator.translateBlocks(blocks);
    expect(calls[0]).toEqual(['b0', 'b1', 'b2']);
    // b0 was salvaged and NEVER re-requested!
    expect(calls.slice(1).flat().sort()).toEqual(['b1', 'b2']);
    expect(result.map((b) => b.translated)).toEqual(['零', '译-b1', '译-b2']);
  });

  it('retries first-byte timeout once, then splits batch, and rejects with TranslationTimeoutError on single block', async () => {
    let calls = 0;
    const fetchImpl: HttpFetch = async (_url, init) => {
      calls++;
      return new Promise<HttpResponseLike>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    };

    const translator = new OpenAITranslator({
      baseUrl: 'https://test.invalid',
      apiKey: '',
      model: 'mock',
      timeoutMs: 60,
      setTimeoutImpl: (fn, ms) => setTimeout(fn, ms === 60 ? 60 : ms),
      sleepImpl: async () => {},
      fetchImpl,
    });

    await expect(
      translator.translateBlocks([{ id: 'b0', page: 0, type: 'text', src: 'Only block' }])
    ).rejects.toBeInstanceOf(TranslationTimeoutError);
    expect(calls).toBe(2);
  });

  it('treats user cancellation as abort instead of timeout', async () => {
    const controller = new AbortController();
    const fetchImpl: HttpFetch = async (_url, init) => {
      return new Promise<HttpResponseLike>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    };
    const translator = new OpenAITranslator({
      baseUrl: 'https://test.invalid',
      apiKey: '',
      model: 'mock',
      timeoutMs: 5000,
      fetchImpl,
    });

    const promise = translator.translateBlocks(
      [{ id: 'b0', page: 0, type: 'text', src: 'Cancel me' }],
      { signal: controller.signal }
    );
    controller.abort();
    await expect(promise).rejects.toThrow('Operation aborted');
  });

  it('falls back to non-streaming when server rejects stream parameter with 400', async () => {
    const streamFlags: Array<unknown> = [];
    const fetchImpl: HttpFetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      streamFlags.push(body.stream);
      if (body.stream) {
        return {
          ok: false,
          status: 400,
          statusText: 'Bad Request',
          headers: { get: () => 'text/plain' },
          async text() {
            return 'stream parameter is not supported';
          },
          async json() {
            return {};
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: (n) => (n.toLowerCase() === 'content-type' ? 'application/json' : null) },
        async json() {
          return { choices: [{ finish_reason: 'stop', message: { content: '{"b0":"完成"}' } }] };
        },
        async text() {
          return '';
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      };
    };

    const translator = new OpenAITranslator({
      baseUrl: 'https://test.invalid',
      apiKey: '',
      model: 'mock',
      fetchImpl,
    });

    const res = await translator.translateBlocks([{ id: 'b0', page: 0, type: 'text', src: 'Hello' }]);
    expect(res[0].translated).toBe('完成');
    expect(streamFlags).toEqual([true, undefined]);
  });
});
