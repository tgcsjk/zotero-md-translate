import { describe, expect, it } from 'vitest';
import {
  buildAgentSourcePackage,
  hydrateAgentMarkdown,
  renderAgentPrompt,
  type SourceBlock,
} from '../src/index.js';

const blk = (
  id: string,
  page: number,
  src: string,
  type: SourceBlock['type'] = 'text',
  extras: Partial<SourceBlock> = {}
): SourceBlock => ({ id, page, type, src, ...extras });

describe('agent prompt package and lossless hydration', () => {
  it('builds a clean source.md skipping IOP cover page while keeping zero-offset physical pages in meta', () => {
    const blocks: SourceBlock[] = [
      blk('b0', 0, 'Quantum Transport', 'heading', { level: 1 }),
      blk('b1', 0, 'This content was downloaded from IP address 203.0.113.10'),
      blk('b2', 0, 'You may also like'),
      blk('b3', 0, 'View the article online for updates and enhancements.'),
      blk('b4', 1, 'Quantum Transport', 'heading', { level: 1, bbox: [100, 90, 900, 140] }),
      blk('b5', 1, 'Alice Smith¹, Bob Lee²', 'text', { bbox: [100, 150, 600, 180] }),
      blk('b6', 1, 'Department of Physics, Example University', 'text', { bbox: [100, 185, 700, 210] }),
      blk('b7', 1, '$$E = mc^2$$', 'equation', { bbox: [200, 250, 800, 310] }),
      blk('b8', 1, 'We study layered materials.', 'text', { bbox: [100, 330, 900, 390] }),
    ];

    const pkg = buildAgentSourcePackage(blocks, {
      sourceFile: 'iop.pdf',
      parser: 'mineru-cloud-v4',
      targetLang: '简体中文',
      filterCoverPage: true,
      filterNonContent: true,
    });

    expect(pkg.skippedCoverPages).toHaveLength(1);
    expect(pkg.sourceMarkdown).not.toContain('IP address');
    expect(pkg.sourceMarkdown).not.toContain('You may also like');
    expect(pkg.sourceMarkdown).toContain('<!-- zt:b4 -->\n# Quantum Transport');
    expect(pkg.sourceMarkdown).toContain('<!-- zt:b5 keep -->\nAlice Smith¹, Bob Lee²');
    expect(pkg.sourceMarkdown).toContain('<!-- zt:b7 keep -->\n$$E = mc^2$$');
    expect(pkg.sourceMarkdown).toContain('<!-- zt:b8 -->\nWe study layered materials.');
    // source.md must stay clean without bbox JSON noise
    expect(pkg.sourceMarkdown).not.toContain('bbox');
    // meta.json preserves exact physical page=1 and bbox!
    expect(pkg.meta.blocks[0]).toMatchObject({ id: 'b4', page: 1, bbox: [100, 90, 900, 140] });
    expect(pkg.meta.blocks.every((b) => b.page === 1)).toBe(true);
  });

  it('renders default and custom prompt templates cleanly', () => {
    const defaultPrompt = renderAgentPrompt({
      sourcePath: 'C:\\zmt\\source.md',
      outputPath: 'D:\\Papers\\paper.zh.md',
      metaPath: 'C:\\zmt\\meta.json',
      targetLang: '简体中文',
      title: 'Sample Paper',
      journal: 'Nature',
      customPrompt: '术语首次出现保留英文。',
      blockCount: 42,
      skippedCoverPages: [{ page: 0, ruleId: 'iopscience', publisher: 'IOPscience', matchedSignals: [] }],
    });
    expect(defaultPrompt).toContain('C:\\zmt\\source.md');
    expect(defaultPrompt).toContain('D:\\Papers\\paper.zh.md');
    expect(defaultPrompt).toContain('术语首次出现保留英文。');
    expect(defaultPrompt).toContain('IOPscience');
    expect(defaultPrompt).toContain('无需手写文末的');

    const custom = renderAgentPrompt(
      {
        sourcePath: '/tmp/s.md',
        outputPath: '/tmp/o.zh.md',
        targetLang: '日本語',
        blockCount: 10,
      },
      'SRC={{sourcePath}} OUT={{outputPath}} LANG={{targetLang}} N={{blockCount}}'
    );
    expect(custom).toBe('SRC=/tmp/s.md OUT=/tmp/o.zh.md LANG=日本語 N=10');
  });

  it('hydrates bare anchored Agent output with meta.json for paragraph-level jumping', () => {
    const blocks: SourceBlock[] = [
      blk('b4', 1, 'Quantum Transport', 'heading', { level: 1, bbox: [100, 90, 900, 140] }),
      blk('b5', 1, 'Alice Smith', 'text', { role: 'author', bbox: [100, 150, 400, 180] }),
      blk('b6', 2, 'We study layered materials.', 'text', { bbox: [100, 200, 900, 280] }),
    ];
    const pkg = buildAgentSourcePackage(blocks, { parser: 'mineru-cloud-v4' });

    const agentOutput = [
      '<!-- zmt-source:v1 | title: Quantum Transport -->',
      '',
      '<!-- zt:b4 -->',
      '# 量子输运',
      '',
      '<!-- zt:b5 keep -->',
      'Alice Smith',
      '',
      '<!-- zt:b6 -->',
      '我们研究层状材料。',
    ].join('\n');

    const hydrated = hydrateAgentMarkdown(agentOutput, pkg.meta);
    expect(hydrated.hydrated).toBe(true);
    expect(hydrated.matchedBlocks).toBe(3);
    expect(hydrated.markdown).toContain('<!-- zt-meta:v1');
    expect(hydrated.doc.blocks[0]).toMatchObject({ id: 'b4', page: 1, bbox: [100, 90, 900, 140], translated: '# 量子输运' });
    expect(hydrated.doc.blocks[2]).toMatchObject({ id: 'b6', page: 2, bbox: [100, 200, 900, 280], translated: '我们研究层状材料。' });

    // Already contains zt-meta:v1 -> pass through untouched
    const again = hydrateAgentMarkdown(hydrated.markdown, pkg.meta);
    expect(again.hydrated).toBe(false);

    // No anchors at all -> graceful plain markdown fallback
    const plain = hydrateAgentMarkdown('# 标题\n\n纯文本译文', pkg.meta);
    expect(plain.hydrated).toBe(false);
    expect(plain.doc.blocks.length).toBeGreaterThanOrEqual(1);
  });
});
