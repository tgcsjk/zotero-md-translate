import { describe, expect, it } from 'vitest';
import {
  hydrateAgentMarkdown, inspectMarkdown, normalizeDoiText, parseZmtMarkdown, redactDiagnostic,
  replaceBlockInZmtMarkdown, replaceMathSpanInBlock, replaceRawFormulaSnippetInBlock,
  restructureDocumentBlocks, scanMarkdownMathSpans, serializeZmtMarkdown,
} from '../src/index.js';

const block = (id: string, src: string) => ({ id, page: 1, src, translated: src, type: 'text' as const });
const note = '\r\n# 手动笔记\r\n20 K\r\n';
const original = serializeZmtMarkdown({}, [block('b1', '前段'), block('b2', '末段')]).replace(/\n/g, '\r\n');
const patch = (md: string, text: string) => replaceBlockInZmtMarkdown(md, 'b2', block('b2', text));

describe('v0.3.3 document boundaries', () => {
  it('keeps trailing notes and index through a last-block repair and Agent hydration', () => {
    const md = original + note;
    expect(parseZmtMarkdown(md).blocks[1]).toMatchObject({ page: 1, src: '末段', translated: '末段' });
    const result = patch(md, '修正')!;
    expect(result).toBe(md.replace('末段', '修正'));
    expect(hydrateAgentMarkdown(result, parseZmtMarkdown(original).meta).markdown).toBe(result);
  });
  it.each(['<!-- zt:b1 -->', '<!-- zt-meta:v1\n{}\n-->', '~~~\ncode'])('rejects reserved or unclosed output %s', text => {
    expect(patch(original, text)).toBeNull();
    expect(() => serializeZmtMarkdown({}, [block('b1', text)])).toThrow();
  });
  it('ignores fenced anchor examples but rejects duplicate and damaged indexes', () => {
    const text = '```md\n<!-- zt:b2 -->\n<!-- zt-meta:v1\n{}\n-->\n```';
    const md = patch(original, text)!;
    expect(inspectMarkdown(md).anchors).toHaveLength(2);
    expect(parseZmtMarkdown(md).blocks[1].translated.replace(/\r/g, '')).toBe(text);
    expect(patch(original.replace('b1', 'b2'), '错')).toBeNull();
    expect(patch(original.replace('"version":1','bad'), '错')).toBeNull();
    expect(patch(original + original, '错')).toBeNull();
  });
  it('retains lightweight page hints and removes keep only on the edited section', () => {
    expect(patch('<!-- zt:b2 p=7 keep -->\nA', 'B')).toBe('<!-- zt:b2 p=7 -->\nB');
  });
});

describe('scientific content integrity', () => {
  it('matches multiline inline formulas without falling back to a nearby equation', () => {
    const md = '错误 $a +\nb$ 接着 $c$ 与 $$c$$';
    expect(scanMarkdownMathSpans(md).map(s => s.tex)).toEqual(['a +\nb','c','c']);
    expect(replaceMathSpanInBlock(md, { mathIndex: 0, kind: 'inline', tex: 'a + b' }, 'x')?.markdown).toBe('错误 $x$ 接着 $c$ 与 $$c$$');
    expect(replaceMathSpanInBlock(md, { mathIndex: 0, kind: 'inline', tex: 'c' }, 'y')).toBeNull();
    expect(replaceMathSpanInBlock(md, { mathIndex: 1, kind: 'block', tex: 'c' }, 'y')).toBeNull();
    expect(replaceMathSpanInBlock('$c$ $c$', { kind: 'inline', tex: 'c' }, 'y')).toBeNull();
  });
  it.each(['at 200 K not $x$.','at 20 T not $x$.','at 20 K $x$.','at 20 K not x.','at 20 K not $x$!'])('rejects a prose or unit change %s', fixed => {
    const md = 'at 20 K not $ x $.';
    expect(replaceRawFormulaSnippetInBlock(md, md, fixed)).toBeNull();
  });
  it('repairs only the marked math and rejects ambiguous repeated snippets', () => {
    const md = '20 K 下 $ x $。';
    expect(replaceRawFormulaSnippetInBlock(md, md, '20 K 下 $x$。')?.markdown).toBe('20 K 下 $x$。');
    expect(replaceRawFormulaSnippetInBlock(md + md, '$ x $', '$x$')).toBeNull();
  });
  it('preserves trailing prose in split PACS and secondary DOI references', () => {
    const md = ['Title', 'DOI: 10.1103/PhysRevB.91.241117', 'PACS numbers:', '74.20.-z, 71.10.Pm. We observe a new phase at 20 K.\n能隙不为零。',
      '已有工作见 https://doi.org/10.1234/other。该结论仍成立。'].map((src,i) => block('b'+i,src));
    const body = restructureDocumentBlocks(md, { firstContentPage: 1 }).blocks.map(b => b.src).join('\n');
    for (const s of ['We observe a new phase at 20 K.', '能隙不为零。', 'https://doi.org/10.1234/other。该结论仍成立。', '71.10.Pm']) expect(body).toContain(s);
    expect(normalizeDoiText('DOI: 10.1016/S1234(99)9876-5。正文')).toBe('DOI: 10.1016/S1234(99)9876-5');
  });
});

it('filters header, URL and echoed credentials while keeping public status information', () => {
  const value = redactDiagnostic('404 Bearer HEADER-FAKE https://name:pass@host.test/doc?sig=SIGNED {"apiKey":"FAKEKEY"} echoed VALUE-123', ['VALUE-123']);
  expect(value).toContain('404');
  expect(value).not.toMatch(/HEADER-FAKE|name:pass|SIGNED|FAKEKEY|VALUE-123/);
});
