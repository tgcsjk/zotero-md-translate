import { describe, expect, it } from 'vitest';
import {
  buildHeadingCandidates,
  matchTocEntriesToHeadings,
  stripTocPageSuffix,
  type TranslatedBlock,
} from '../src/index.js';

const blk = (
  id: string,
  type: TranslatedBlock['type'],
  translated: string,
  level?: number,
  role?: TranslatedBlock['role']
): TranslatedBlock => ({ id, page: 0, type, level, role, src: translated, translated });

describe('tocMatcher', () => {
  it('strips unified and raw page suffixes before matching', () => {
    expect(stripTocPageSuffix('1.1 研究背景 (p. 3)')).toBe('1.1 研究背景');
    expect(stripTocPageSuffix('II. 理论模型（p. 12）')).toBe('II. 理论模型');
    expect(stripTocPageSuffix('三、实验结果 (第 25 页)')).toBe('三、实验结果');
    expect(stripTocPageSuffix('IV. Outlook ...... 40')).toBe('IV. Outlook');
  });

  it('distinguishes duplicate APS subsection letters (II.A vs III.A) and matches bilingual aliases', () => {
    const blocks: TranslatedBlock[] = [
      blk('toc_h', 'heading', '目录', 2),
      blk(
        'toc_l',
        'list',
        '- I. 引言 (p. 1)\n- II. 理论模型 (p. 3)\n  - A. 平带几何 (p. 4)\n- III. 实验结果 (p. 8)\n  - A. 量子输运 (p. 9)\n- 参考文献 (p. 20)',
        undefined,
        'toc'
      ),
      blk('h_i', 'heading', 'I. 引言', 2),
      blk('h_ii', 'heading', 'II. 理论模型', 2),
      blk('h_ii_a', 'heading', 'A. 平带几何', 3),
      blk('h_iii', 'heading', 'III. 实验结果', 2),
      blk('h_iii_a', 'heading', 'A. 量子输运', 3),
      blk('h_refs', 'heading', 'References', 2),
    ];

    const candidates = buildHeadingCandidates(blocks, 2);
    const matched = matchTocEntriesToHeadings(
      [
        { text: 'I. 引言 (p. 1)', depth: 0 },
        { text: 'II. 理论模型 (p. 3)', depth: 0 },
        { text: 'A. 平带几何 (p. 4)', depth: 1 },
        { text: 'III. 实验结果 (p. 8)', depth: 0 },
        { text: 'A. 量子输运 (p. 9)', depth: 1 },
        { text: '参考文献 (p. 20)', depth: 0 },
        { text: 'VII. Completely Unrelated Entry (p. 99)', depth: 0 },
      ],
      candidates
    );

    expect(matched).toEqual(['h_i', 'h_ii', 'h_ii_a', 'h_iii', 'h_iii_a', 'h_refs', null]);
  });

  it('matches math-containing headings and decimal numbering cleanly', () => {
    const blocks: TranslatedBlock[] = [
      blk('toc', 'list', '- 1.1 $d$-wave symmetry (p. 3)\n- 2.1 Conclusions (p. 10)', undefined, 'toc'),
      blk('h1', 'heading', '1.1 $d$-wave symmetry', 3),
      blk('h2', 'heading', '2.1 结论', 3),
    ];
    const candidates = buildHeadingCandidates(blocks, 1);
    const matched = matchTocEntriesToHeadings(
      [
        { text: '1.1 $d$-wave symmetry (p. 3)', depth: 1 },
        { text: '2.1 结论 (p. 10)', depth: 1 },
      ],
      candidates
    );
    expect(matched).toEqual(['h1', 'h2']);
  });
});
