import { describe, expect, it } from 'vitest';
import {
  looksLikeBrokenLatexSnippet,
  replaceMathSpanInBlock,
  replaceRawFormulaSnippetInBlock,
  sanitizeRepairedTex,
  scanMarkdownMathSpans,
} from '../src/index.js';

describe('mathPatch', () => {
  it('scans inline, single-line block, and multi-line block math while skipping code spans and fences', () => {
    const md = [
      '考虑 `$ignored$` 以及真实行内公式 $a + b$ 和逃逸 \\$100。',
      '```latex',
      '$$\\alpha + \\beta$$',
      '```',
      '$$',
      'E = mc^2',
      '$$',
      '以及单行块 $$x_1 = \\Vec{k}$$ 与重复 $a + b$。',
    ].join('\n');

    const spans = scanMarkdownMathSpans(md);
    expect(spans.map((s) => [s.index, s.kind, s.delimiter, s.tex])).toEqual([
      [0, 'inline', '$', 'a + b'],
      [1, 'block', '$$', 'E = mc^2'],
      [2, 'block', '$$', 'x_1 = \\Vec{k}'],
      [3, 'inline', '$', 'a + b'],
    ]);
  });

  it('sanitizes accidental delimiters and code fences from model output', () => {
    expect(sanitizeRepairedTex('```latex\n$$\\vec{k}$$\n```', 'inline')).toBe('\\vec{k}');
    expect(sanitizeRepairedTex('$\\frac{a}{b}$', 'inline')).toBe('\\frac{a}{b}');
    expect(sanitizeRepairedTex('\\[\\begin{aligned}\na &= b\n\\end{aligned}\\]', 'block')).toBe(
      '\\begin{aligned}\na &= b\n\\end{aligned}'
    );
    expect(sanitizeRepairedTex('$a + b$\n', 'inline')).toBe('a + b');
  });

  it('replaces the exact duplicate formula by mathIndex without altering surrounding prose', () => {
    const md = '前文 $\\Vec{k}$ 中间<sup>1</sup>以及第二个 $\\Vec{k}$ 后文。';
    const res = replaceMathSpanInBlock(
      md,
      { mathIndex: 1, kind: 'inline', tex: '\\Vec{k}' },
      '\\vec{k}'
    );
    expect(res).not.toBeNull();
    expect(res!.markdown).toBe('前文 $\\Vec{k}$ 中间<sup>1</sup>以及第二个 $\\vec{k}$ 后文。');
  });

  it('preserves multi-line block delimiters when patching display equations', () => {
    const md = '公式如下：\n$$\nH = \\sum_i c_i \\tag{1}\\tag{1}\n$$\n完毕。';
    const res = replaceMathSpanInBlock(
      md,
      { mathIndex: 0, kind: 'block', tex: 'H = \\sum_i c_i \\tag{1}\\tag{1}' },
      'H = \\sum_i c_i \\tag{1}'
    );
    expect(res).not.toBeNull();
    expect(res!.markdown).toBe('公式如下：\n$$\nH = \\sum_i c_i \\tag{1}\n$$\n完毕。');
  });

  it('detects likely broken raw LaTeX snippets and enforces prose invariance on replacement', () => {
    expect(looksLikeBrokenLatexSnippet('能量为 $ E = mc^2 $ 单位')).toBe(true);
    expect(looksLikeBrokenLatexSnippet('动量 \\frac{p}{m} 定义')).toBe(true);
    expect(looksLikeBrokenLatexSnippet('普通的中文句子没有任何公式')).toBe(false);

    const md = '第一处 $ x $ 与第二处 $ x $ 之间。';
    const ok = replaceRawFormulaSnippetInBlock(md, '$ x $', '$x$', {
      before: '第二处 ',
      after: ' 之间。',
    });
    expect(ok).not.toBeNull();
    expect(ok!.markdown).toBe('第一处 $ x $ 与第二处 $x$ 之间。');

    // Reject if the model rewrote CJK prose outside math
    const vetoed = replaceRawFormulaSnippetInBlock(
      '保留这段中文 $ x $ 结尾',
      '保留这段中文 $ x $ 结尾',
      '改写这段中文 $x$ 结尾'
    );
    expect(vetoed).toBeNull();
  });
});
