import { describe, expect, it } from 'vitest';
import {
  matchTextToPageSpans,
  norm1000ToPdfRect,
  parseZmtMarkdown,
  pdfJsRectToNorm1000,
  type PageSpanItem,
} from '../src/index.js';

describe('locator math and lightweight anchors', () => {
  it('round-trips norm1000 <-> PDF rects for Letter, A4, and non-zero CropBox origins', () => {
    // Letter (612 x 792)
    const letterRect: [number, number, number, number] = [72, 500, 300, 620];
    const letterNorm = pdfJsRectToNorm1000(letterRect, 612, 792);
    const backLetter = norm1000ToPdfRect(letterNorm, [0, 0, 612, 792]);
    for (let i = 0; i < 4; i++) {
      expect(Math.abs(backLetter[i] - letterRect[i])).toBeLessThanOrEqual(1);
    }

    // A4 with CropBox offset [18, 24, 613, 866] (width 595, height 842)
    const backA4 = norm1000ToPdfRect([100, 200, 900, 400], [18, 24, 613, 866]);
    expect(backA4[0]).toBeCloseTo(18 + 0.1 * 595, 3);
    expect(backA4[2]).toBeCloseTo(18 + 0.9 * 595, 3);
    expect(backA4[1]).toBeCloseTo(24 + 0.6 * 842, 3);
    expect(backA4[3]).toBeCloseTo(24 + 0.8 * 842, 3);
  });

  it('matches source paragraph text to PDF.js spans and computes union bbox', () => {
    const spans: PageSpanItem[] = [
      { text: '1. Introduction', bbox: [80, 100, 260, 120] },
      { text: 'We propose a novel', bbox: [80, 140, 280, 160] },
      { text: 'adaptive routing algorithm', bbox: [285, 140, 470, 160] },
      { text: 'for scalable neural inference.', bbox: [80, 165, 340, 185] },
      { text: 'Unrelated right column text here.', bbox: [530, 140, 920, 160] },
    ];
    const hit = matchTextToPageSpans(
      'We propose a novel adaptive routing algorithm for scalable neural inference.',
      spans
    );
    expect(hit).not.toBeNull();
    expect(hit!.score).toBeGreaterThan(0.9);
    expect(hit!.bbox).toEqual([80, 140, 470, 185]);

    expect(matchTextToPageSpans('Completely missing text xyz123', spans)).toBeNull();
  });

  it('supports lightweight optional page hints in standalone external-Agent Markdown', () => {
    const md = [
      '<!-- zt:b0 p=2 -->',
      '# 论文标题',
      '',
      '<!-- zt:b1 p=3 -->',
      '第三页的正文段落。',
      '',
      '<!-- zt:b2 -->',
      '没有页码提示的段落。',
    ].join('\n');
    const doc = parseZmtMarkdown(md);
    expect(doc.blocks).toHaveLength(3);
    expect(doc.blocks[0]).toMatchObject({ id: 'b0', page: 1, type: 'heading', level: 1 });
    expect(doc.blocks[1]).toMatchObject({ id: 'b1', page: 2, type: 'text' });
    expect(doc.blocks[2]).toMatchObject({ id: 'b2', page: 0, type: 'text' });
  });
});
