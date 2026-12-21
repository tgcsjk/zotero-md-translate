import { describe, expect, it } from 'vitest';
import { matchSelectionToBlock, normalizeText, type ZmtDocumentMeta } from '../src/index.js';

const sampleMeta: ZmtDocumentMeta = {
  version: 1,
  coordSpace: 'norm1000',
  createdAt: '2026-12-21T00:00:00.000Z',
  blocks: [
    {
      id: 'b0',
      page: 0,
      type: 'heading',
      level: 1,
      bbox: [100, 60, 900, 110],
      src: 'Efficient Transformers: A Survey',
    },
    {
      id: 'b1',
      page: 0,
      type: 'text',
      bbox: [60, 200, 470, 420],
      src: 'Self-attention mechanisms require quadratic time and memory complexity with respect to sequence length.',
    },
    {
      id: 'b2',
      page: 0,
      type: 'text',
      bbox: [520, 200, 940, 420],
      src: 'In this paper we review efficient algorithm designs including sparse patterns and low-rank approximations.',
    },
    {
      id: 'b3',
      page: 1,
      type: 'text',
      bbox: [60, 100, 470, 250],
      src: 'See Figure 1 for an overview.',
    },
    {
      id: 'b4',
      page: 1,
      type: 'text',
      bbox: [520, 500, 940, 620],
      src: 'See Figure 1 for an overview.',
    },
    {
      id: 'b5',
      page: 2,
      type: 'equation',
      bbox: [200, 350, 800, 460],
      src: '$$\\mathcal{L} = \\sum_i x_i^2$$',
    },
  ],
};

describe('matcher', () => {
  it('normalizes ligatures and hyphenated line breaks', () => {
    expect(normalizeText('efﬁcient algo-\nrithm deﬂation')).toBe('efficient algorithm deflation');
  });

  it('matches partial substring selection on the same page', () => {
    const res = matchSelectionToBlock(sampleMeta, {
      pageIndex: 0,
      text: 'quadratic time and memory complexity',
    });
    expect(res).not.toBeNull();
    expect(res?.blockId).toBe('b1');
    expect(res?.pageDelta).toBe(0);
  });

  it('handles ligatures and line-break hyphens from PDF.js selection', () => {
    const res = matchSelectionToBlock(sampleMeta, {
      pageIndex: 0,
      text: 'efﬁcient algo-\nrithm designs including sparse',
    });
    expect(res).not.toBeNull();
    expect(res?.blockId).toBe('b2');
  });

  it('breaks ties between duplicate text using bbox overlap', () => {
    const res = matchSelectionToBlock(sampleMeta, {
      pageIndex: 1,
      text: 'See Figure 1 for an overview.',
      rects: [[540, 520, 820, 560]],
    });
    expect(res).not.toBeNull();
    expect(res?.blockId).toBe('b4');
    expect(res?.iouScore).toBeGreaterThan(0.9);
  });

  it('supports pure bbox fallback for equations when text is empty', () => {
    const res = matchSelectionToBlock(sampleMeta, {
      pageIndex: 2,
      text: '',
      rects: [[250, 370, 700, 420]],
    });
    expect(res).not.toBeNull();
    expect(res?.blockId).toBe('b5');
  });

  it('finds blocks across pages when page index is off', () => {
    const res = matchSelectionToBlock(sampleMeta, {
      pageIndex: 4,
      text: 'sparse patterns and low-rank approximations',
    });
    expect(res).not.toBeNull();
    expect(res?.blockId).toBe('b2');
  });
});
