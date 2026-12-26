import { describe, expect, it } from 'vitest';
import {
  buildAgentSourcePackage,
  cleanFigureCaptionText,
  hydrateAgentMarkdown,
  mineruContentListToBlocks,
  planTranslation,
  restructureDocumentBlocks,
  sourceIndexFields,
  type BBox,
  type SourceBlock,
} from '../src/index.js';

const block = (id: string, src: string, type: SourceBlock['type'] = 'text', bbox?: BBox, page = 3): SourceBlock =>
  ({ id, page, src, type, ...(bbox ? { bbox } : {}) });

const indexed = (b: SourceBlock) => ({ ...b, ...sourceIndexFields(b) });

describe('figure titles, panel markers and plot annotations', () => {
  it.each([
    ['(c) ', 'FIG. 7.'],
    ['(a2)2\n(a3)\n', 'Figure 12.'],
    ['Ground state (ii)', 'Fig. S4:'],
    ['Excited state(c)\n', 'Extended Data Fig. 3 |'],
    ['实验组（a1）\n', '补充图 2：'],
    ['A\nb)\n[i]\n', 'Scheme 4.'],
  ])('removes a leading fragment %j without touching the caption body', (prefix, head) => {
    const caption = head + ' A comparison of panels (a) and (b).\n(a)\n$E$\n(b) Spectrum in Fig. 2(a).';
    const cleaned = cleanFigureCaptionText(prefix + caption, true);
    expect(cleaned).toBe(caption);
    expect(cleanFigureCaptionText(cleaned, true)).toBe(caption);
  });

  it('matches a displaced first-page panel title to the prefixed caption, restores the byline and preserves source anchors', () => {
    const byline = 'Alex Rossi and Hai-Yu Lee <sup>\\*</sup>';
    const caption = 'FIG. 8. Spectra for (a) the initial and (c) the final state.';
    const blocks = mineruContentListToBlocks([
      { type: 'text', text: 'Ground state (a)', bbox: [550, 421, 685, 439] },
      { type: 'title', text: 'Spectroscopy of molecules', text_level: 1 },
      { type: 'text', text: byline },
      { type: 'text', text: 'Department of Physics, Example University' },
      { type: 'title', text: 'Abstract' },
      { type: 'text', text: 'We measure the signal in Fig. 8(a).' },
      { type: 'image', img_caption: ['Excited state(c)', caption], bbox: [530, 541, 910, 690] },
    ].map((item) => ({ ...item, page_idx: 1 })));
    const plan = planTranslation(blocks);
    expect(plan.visible.map((b) => b.id)).toEqual(['b1', 'b2', 'b3', 'b4', 'b5', 'b6']);
    expect(plan.preserved.has(blocks[2])).toBe(true);
    expect(plan.pending.map((b) => b.src)).toEqual([blocks[1].src, 'Abstract', blocks[5].src, caption]);
    const pkg = buildAgentSourcePackage(blocks);
    expect(pkg.sourceMarkdown).toContain('<!-- zt:b2 keep -->\n' + byline);
    expect(pkg.inferredTitle).toBe(blocks[1].src);
    expect(pkg.meta.blocks).toEqual(plan.visible);
    const restored = hydrateAgentMarkdown(pkg.sourceMarkdown, pkg.meta);
    expect(restored.markdown).toContain('<!-- zt-meta:v1');
    expect(restored.doc.blocks.at(-1)).toMatchObject({ id: 'b6', page: 1, bbox: [530, 541, 910, 690], src: caption });
    expect(planTranslation(plan.visible).visible).toEqual(plan.visible);
    expect(planTranslation(blocks, false).visible).toEqual(blocks);
    const raw = buildAgentSourcePackage(blocks, { filterNonContent: false });
    expect(raw.meta.blocks).toEqual(blocks.map(indexed));
    expect(raw.sourceMarkdown).toContain(blocks[6].src);
  });

  it('clears repeated co-linear plot labels and joins the split sentence over two column floats', () => {
    const start = block('start', 'Both thermal and optical', 'text', [75, 341, 475, 395]);
    const figure = block('figure', 'FIG. 9. (a) Spectrum. (b) Emission.', 'figure_caption', [82, 555, 480, 680]);
    const table = block('table', 'Table I. Intensities.\n\n<table><tr><td>2</td></tr></table>', 'table',
      [520, 70, 915, 302]);
    const input = [
      block('section', 'Introduction', 'heading'),
      start,
      block('a', '(a)', 'text', [96, 408, 117, 423]),
      block('label-a', '$$\nI_{x}=1\n$$', 'equation', [125, 408, 236, 423]),
      block('b', 'b)', 'other', [280, 407, 303, 420]),
      block('label-b', '$$\nI_{y}=2\n$$', 'equation', [331, 406, 450, 422]),
      figure, table,
      block('end', 'signals are seen in Fig. 9(b).', 'text', [520, 320, 920, 364]),
    ];
    const res = restructureDocumentBlocks(input, { firstContentPage: 3 });
    expect(res.droppedCaptionNoise).toBe(4);
    expect(res.mergedParagraphs).toBe(1);
    expect(res.blocks).toEqual([
      input[0],
      { ...start, src: 'Both thermal and optical signals are seen in Fig. 9(b).' },
      figure, table,
    ]);
    expect(restructureDocumentBlocks(res.blocks, { firstContentPage: 3 }).blocks).toEqual(res.blocks);
    const pkg = buildAgentSourcePackage(input);
    expect(pkg.meta.blocks).toEqual(planTranslation(input).visible.map(indexed));
    expect(pkg.sourceMarkdown).toContain(table.src);
  });

  it('cleans consecutive orphan markers across block types, including an OCR tick, in a single column', () => {
    const markers = [
      block('one', '(a2)2', 'figure_caption'),
      block('two', '(a3)', 'figure_caption'),
      block('three', 'A'),
      block('four', 'b)', 'other'),
      block('five', '$$\n(c1)\n$$', 'equation'),
      block('six', '(i)'),
    ];
    const caption = block('caption', 'Figure 3. Panel descriptions. (a2) Here are the results.', 'figure_caption');
    const res = restructureDocumentBlocks([...markers, caption], { firstContentPage: 3 });
    expect(res.blocks).toEqual([caption]);
    expect(res.droppedCaptionNoise).toBe(markers.length);
    const separated = [block('a', '(a)'), block('ticks', '8\n7', 'figure_caption'), block('b', '(b)'), caption];
    const planned = planTranslation(separated).visible;
    expect(planned).toEqual([caption]);
    expect(planTranslation(planned).visible).toEqual(planned);
  });

  it('accepts plain-text caption anchors and a marker glued to the next caption as evidence', () => {
    const first = block('fig', '图 2：样品制备与表征。(a) 光谱。(b) 谱线。');
    const second = block('fig2', '(d) Figure 5. Four panels.', 'figure_caption');
    const raw = [
      block('a', '(a)'), block('b', '(b)'), first,
      block('c', '(c)'), second,
    ];
    expect(planTranslation(raw).visible).toEqual([first, { ...second, src: 'Figure 5. Four panels.' }]);
    expect(cleanFigureCaptionText('(b) Fig. 3 shows the second sample.', true))
      .toBe('(b) Fig. 3 shows the second sample.');
  });

  it.each(['text', 'other'] as const)('strips a glued marker in %s only with independent evidence', (type) => {
    const caption = block('fig', '(c) FIG. 5. A plot of the response.', type, [100, 490, 855, 602]);
    const marker = block('first', '(a)', 'text', [180, 333, 203, 347]);
    const outside = block('other', '(d)', 'text', [903, 330, 927, 347]);
    expect(planTranslation([marker, caption]).visible).toEqual([{ ...caption, src: 'FIG. 5. A plot of the response.' }]);
    expect(planTranslation([outside, caption]).visible).toEqual([outside, caption]);
    expect(planTranslation([caption]).visible).toEqual([caption]);
    const ordinary = { ...caption, src: '(c) Fig. 5 shows a second measurement.' };
    expect(planTranslation([marker, ordinary]).visible).toEqual([marker, ordinary]);
  });

  it('preserves a subpanel label split from its caption explanation by a line or a block boundary', () => {
    const rest = '(a)\nMeasured spectrum. (b) Calculated spectrum.';
    expect(cleanFigureCaptionText(rest, true)).toBe(rest);
    const heading = block('head', 'Figure 12. Spectra.', 'figure_caption');
    const continuation = block('cont', rest, 'figure_caption');
    const split = [
      heading,
      block('marker', '(a)', 'figure_caption'),
      block('body', 'Measured spectrum. (b) Calculated spectrum.', 'figure_caption'),
    ];
    const merged = planTranslation([heading, continuation]).visible;
    expect(merged).toEqual([{ ...heading, src: heading.src + ' ' + rest }]);
    expect(planTranslation(merged).visible).toEqual(merged);
    expect(planTranslation(split).visible).toEqual([{ ...heading, src: heading.src + ' ' + rest.replace('\n', ' ') }]);
  });

  it('does not discard vertical enumerations of derivations next to an unrelated figure', () => {
    const input = [
      block('a', '(a)', 'text', [100, 120, 118, 136]),
      block('eq-a', '$$F=ma$$', 'equation', [122, 120, 213, 136]),
      block('b', '(b)', 'text', [100, 160, 118, 176]),
      block('eq-b', '$$E=mc^2$$', 'equation', [122, 160, 229, 176]),
      block('caption', 'Fig. 3. (a) Side view. (b) Top view.', 'figure_caption', [90, 320, 470, 423]),
    ];
    expect(planTranslation(input).visible).toEqual(input);
    const noCoordinates = input.map(({ bbox, ...b }) => b);
    expect(planTranslation(noCoordinates).visible).toEqual(noCoordinates);
  });

  describe('a caption box that describes only one tile of a multi-panel figure', () => {
    const annotations = [
      block('left', '(i)', 'text', [105, 354, 125, 369]),
      block('left-note', '$$\nR_{1}=f(A_{1})\n$$', 'equation', [137, 355, 248, 370]),
      block('right', '(ii)', 'other', [293, 353, 311, 368]),
      block('right-note', '$$\nR_{2}=g(B_{2})\n$$', 'equation', [332, 353, 462, 370]),
    ];
    const caption = block('plot', 'Fig. 6. Modes (i),(iii) for film and (ii),(iv) for bulk.',
      'figure_caption', [296, 525, 489, 642]);

    it.each([
      [296, 525, 489, 642], [90, 525, 280, 642],
    ] as BBox[])('uses the paired row if the measured box starts at x=%i', (x0, y0, x1, y1) => {
      const fig = { ...caption, bbox: [x0, y0, x1, y1] as BBox };
      const result = planTranslation([...annotations, fig]).visible;
      expect(result).toEqual([fig]);
      expect(planTranslation(result).visible).toEqual(result);
    });

    it('keeps the row if one marker has more than one candidate formula', () => {
      const extra = block('unknown', '$$q$$', 'equation', [314, 353, 327, 369]);
      const input = [...annotations.slice(0, 3), extra, annotations[3], caption];
      expect(planTranslation(input).visible).toEqual(input);
    });

    it('keeps a formula that runs past the adjacent panel into another column', () => {
      const leftTile = { ...caption, bbox: [90, 525, 280, 642] as BBox };
      const overflow = block('overflow', '$$g(x)=p+q+r+s$$', 'equation', [332, 353, 565, 370]);
      const input = [...annotations.slice(0, 3), overflow, leftTile];
      expect(planTranslation(input).visible).toEqual(input);
    });

    it('does not infer a second panel across columns or without matching caption labels', () => {
      const otherColumn = [
        block('far', '(i)', 'text', [725, 354, 745, 369]),
        block('far-eq', '$$G=0$$', 'equation', [749, 355, 888, 370]),
      ];
      for (const input of [
        [...otherColumn, ...annotations.slice(2), caption],
        [...annotations, { ...caption, src: 'Fig. 6. Modes (ii) and (iii).' }],
        [...annotations.slice(2), caption],
        [annotations[0], { ...annotations[1], src: '$$R_1=0\\tag{5}$$' }, ...annotations.slice(2), caption],
        [annotations[0], { ...annotations[1], bbox: undefined }, ...annotations.slice(2), caption],
      ]) {
        expect(planTranslation(input).visible).toEqual(input);
      }
    });
  });

  it('preserves prose, inline references, lists, titles, TOC entries, table captions and bibliographic text', () => {
    const blocks: SourceBlock[] = [
      block('h', 'Introduction', 'heading'),
      block('i', 'Fig. 1(a) shows the initial signal.'),
      block('ii', '图 3(c) 是测量结果。'),
      block('iii', 'See Fig. 1(a) and (b).'),
      block('iv', '(a) First premise.'),
      block('v', 'b) Second premise.'),
      block('vi', '(i) Figure 4 shows a third result.'),
      block('vii', '(b) Table II. More results.', 'figure_caption'),
      block('short', 'Response (a)', 'heading', [91, 235, 340, 255]),
      block('list', '(a)', 'list'),
      { ...block('toc', '(b)', 'other'), role: 'toc' },
      { ...block('bib', '(i)', 'figure_caption'), role: 'reference' },
      block('intro', 'A', 'heading'),
      block('plot', 'Fig. 5. Different panels.', 'figure_caption', [80, 430, 930, 530]),
      block('refhead', 'References', 'heading'),
      block('key1', '(a)'),
      block('key2', '(b)'),
      block('ed', 'Extended Data Fig. 6 | (a) and (b).', 'figure_caption'),
    ];
    expect(planTranslation(blocks).visible).toEqual(blocks);
  });

  it('retains numbered or unpaired display math, standalone items, and labels on a different page or column', () => {
    const figure = block('plot', 'Fig. 5. Different panels.', 'figure_caption', [80, 410, 490, 520]);
    const fragments = [
      block('p1', '(a)', 'text', [80, 190, 108, 210], 2),
      block('p2', '(b)', 'text', [280, 190, 308, 210], 2),
      block('item', '(a)', 'text', [88, 218, 111, 231]),
      block('math', '$$E=mc^2$$', 'equation', [122, 218, 228, 230]),
      block('numbered', '$$P=mv\\tag{7}$$', 'equation', [250, 220, 388, 235]),
      block('other-a', '(a)', 'text', [570, 295, 589, 312]),
      block('other-b', '(b)', 'text', [770, 295, 789, 312]),
    ];
    expect(planTranslation([...fragments, figure]).visible).toEqual([...fragments, figure]);
    const unboxed = [
      block('label', '(i)'),
      block('eq', '$$\nF=ma\n$$', 'equation'),
      figure,
    ];
    expect(planTranslation(unboxed).visible).toEqual(unboxed);
  });

  it('keeps a table barrier without geometric evidence for two distinct column floats', () => {
    const blocks = [
      block('section', 'Introduction', 'heading'),
      block('before', 'The coefficients of', 'text', [70, 130, 910, 200]),
      block('fig', 'Fig. 1. Measured spectra.', 'figure_caption', [70, 230, 910, 280]),
      block('tab', 'Table I. Results.', 'table', [70, 300, 910, 390]),
      block('after', 'order two in the expansion.', 'text', [70, 411, 910, 470]),
    ];
    expect(planTranslation(blocks).visible).toEqual(blocks);
  });
});
