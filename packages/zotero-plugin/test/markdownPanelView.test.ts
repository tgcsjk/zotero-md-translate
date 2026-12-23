import { describe, expect, it, vi } from 'vitest';
import { OpenAITranslator, type SourceBlock, type TranslatedBlock } from '@zmt/core';
import {
  detectTocBlockIndices,
  isCopyShortcutEvent,
  MarkdownBlockRenderer,
  renderMarkdownToHtml,
  validateKatexFormula,
} from '../src/markdownPanelView';
import { SplitPanelManager, type SplitPanelCallbacks } from '../src/splitPanelManager';

function makeXhtmlHost() {
  // The Zotero window is XML, so only a template owned by a separate HTML
  // document can parse the HTML emitted by Markdown-it and KaTeX.
  const template = { innerHTML: '', content: {} };
  const createElement = vi.fn(() => template);
  const importNode = vi.fn(() => ({}));
  const ownerDocument = {
    implementation: { createHTMLDocument: vi.fn(() => ({ createElement })) },
    importNode,
  };
  const article = {
    ownerDocument,
    set innerHTML(_value: string) {
      throw new DOMException('An invalid or illegal string was specified', 'SyntaxError');
    },
    replaceChildren: vi.fn(),
    classList: { add: vi.fn() },
    textContent: '',
  };
  return { article, createElement, template, importNode };
}

describe('Zotero XHTML panel', () => {
  it.each([
    ['第一作者  \n第二作者', '<br>'],
    ['---', '<hr>'],
    ['![示意图](diagram.png)', '<img '],
    ['A\u000bB', 'A\u000bB'],
    ['公式 $x^2$', 'class="katex"'],
    ['| A | B |\n|---|---|\n| 1 | 2 |', '<table>'],
    ['Alice<sup>1,2,*</sup> 与 H<sub>2</sub>O', '<sup>1,2,*</sup> 与 H<sub>2</sub>O'],
    ['<sup onclick="alert(1)">1</sup>', '&lt;sup onclick=&quot;alert(1)&quot;&gt;1&lt;/sup&gt;'],
    ['<script>alert(1)</script>', '&lt;script&gt;'],
  ])('parses generated HTML in an inert template for %j', (markdown, expected) => {
    const { article, template, createElement, importNode } = makeXhtmlHost();
    const renderer = new MarkdownBlockRenderer();
    expect(renderer.render(article as unknown as HTMLElement, markdown)).toBe(true);
    expect(createElement).toHaveBeenCalledWith('template');
    expect(template.innerHTML).toContain(expected);
    expect(importNode).toHaveBeenCalledWith(template.content, true);
    expect(article.replaceChildren).toHaveBeenCalledWith(importNode.mock.results[0].value);
  });

  it('uses plain text for one failed block and still renders the following block', () => {
    const renderer = new MarkdownBlockRenderer();
    const { article, template, importNode } = makeXhtmlHost();
    importNode.mockImplementationOnce(() => { throw new DOMException('invalid', 'SyntaxError'); });
    const text = '**原始译文**  \n第二行';
    expect(renderer.render(article as unknown as HTMLElement, text)).toBe(false);
    expect(article.textContent).toBe(text);
    expect(article.classList.add).toHaveBeenCalledWith('zmt-block-plain');
    const next = makeXhtmlHost().article;
    expect(renderer.render(next as unknown as HTMLElement, '**下一段**')).toBe(true);
    expect(template.innerHTML).toContain('<strong>下一段</strong>');
    expect(template.innerHTML).not.toContain('原始译文');
  });

  it('continues after a preview exception at 16/217 without repeating calls or masking API failures', async () => {
    const manager = new SplitPanelManager('test', {} as SplitPanelCallbacks);
    const view = {
      startRun: vi.fn(),
      setStep: vi.fn(),
      appendLog: vi.fn(),
      showPartialBlocks: vi.fn((blocks: TranslatedBlock[]) => {
        if (blocks[0].translated) throw new DOMException('invalid', 'SyntaxError');
      }),
    };
    const session = { view };
    const sessions = (manager as unknown as { sessions: Map<string, typeof session> }).sessions;
    sessions.set('test', session);
    const src: SourceBlock[] = Array.from({ length: 217 }, (_, i) => ({
      id: 'b' + i, page: 0, type: 'text', src: 'Source ' + i,
    }));
    const fetchImpl = vi.fn(async () => {
      const output = Object.fromEntries(src.map((block) => [block.id, '译文 ' + block.id]));
      return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
    });
    const translator = new OpenAITranslator({
      baseUrl: 'https://test.invalid', apiKey: '', model: 'test', fetchImpl, translationMode: 'small',
    });
    const translate = () => translator.translateBlocks(src, {
      onProgress: (event) => manager.showProgress('test', event),
    });
    manager.startRun('test', 'test');
    const blocks = await translate();
    expect(blocks).toHaveLength(217);
    expect(blocks[216].translated).toBe('译文 b216');
    expect(fetchImpl).toHaveBeenCalledTimes(14);
    expect(view.appendLog).toHaveBeenCalledExactlyOnceWith('warn', expect.stringContaining('翻译将继续'));
    expect(view.showPartialBlocks).toHaveBeenCalledTimes(2);
    expect(view.setStep).toHaveBeenLastCalledWith('translating', expect.any(String), 217, 217);

    manager.startRun('test', 'retry');
    fetchImpl.mockResolvedValueOnce(new Response('Invalid API key', { status: 401 }));
    await expect(translate()).rejects.toThrow(/401/);
    expect(view.showPartialBlocks).toHaveBeenCalledTimes(3);
  });
});

describe('copy shortcut detection and in-document TOC detection', () => {
  it('recognizes Ctrl+C on Windows/Linux and Cmd+C on macOS while passing through Shift/Alt/IME combos', () => {
    // Windows / Linux
    expect(isCopyShortcutEvent({ key: 'c', ctrlKey: true }, false)).toBe(true);
    expect(isCopyShortcutEvent({ key: 'C', ctrlKey: true }, false)).toBe(true);
    expect(isCopyShortcutEvent({ code: 'KeyC', key: 'с', ctrlKey: true }, false)).toBe(true);
    expect(isCopyShortcutEvent({ key: 'c', metaKey: true }, false)).toBe(false);
    // Reject Ctrl+Shift+C (Zotero Quick Copy) and Ctrl+Alt+C and IME composition
    expect(isCopyShortcutEvent({ key: 'C', ctrlKey: true, shiftKey: true }, false)).toBe(false);
    expect(isCopyShortcutEvent({ key: 'c', ctrlKey: true, altKey: true }, false)).toBe(false);
    expect(isCopyShortcutEvent({ key: 'c', ctrlKey: true, isComposing: true }, false)).toBe(false);

    // macOS
    expect(isCopyShortcutEvent({ key: 'c', metaKey: true }, true)).toBe(true);
    expect(isCopyShortcutEvent({ key: 'c', ctrlKey: true }, true)).toBe(false);
    expect(isCopyShortcutEvent({ key: 'c', metaKey: true, shiftKey: true }, true)).toBe(false);
  });

  it('detects TOC blocks by role=toc and by Contents heading fallback', () => {
    const withRole = [
      { role: undefined, type: 'heading' as const, src: '目录', translated: '目录' },
      { role: 'toc' as const, type: 'list' as const, src: '- 1. Intro (p. 1)', translated: '- 1. 引言 (p. 1)' },
      { role: undefined, type: 'heading' as const, src: '1. Intro', translated: '1. 引言' },
    ];
    expect([...detectTocBlockIndices(withRole)]).toEqual([1]);

    const legacy = [
      { role: undefined, type: 'heading' as const, src: 'Contents', translated: 'Contents' },
      { role: undefined, type: 'list' as const, src: '- I. Intro', translated: '- I. 引言' },
      { role: undefined, type: 'heading' as const, src: 'I. Intro', translated: 'I. 引言' },
    ];
    expect([...detectTocBlockIndices(legacy)]).toEqual([1]);
  });
});

describe('KaTeX error validation and marker attributes', () => {
  it('detects KaTeX syntax errors and passes valid formulas', () => {
    expect(validateKatexFormula('\\vec{\\pi} - \\vec{k}', false).ok).toBe(true);
    const badVec = validateKatexFormula('\\Vec{\\pi} - \\Vec{k}', false);
    expect(badVec.ok).toBe(false);
    expect(badVec.error).toMatch(/Undefined control sequence|\\Vec/i);

    const dupTag = validateKatexFormula('E = mc^2 \\tag{1}\\tag{1}', true);
    expect(dupTag.ok).toBe(false);
    expect(dupTag.error).toMatch(/Multiple \\tag/i);
  });

  it('stamps zmt-math-has-error and per-block math indices on broken formulas only', () => {
    const html = renderMarkdownToHtml('正常 $x^2$ 与错误 $\\Vec{\\pi}$ 以及块公式：\n$$\nE = mc^2 \\tag{1}\\tag{1}\n$$');
    expect(html).toContain('data-zmt-math="inline" data-zmt-math-index="0"');
    expect(html).toContain('class="zmt-math-inline" data-zmt-math="inline" data-zmt-math-index="0"');
    expect(html).toContain('class="zmt-math-inline zmt-math-has-error" data-zmt-math="inline" data-zmt-math-index="1"');
    expect(html).toContain('class="zmt-math-block zmt-math-has-error" data-zmt-math="block" data-zmt-math-index="2"');
    expect(html).toContain('data-zmt-math-error=');
    // Subsequent block render resets math index to 0 cleanly
    const second = renderMarkdownToHtml('新段 $y = 1$');
    expect(second).toContain('data-zmt-math="inline" data-zmt-math-index="0"');
  });
});
