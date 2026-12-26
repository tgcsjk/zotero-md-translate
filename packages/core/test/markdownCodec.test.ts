import { describe, expect, it } from 'vitest';
import {
  parseZmtMarkdown,
  replaceBlockInZmtMarkdown,
  serializeZmtMarkdown,
  type TranslatedBlock,
} from '../src/index.js';

describe('markdownCodec', () => {
  it('round-trips blocks and metadata cleanly', () => {
    const blocks: TranslatedBlock[] = [
      {
        id: 'b0',
        page: 0,
        type: 'heading',
        level: 1,
        bbox: [100, 80, 900, 140],
        src: 'Attention Is All You Need',
        translated: '注意力机制就是你所需要的一切',
      },
      {
        id: 'b1',
        page: 0,
        type: 'text',
        bbox: [80, 200, 480, 340],
        src: 'The dominant sequence transduction models are based on complex recurrent networks.',
        translated: '主流的序列转导模型基于复杂的循环神经网络。',
      },
      {
        id: 'b2',
        page: 1,
        type: 'equation',
        bbox: [150, 300, 850, 390],
        src: '$$\n\\text{Attention}(Q,K,V)=\\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V\n$$',
        translated: '$$\n\\text{Attention}(Q,K,V)=\\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V\n$$',
      },
    ];

    const md = serializeZmtMarkdown(
      { sourceFile: 'attention.pdf', title: 'Attention Is All You Need', parser: 'mineru-cloud-v4', model: 'gpt-4o-mini' },
      blocks
    );

    expect(md).toContain('<!-- zt:b0 -->');
    expect(md).toContain('# 注意力机制就是你所需要的一切');
    expect(md).toContain('<!-- zt-meta:v1');

    const parsed = parseZmtMarkdown(md);
    expect(parsed.meta.version).toBe(1);
    expect(parsed.meta.coordSpace).toBe('norm1000');
    expect(parsed.meta.sourceFile).toBe('attention.pdf');
    expect(parsed.blocks).toHaveLength(3);
    expect(parsed.blocks[0].translated).toBe('# 注意力机制就是你所需要的一切');
    expect(parsed.blocks[1].bbox).toEqual([80, 200, 480, 340]);
    expect(parsed.blocks[2].type).toBe('equation');
  });

  it('escapes double hyphens and --> safely inside metadata JSON', () => {
    const blocks: TranslatedBlock[] = [
      {
        id: 'b0',
        page: 0,
        type: 'text',
        src: 'Arrow test a --> b and CLI flag --verbose --out',
        translated: '包含箭头 --> 和参数 --verbose 的译文',
      },
    ];

    const md = serializeZmtMarkdown({ sourceFile: 'edge.pdf' }, blocks);
    const metaStart = md.indexOf('<!-- zt-meta:v1');
    expect(metaStart).toBeGreaterThan(-1);
    const metaSection = md.slice(metaStart);
    // Only one closing --> at the very end
    expect(metaSection.match(/-->/g)).toHaveLength(1);

    const parsed = parseZmtMarkdown(md);
    expect(parsed.blocks[0].src).toBe('Arrow test a --> b and CLI flag --verbose --out');
    expect(parsed.blocks[0].translated).toBe('包含箭头 --> 和参数 --verbose 的译文');
  });

  it('preserves manual edits made to translated body in Obsidian/Typora', () => {
    const original = serializeZmtMarkdown(
      { sourceFile: 'paper.pdf' },
      [
        { id: 'b0', page: 0, type: 'text', src: 'Hello world.', translated: '你好世界。' },
      ]
    );
    const edited = original.replace('你好世界。', '你好，世界！（人工润色）');
    const parsed = parseZmtMarkdown(edited);
    expect(parsed.blocks[0].translated).toBe('你好，世界！（人工润色）');
    expect(parsed.blocks[0].src).toBe('Hello world.');
  });

  it('falls back gracefully on plain Markdown without metadata comment', () => {
    const plain = '# Title\n\nParagraph one.\n\n$$\nE = mc^2\n$$\n\nParagraph two.';
    const parsed = parseZmtMarkdown(plain);
    expect(parsed.blocks).toHaveLength(4);
    expect(parsed.blocks[0].type).toBe('heading');
    expect(parsed.blocks[0].level).toBe(1);
    expect(parsed.blocks[2].type).toBe('equation');
    expect(parsed.blocks[3].translated).toBe('Paragraph two.');
  });

  it('recognizes HTML tables without an index, preserving blank rows, anchored captions and physical page hints', () => {
    const table = '<TABLE class="data">\n<tr><th colspan="2">值</th></tr>\n\n' +
      '<tr><td>$a < b$</td><td></td></tr>\n</TABLE>';
    const parsed = parseZmtMarkdown('开头\n\n' + table + '\n\n末尾');
    expect(parsed.blocks.map(b => b.type)).toEqual(['text', 'table', 'text']);
    expect(parsed.blocks[1].translated).toBe(table);
    const captioned = '表 II. 条件\n\n' + table + '\n\n说明';
    const withAnchors = parseZmtMarkdown('<!-- zt:tab p=9 -->\n' + captioned + '\n\n<!-- zt:next p=10 -->\n后文');
    expect(withAnchors.blocks[0]).toMatchObject({ id: 'tab', type: 'table', page: 8, translated: captioned });
    expect(withAnchors.meta.blocks[0]).toMatchObject({ id: 'tab', type: 'table', page: 8 });
    expect(withAnchors.blocks[1]).toMatchObject({ id: 'next', type: 'text', page: 9 });
  });

  it('does not mistake code samples or a broken opening tag for an HTML table', () => {
    const table = '<table><tr><td>text</td></tr></table>';
    const md = ['~~~html\n' + table + '\n~~~', '`' + table + '`', '<table>', '后文', '| A |\n|---|\n| B |'];
    expect(parseZmtMarkdown(md.join('\n\n')).blocks.map(b => b.type)).toEqual(['code', 'text', 'text', 'text', 'table']);
  });

  it('uses the same grammar for adjacent tables and rejects unbalanced rows or embedded code examples', () => {
    const table = '<table><tr><td>值</td></tr></table>';
    expect(parseZmtMarkdown(table + table).blocks[0].type).toBe('table');
    const incomplete = '<table><tr><td>未闭合</table>';
    expect(parseZmtMarkdown(incomplete + '\n\n正文').blocks.map(b => b.type)).toEqual(['text', 'text']);
    const example = '<!-- zt:eg p=2 -->\n示例\n\n~~~html\n' + table + '\n~~~\n\n正文';
    expect(parseZmtMarkdown(example).blocks[0]).toMatchObject({ type: 'text', page: 1 });
  });

  it('updates indexed table translations without changing anchors, coordinates or trailing metadata', () => {
    const table = '<table><tr><td rowspan="3">$x$</td></tr></table>';
    const body = '表 I\n\n' + table;
    const md = serializeZmtMarkdown({ sourceFile: 'tables.pdf' }, [
      { id: 'tab', type: 'table', page: 3, bbox: [20, 130, 790, 880], src: table, translated: body },
    ]);
    const edited = replaceBlockInZmtMarkdown(md, 'tab', { id: 'tab', type: 'table', translated: body.replace('$x$', '$y$') });
    expect(edited).toBe(md.replace('$x$', '$y$'));
    expect(parseZmtMarkdown(edited!).blocks[0]).toMatchObject({
      id: 'tab', type: 'table', page: 3, bbox: [20, 130, 790, 880], src: table, translated: body.replace('$x$', '$y$'),
    });
  });

  it('replaces a single anchored block while keeping other blocks and metadata byte-for-byte intact', () => {
    const original = serializeZmtMarkdown(
      { sourceFile: 'paper.pdf', parser: 'mineru-cloud-v4' },
      [
        { id: 'b0', page: 0, type: 'heading', level: 2, bbox: [10, 20, 300, 50], src: 'Intro', translated: '引言' },
        { id: 'b1', page: 0, type: 'text', bbox: [10, 60, 500, 120], src: 'First para.', translated: '第一段（手改）。' },
        { id: 'b2', page: 0, type: 'text', bbox: [10, 130, 500, 200], src: 'Second para.', translated: '第二段错译。' },
      ]
    );
    const metaStart = original.indexOf('<!-- zt-meta:v1');
    const origMetaSuffix = original.slice(metaStart);

    const patched = replaceBlockInZmtMarkdown(original, 'b2', {
      id: 'b2',
      type: 'text',
      translated: '第二段新译。',
    });
    expect(patched).not.toBeNull();
    expect(patched!.slice(patched!.indexOf('<!-- zt-meta:v1'))).toBe(origMetaSuffix);
    expect(patched).toContain('<!-- zt:b1 -->\n第一段（手改）。');
    expect(patched).toContain('<!-- zt:b2 -->\n第二段新译。');
    expect(patched).not.toContain('第二段错译。');

    // Heading preserves `#` level even if caller omits `#`
    const patchedHeading = replaceBlockInZmtMarkdown(patched!, 'b0', {
      id: 'b0',
      type: 'heading',
      level: 2,
      translated: '绪论',
    });
    expect(patchedHeading).toContain('<!-- zt:b0 -->\n## 绪论');

    // Missing anchor returns null
    expect(
      replaceBlockInZmtMarkdown(original, 'missing_id', {
        id: 'missing_id',
        type: 'text',
        translated: '测试',
      })
    ).toBeNull();
  });
});
