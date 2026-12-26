import { describe, expect, it, vi } from 'vitest';
import {
  OpenAITranslator, replaceMathSpanInBlock, scanMarkdownMathSpans,
  type SourceBlock, type TranslatedBlock,
} from '@zmt/core';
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

describe('safe scientific HTML tables', () => {
  it('renders a caption, multiline multi-level headers, spans, empty cells and inline formatting', () => {
    const html = renderMarkdownToHtml([
      '表 1. **实验结果**',
      '<TABLE border="1"><caption>样本<sup>1</sup></caption>',
      '<thead><tr><th rowspan="2">材料</th><th COLSPAN=2>测量</th></tr>',
      '<tr><th>温度</th><th>能量</th></tr></thead>',
      '',
      "<tbody><tr><td rowspan='2'>H<sub>2</sub>O<br/>[1]</td><td></td><td>$x^2$</td></tr>",
      '<tr><td>5 &lt; 7</td><td>$a < b$</td></tr></tbody>',
      '<tfoot><tr><td colspan="3">注释</td></tr></tfoot></TABLE>',
      '表后正文',
    ].join('\n'));
    expect(html).toContain('<p>表 1. <strong>实验结果</strong></p>');
    expect(html).toContain('<table>');
    expect(html).toContain('<caption>样本<sup>1</sup></caption>');
    expect(html).toContain('<th rowspan="2">材料</th>');
    expect(html).toContain('<th colspan="2">测量</th>');
    expect(html).toContain('<td rowspan="2">H<sub>2</sub>O<br>');
    expect(html).toContain('<td></td>');
    expect(html).toContain('5 &lt; 7');
    expect(html).toContain('data-zmt-tex="a &lt; b"');
    expect(html).toContain('<td colspan="3">注释</td>');
    expect(html).toContain('<p>表后正文</p>');
  });

  it('keeps math repair indices in source order from caption through a wide table to the footnote', () => {
    const rows = Array.from({ length: 25 }, (_, i) => {
      const group = i % 3 ? '' : '<td rowspan="3">组</td>';
      return '<tr>' + group + '<td></td>'.repeat(4) + '<td>$' + (i === 10 ? '\\Vec{x}' : 'x_' + i) + '$</td></tr>';
    });
    const md = '表 $A$<table>' + rows.join('') + '</table>注 $B$';
    const html = renderMarkdownToHtml(md);
    expect(html.match(/<tr>/g)).toHaveLength(25);
    const spans = scanMarkdownMathSpans(md);
    expect(spans).toHaveLength(27);
    expect(Array.from(html.matchAll(/data-zmt-math-index="(\d+)"/g), m => Number(m[1])))
      .toEqual(spans.map(span => span.index));
    expect(html).toContain('zmt-math-has-error" data-zmt-math="inline" data-zmt-math-index="11"');
    const fixed = replaceMathSpanInBlock(md, { mathIndex: 11, tex: '\\Vec{x}', kind: 'inline' }, '\\vec{x}');
    expect(fixed?.markdown).toBe(md.replace('\\Vec{x}', '\\vec{x}'));
    expect(renderMarkdownToHtml(fixed!.markdown)).not.toContain('zmt-math-has-error');
  });

  it('drops executable attributes, bounds spans and applies the existing image policy inside cells', () => {
    const html = renderMarkdownToHtml([
      '<table style="color:red" onload="run()"><tr id="outside">',
      '<td rowspan="999999999" colspan="-1" onclick="run()">',
      '<script>run()</script><img onerror="run()" src="https://bad.invalid/img">',
      '<sup onload="run()">1</sup><iframe src="https://bad.invalid/"></iframe></td>',
      '<td colspan="2" data-zmt-math="block">![image](https://images.invalid/test.png)</td>',
      '</tr></table>',
    ].join(''));
    expect(html).toContain('<table>');
    expect(html).toContain('<td>&lt;script&gt;');
    expect(html).toContain('<td colspan="2"><span class="zmt-load-image"');
    expect(html).not.toMatch(/<(?:script|img|iframe|sup)\b|<[^>]+\s(?:on\w+|style|rowspan|data-zmt-math|id)=/i);
  });

  it('keeps adjacent tables separate and ignores attribute math and unpaired cell delimiters during repair', () => {
    const md = '开头 $a$\r\n<table title="$a$"><tr><td>$5</td><td>$b$</td></tr></table>' +
      '<table><tr>\r\n<td colspan="1000" rowspan="65534">$$z$$</td><td>$b$</td></tr></table>注 $d$';
    const html = renderMarkdownToHtml(md);
    expect(html.match(/<table>/g)).toHaveLength(2);
    expect(html).not.toMatch(/(?:rowspan|colspan|title)=/);
    expect(html).toContain('data-zmt-math="block" data-zmt-math-index="2"');
    const spans = scanMarkdownMathSpans(md);
    expect(spans.map(s => s.tex)).toEqual(['a', 'b', 'z', 'b', 'd']);
    for (const span of spans) expect(md.slice(span.start, span.end)).toBe(span.rawMatch);
    const fixed = replaceMathSpanInBlock(md, { kind: 'inline', mathIndex: 3, tex: 'b' }, 'c');
    expect(fixed?.markdown).toBe(md.replace('$$z$$</td><td>$b$', () => '$$z$$</td><td>$c$'));
  });

  it('leaves examples in code, malformed structures and nested tables inert', () => {
    const table = '<table><tr><td>demo</td></tr></table>';
    for (const sample of ['`' + table + '`', '~~~html\n' + table + '\n~~~',
      '<table><tr><td>x</tr></table>', '<table><tr><td>' + table + '</td></tr></table>']) {
      const html = renderMarkdownToHtml(sample);
      expect(html).not.toContain('<table>');
      expect(html).toContain('&lt;table&gt;');
    }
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
