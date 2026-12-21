import { describe, expect, it } from 'vitest';
import {
  OpenAITranslator, parseZmtMarkdown, translatePdfToZmtDocument,
  type HttpFetch, type SourceBlock, type TranslatorConfig,
} from '../src/index.js';

type Call = { system: string; user: string; keys: string[] };
type Reply = { content?: string; reason?: string; status?: number };

function setup(
  options: Partial<TranslatorConfig> = {},
  respond?: (call: Call, number: number) => Reply | undefined,
) {
  const calls: Call[] = [];
  const fetchImpl: HttpFetch = async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body));
    const user: string = messages[1].content;
    const keys = Object.keys(JSON.parse(user.slice(user.lastIndexOf('\n{') + 1)));
    const call = { user, keys, system: messages[0].content };
    calls.push(call);
    const reply = respond?.(call, calls.length) ?? {};
    const status = reply.status ?? 200;
    const content = reply.content ?? JSON.stringify(Object.fromEntries([...keys].reverse().map(k => [k, '译-' + k])));
    return {
      ok: status === 200, status, statusText: 'test', headers: { get: () => null },
      async text() { return content; },
      async arrayBuffer() { return new ArrayBuffer(0); },
      async json() { return { choices: [{ finish_reason: reply.reason ?? 'stop', message: { content } }] }; },
    };
  };
  return {
    calls, translator: new OpenAITranslator({ baseUrl: 'https://test.invalid', apiKey: '', model: 'mock', fetchImpl, ...options }),
  };
}

const paragraphs = (count: number): SourceBlock[] => Array.from({ length: count }, (_, i) =>
  ({ id: 'b' + i, type: 'text', page: Math.floor(i / 5), bbox: [90, 110, 500, 205], src: 'Paragraph ' + i + '.' + ' Word'.repeat(28) }));

describe('document-aware translation', () => {
  it('sends a short article in one request, then restores scrambled IDs and page anchors in local order', async () => {
    const blocks = paragraphs(38);
    blocks[0] = { ...blocks[0], type: 'heading', level: 1, src: 'Migration after the harvest' };
    const { translator, calls } = setup({ translationPrompt: 'Use terminology consistently.' });
    const paper = { title: 'Migration after the <i>harvest</i>', journal: 'Rural Sociology' };
    const doc = await translatePdfToZmtDocument({
      fileName: 'private-filename.pdf', pdfBytes: new Uint8Array(), parser: { name: 'test', parse: async () => blocks },
      translator, paper,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].system).toContain('Use terminology consistently.');
    expect(calls[0].system).toContain('JSON');
    expect(calls[0].system).not.toMatch(/物理|PRL|Rural Sociology/);
    expect(calls[0].user).toContain('论文题名（主题词线索） Migration after the harvest');
    expect(calls[0].user).toContain('Rural Sociology');
    expect(calls[0].user).not.toContain('private-filename');
    const reopened = parseZmtMarkdown(doc.markdown);
    expect(reopened.blocks.map(b => b.id)).toEqual(blocks.map(b => b.id));
    expect(reopened.blocks[31]).toMatchObject({ ...blocks[31], translated: '译-b31' });
  });

  it('carries earlier bilingual context and excludes skipped text even during missing-ID repair', async () => {
    const blocks: SourceBlock[] = [
      { id: 'title', src: 'Pasture Ecology', type: 'heading', page: 0 },
      { id: 'author', src: 'PrivateByline', role: 'author', type: 'text', page: 0 },
      { id: 'uni', src: 'PrivateUniversity', role: 'affiliation', type: 'text', page: 0 },
      { id: 'head', src: 'PrivateHeader', role: 'running', type: 'other', page: 0 },
      ...paragraphs(2),
      { id: 'ref', src: 'PrivateCitation', role: 'reference', type: 'text', page: 0 },
      { id: 'eq', src: '$$PrivateFormula$$', type: 'equation', page: 0 },
      { id: 'code', src: 'PrivateCode', type: 'code', page: 0 },
      ...paragraphs(4).slice(2),
    ];
    const { calls, translator } = setup({ maxBatchBlocks: 3 }, (_, n) =>
      n === 2 ? { content: '{"b2":"done", "b3":null, "ref":"wrong", "extra":"wrong"}' } : undefined);
    const result = await translator.translateBlocks(blocks);
    expect(calls.map(c => c.keys)).toEqual([['title', 'b0', 'b1'], ['b2', 'b3'], ['b3']]);
    expect(calls[1].user).toContain('译-b1');
    expect(calls[2].user).toContain('done');
    for (const c of calls) {
      expect(c.user).toContain('Pasture Ecology');
      expect(c.user).not.toContain('Private');
    }
    expect(result.some(b => b.id === 'head')).toBe(false);
    expect(result.filter(b => b.src.includes('Private')).every(b => b.src === b.translated)).toBe(true);
    expect(result.at(-1)?.translated).toBe('译-b3');
  });

  it('keeps completed pairs on truncation without accepting a partial string or resending completed blocks', async () => {
    const { translator, calls } = setup({}, (_, n) => n === 1
      ? { content: '{"b1":"quoted \\"b2\\"","b0":"一","b2":"cut', reason: 'length' }
      : undefined);
    const res = await translator.translateBlocks(paragraphs(6));
    expect(calls.map(c => c.keys)).toEqual([
      ['b0', 'b1', 'b2', 'b3', 'b4', 'b5'], ['b2', 'b3'], ['b4', 'b5'],
    ]);
    expect(res.map(b => b.translated)).toEqual(['一', 'quoted "b2"', '译-b2', '译-b3', '译-b4', '译-b5']);
    expect(calls[2].user).toContain('译-b3');
  });

  it.each([400, 413, 422])('reduces the request on a size rejection (%d)', async status => {
    const { translator, calls } = setup({}, call =>
      call.keys.length > 2 ? { content: 'context_length_exceeded', status } : undefined);
    const result = await translator.translateBlocks(paragraphs(4));
    expect(calls.map(c => c.keys.length)).toEqual([4, 2, 2]);
    expect(result.every(b => b.translated === '译-' + b.id)).toBe(true);
  });

  it('limits retries for malformed and oversized replies and fails on invalid credentials', async () => {
    const malformed = setup({}, () => ({ content: 'answer' }));
    await expect(malformed.translator.translateBlocks(paragraphs(22))).rejects.toThrow('JSON');
    expect(malformed.calls).toHaveLength(3);
    const truncated = setup({}, () => ({ reason: 'length', content: '{"b0":"some' }));
    await expect(truncated.translator.translateBlocks(paragraphs(1))).rejects.toThrow('长度限制');
    const forbidden = setup({}, () => ({ status: 401, content: 'unauthorized' }));
    await expect(forbidden.translator.translateBlocks(paragraphs(9))).rejects.toThrow('401');
    expect(forbidden.calls).toHaveLength(1);
  });

  it('splits long papers even below the block limit and never carries over a different article', async () => {
    const { translator, calls } = setup();
    const blocks = paragraphs(15).map(b => ({ ...b, src: '生态环境'.repeat(380) }));
    await translator.translateBlocks(blocks, { paper: { title: 'Urban Growth', journal: 'Regional Planning' } });
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every(c => c.user.includes('Urban Growth') && c.user.includes('Regional Planning'))).toBe(true);
    await translator.translateBlocks(paragraphs(1));
    expect(calls.at(-1)?.user).not.toMatch(/Urban Growth|Regional Planning|生态环境/);
  });

  it('can disable filtering and requires no model call if only preserved blocks remain', async () => {
    const input: SourceBlock[] = [
      { id: 'a', page: 0, type: 'text', role: 'reference', src: 'Citation' },
      { id: 'e', page: 0, type: 'equation', src: '$$x$$' },
    ];
    const filtered = setup();
    expect((await filtered.translator.translateBlocks(input)).map(b => b.translated)).toEqual(['Citation', '$$x$$']);
    expect(filtered.calls).toHaveLength(0);
    const unfiltered = setup({ filterNonContent: false });
    await unfiltered.translator.translateBlocks(input);
    expect(unfiltered.calls[0].keys).toEqual(['a']);
  });

  it('stops before making split requests if cancelled', async () => {
    const abort = new AbortController();
    const { calls, translator } = setup({}, () => { abort.abort(); return { reason: 'length', content: '' }; });
    await expect(translator.translateBlocks(paragraphs(20), { signal: abort.signal })).rejects.toThrow('aborted');
    expect(calls).toHaveLength(1);
  });
});
