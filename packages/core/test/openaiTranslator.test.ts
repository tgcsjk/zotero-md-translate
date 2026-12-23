import { describe, expect, it, vi } from 'vitest';
import { OpenAITranslator, resolveChatCompletionsUrl, type HttpFetch, type SourceBlock } from '../src/index.js';

describe('OpenAITranslator', () => {
  it('passes equation blocks through and repairs missing block IDs automatically', async () => {
    const blocks: SourceBlock[] = [
      { id: 'b0', page: 0, type: 'heading', level: 1, src: 'Introduction' },
      { id: 'b1', page: 0, type: 'equation', src: '$$x^2 + y^2 = z^2$$' },
      { id: 'b2', page: 0, type: 'text', src: 'First paragraph.' },
      { id: 'b3', page: 0, type: 'text', src: 'Second paragraph.' },
    ];

    const requestedPayloads: Array<Record<string, string>> = [];

    const mockFetch: HttpFetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      const userContent = body.messages[1].content;
      const jsonStart = userContent.lastIndexOf('{');
      const reqMap = JSON.parse(userContent.slice(jsonStart)) as Record<string, string>;
      requestedPayloads.push(reqMap);

      if (requestedPayloads.length === 1) {
        // Deliberately omit b3 and wrap in markdown code fence
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: { get: () => null },
          async json() {
            return {
              choices: [
                {
                  message: {
                    content: '```json\n{"b0": "引言", "b2": "第一段。"}\n```',
                  },
                },
              ],
            };
          },
          async text() {
            return '';
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }

      // Second call should only ask for the missing b3
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: () => null },
        async json() {
          return {
            choices: [{ message: { content: '{"b3": "第二段。"}' } }],
          };
        },
        async text() {
          return '';
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      };
    });

    const translator = new OpenAITranslator({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
      fetchImpl: mockFetch,
    });

    const result = await translator.translateBlocks(blocks);

    // Pure equation block b1 was NOT sent to LLM
    expect(Object.keys(requestedPayloads[0]).sort()).toEqual(['b0', 'b2', 'b3']);
    // Repair call only requested missing b3
    expect(Object.keys(requestedPayloads[1])).toEqual(['b3']);

    expect(result.find((b) => b.id === 'b0')?.translated).toBe('引言');
    expect(result.find((b) => b.id === 'b1')?.translated).toBe('$$x^2 + y^2 = z^2$$');
    expect(result.find((b) => b.id === 'b2')?.translated).toBe('第一段。');
    expect(result.find((b) => b.id === 'b3')?.translated).toBe('第二段。');
  });

  it('batches blocks and passes prior source context to subsequent batches', async () => {
    const blocks: SourceBlock[] = [
      { id: 'b0', page: 0, type: 'text', src: 'Alpha sentence number zero.' },
      { id: 'b1', page: 0, type: 'text', src: 'Beta sentence number one.' },
      { id: 'b2', page: 0, type: 'text', src: 'Gamma sentence number two.' },
    ];

    const userPrompts: string[] = [];
    const mockFetch: HttpFetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      const userContent = body.messages[1].content;
      userPrompts.push(userContent);
      const reqMap = JSON.parse(userContent.slice(userContent.lastIndexOf('{'))) as Record<string, string>;
      const out: Record<string, string> = {};
      for (const k of Object.keys(reqMap)) out[k] = `译-${k}`;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: () => null },
        async json() {
          return { choices: [{ message: { content: JSON.stringify(out) } }] };
        },
        async text() {
          return '';
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      };
    });

    const translator = new OpenAITranslator({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      model: 'deepseek-chat',
      maxBatchBlocks: 1,
      contextBlocks: 1,
      fetchImpl: mockFetch,
    });

    const result = await translator.translateBlocks(blocks);
    expect(userPrompts).toHaveLength(3);
    expect(userPrompts[1]).toContain('Alpha sentence number zero.');
    expect(userPrompts[2]).toContain('Beta sentence number one.');
    expect(result.map((b) => b.translated)).toEqual(['译-b0', '译-b1', '译-b2']);
  });

  it('normalizes OpenAI-compatible chat completions URLs', () => {
    expect(resolveChatCompletionsUrl('https://api.deepseek.com/v1')).toBe(
      'https://api.deepseek.com/v1/chat/completions'
    );
    expect(resolveChatCompletionsUrl('https://api.deepseek.com/v1/')).toBe(
      'https://api.deepseek.com/v1/chat/completions'
    );
    expect(resolveChatCompletionsUrl('https://api.deepseek.com/v1/chat/completions')).toBe(
      'https://api.deepseek.com/v1/chat/completions'
    );
  });

  it('retranslates selected blocks using original src with before/after context and supports polishMode', async () => {
    const capturedBodies: string[] = [];
    const mockFetch: HttpFetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      capturedBodies.push(body.messages[1].content);
      const reply =
        capturedBodies.length === 1
          ? '{"b5": "准确的新译文。"}'
          : '{"b9": "润色后的中文。"}';
      return Response.json({ choices: [{ message: { content: reply } }] });
    });

    const translator = new OpenAITranslator({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
      fetchImpl: mockFetch,
    });

    const res = await translator.retranslateBlocks(
      [{ id: 'b5', page: 1, type: 'text', src: 'Original English sentence.' }],
      {
        paper: { title: 'Chiral Superconductivity', journal: 'Nature' },
        beforeContext: [{ src: 'Previous EN.', translated: '前文译文。' }],
        afterContext: [{ src: 'Following EN.', translated: '后文译文。' }],
      }
    );
    expect(res).toEqual({ b5: '准确的新译文。' });
    expect(capturedBodies[0]).toContain('Previous EN.');
    expect(capturedBodies[0]).toContain('Following EN.');
    expect(capturedBodies[0]).toContain('Original English sentence.');

    const polished = await translator.retranslateBlocks(
      [{ id: 'b9', page: 2, type: 'text', src: '生硬的中文句子。' }],
      { polishMode: true }
    );
    expect(polished).toEqual({ b9: '润色后的中文。' });
    expect(capturedBodies[1]).toContain('待润色段落');
  });

  it('repairs broken KaTeX formulas in single-math and raw-snippet modes with retry metadata', async () => {
    const captured: Array<{ sys: string; user: string; temp?: number }> = [];
    const mockFetch: HttpFetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        temperature?: number;
        messages: Array<{ role: string; content: string }>;
      };
      captured.push({
        sys: body.messages[0].content,
        user: body.messages[1].content,
        temp: body.temperature,
      });
      const reply =
        captured.length === 1
          ? '{"fixedTex": "\\\\vec{\\\\pi} - \\\\vec{k}"}'
          : '{"fixedSnippet": "动量 $p$ 满足条件"}';
      return Response.json({ choices: [{ message: { content: reply } }] });
    });

    const translator = new OpenAITranslator({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
      fetchImpl: mockFetch,
    });

    const single = await translator.repairFormula({
      mode: 'single-math',
      displayMode: 'inline',
      brokenTex: '\\Vec{\\pi} - \\Vec{k}',
      errorMessage: 'Undefined control sequence: \\Vec',
      paragraphMarkdown: '考虑动量 $\\Vec{\\pi} - \\Vec{k}$。',
      sourceParagraph: 'Consider momentum $\\vec{\\pi} - \\vec{k}$.',
      previousAttempt: { fixed: '\\Vec{\\pi}', validationError: 'Undefined control sequence: \\Vec' },
    });
    expect(single.fixed).toBe('\\vec{\\pi} - \\vec{k}');
    expect(captured[0].temp).toBe(0.1);
    expect(captured[0].user).toContain('Undefined control sequence: \\Vec');
    expect(captured[0].user).toContain('上一次修复尝试');

    const snippet = await translator.repairFormula({
      mode: 'raw-snippet',
      brokenTex: '动量 $ p $ 满足条件',
      paragraphMarkdown: '动量 $ p $ 满足条件。',
    });
    expect(snippet.fixed).toBe('动量 $p$ 满足条件');
    expect(captured[1].sys).toContain('fixedSnippet');
  });
});
