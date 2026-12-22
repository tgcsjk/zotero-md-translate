import { describe, expect, it } from 'vitest';
import {
  mergeCrossPageText,
  normalizeDoiText,
  normalizePacsText,
  parseTocEntries,
  restructureDocumentBlocks,
  type SourceBlock,
} from '../src/index.js';
import { planTranslation } from '../src/translator/paperContent.js';

const blk = (
  id: string,
  page: number,
  src: string,
  type: SourceBlock['type'] = 'text',
  extras: Partial<SourceBlock> = {}
): SourceBlock => ({ id, page, type, src, ...extras });

describe('metadata normalization helpers', () => {
  it('normalizes DOI and PACS text cleanly', () => {
    expect(normalizeDoiText('DOI: 10.1103/ PhysRevLett.120.017702.')).toBe(
      'DOI: 10.1103/PhysRevLett.120.017702'
    );
    expect(normalizeDoiText('https://dx.doi.org/10.1038/s41586-024-00001-x,')).toBe(
      'DOI: 10.1038/s41586-024-00001-x'
    );
    expect(normalizePacsText('PACS numbers: 74. 20. -z, 71.10.Pm; 03.65.Vf.')).toBe(
      'PACS numbers: 74.20.-z, 71.10.Pm, 03.65.Vf'
    );
    expect(normalizePacsText('74.20.Rp, 74.70.Dd')).toBe(
      'PACS numbers: 74.20.Rp, 74.70.Dd'
    );
  });

  it('merges hyphenated splits, preserves compound prefixes, and joins CJK cleanly', () => {
    expect(mergeCrossPageText('perturba-', 'tion theory')).toBe('perturbation theory');
    expect(mergeCrossPageText('perturba\u00AD', 'tion theory')).toBe('perturbation theory');
    expect(mergeCrossPageText('self-', 'consistent field')).toBe('self-consistent field');
    expect(mergeCrossPageText('flat-', 'band superconductivity')).toBe('flat-band superconductivity');
    expect(mergeCrossPageText('我们研究量子', '反常霍尔效应。')).toBe('我们研究量子反常霍尔效应。');
    expect(mergeCrossPageText('we obtain', ', finally, convergence.')).toBe('we obtain, finally, convergence.');
  });
});

describe('cross-page paragraph merging & footnote stripping', () => {
  it('merges cross-page paragraphs, strips mid-paragraph email footnotes, and keeps starting bbox/page', () => {
    const blocks: SourceBlock[] = [
      blk('t', 0, 'Flat-Band Superconductivity', 'heading', { level: 1, bbox: [100, 80, 900, 120] }),
      blk('a', 0, 'Alice Smith*, Bob Lee', 'text', { role: 'author', bbox: [100, 130, 600, 160] }),
      blk('aff', 0, 'Department of Physics, Example University', 'text', { role: 'affiliation', bbox: [100, 165, 700, 195] }),
      blk('abs_h', 0, 'Abstract', 'heading', { level: 2, bbox: [100, 210, 300, 240] }),
      blk('abs_b', 0, 'We study geometric superfluid weight in flat bands.', 'text', { bbox: [100, 250, 900, 310] }),
      blk('intro', 0, '1. Introduction', 'heading', { level: 2, bbox: [100, 340, 400, 370] }),
      blk('p1a', 0, 'The quantum metric plays a crucial role in the perturba-', 'text', { bbox: [80, 820, 480, 900] }),
      blk('email', 0, '*Electronic address: alice@example.edu', 'footnote', { bbox: [80, 910, 460, 945] }),
      blk('fig1', 1, 'FIG. 1. Phase diagram of the flat-band lattice model.', 'figure_caption', { bbox: [100, 80, 900, 150] }),
      blk('p1b', 1, 'tive expansion of the free energy and stabilizes superconductivity.', 'text', { bbox: [80, 180, 480, 260] }),
      blk('p2', 1, 'Next we turn to the finite-temperature transition.', 'text', { bbox: [80, 280, 480, 340] }),
    ];

    const plan = planTranslation(blocks);
    const merged = plan.visible.find((b) => b.id === 'p1a');
    expect(merged).toBeDefined();
    expect(merged?.page).toBe(0);
    expect(merged?.bbox).toEqual([80, 820, 480, 900]);
    expect(merged?.src).toBe(
      'The quantum metric plays a crucial role in the perturbation expansion of the free energy and stabilizes superconductivity.'.replace(
        'perturbation expansion',
        'perturbative expansion'
      )
    );
    // Floating figure caption is preserved right after merged paragraph
    const p1Idx = plan.visible.findIndex((b) => b.id === 'p1a');
    const figIdx = plan.visible.findIndex((b) => b.id === 'fig1');
    expect(figIdx).toBe(p1Idx + 1);

    // Author email moved after affiliation and before Abstract, and marked preserved
    const affIdx = plan.visible.findIndex((b) => b.id === 'aff');
    const emailIdx = plan.visible.findIndex((b) => b.src.includes('alice@example.edu'));
    const absIdx = plan.visible.findIndex((b) => b.id === 'abs_h');
    expect(emailIdx).toBeGreaterThan(affIdx);
    expect(emailIdx).toBeLessThan(absIdx);
    expect(plan.preserved.has(plan.visible[emailIdx])).toBe(true);
    expect(plan.pending.some((b) => b.src.includes('alice@example.edu'))).toBe(false);
  });

  it('merges Chinese cross-page paragraphs without inserting extra spaces', () => {
    const blocks: SourceBlock[] = [
      blk('h', 0, '引言', 'heading', { level: 2 }),
      blk('c1', 0, '在二维莫尔超晶格体系中，平带的量子几何性质对超导', 'text'),
      blk('c2', 1, '配对稳定性具有决定性作用。', 'text'),
      blk('c3', 1, '本文进一步讨论了有限温度下的相变行为。', 'text'),
    ];
    const res = restructureDocumentBlocks(blocks, { firstContentPage: 0 });
    expect(res.mergedParagraphs).toBe(1);
    expect(res.blocks[1].src).toBe('在二维莫尔超晶格体系中，平带的量子几何性质对超导配对稳定性具有决定性作用。');
    expect(res.blocks[2].src).toBe('本文进一步讨论了有限温度下的相变行为。');
  });

  it('never merges distinct complete sentences or synthetic Paragraph i blocks', () => {
    const blocks: SourceBlock[] = [
      blk('b0', 0, 'Paragraph 0. ' + 'Word '.repeat(15).trim(), 'text', { bbox: [90, 110, 500, 205] }),
      blk('b1', 1, 'Paragraph 1. ' + 'Word '.repeat(15).trim(), 'text', { bbox: [90, 110, 500, 205] }),
    ];
    const res = restructureDocumentBlocks(blocks, { firstContentPage: 0 });
    expect(res.mergedParagraphs).toBe(0);
    expect(res.blocks).toHaveLength(2);
  });

  it.each(['figure_caption', 'text'] as const)(
    'merges PRB cross-page paragraph across floating FIG. 1. (%s) when continuation starts capitalized',
    (captionType) => {
      const blocks: SourceBlock[] = [
        blk('t', 0, 'Solving the fermion sign problem', 'heading', { level: 1, bbox: [100, 80, 900, 120] }),
        blk(
          'p1a',
          0,
          'Majorana quantum Monte Carlo. To explicitly illustrate how MQMC could solve the fermion sign problem in a class of spinless fermion models, we consider the following general',
          'text',
          { bbox: [520, 740, 920, 850] }
        ),
        blk(
          'fig1',
          1,
          'FIG. 1. (Color online) The schematic quantum phase diagram of the t-V1-V2 spinless fermion model.',
          captionType,
          { bbox: [80, 380, 480, 520] }
        ),
        blk('p1b', 1, 'Hamiltonian of spinless fermions,', 'text', { bbox: [80, 550, 420, 580] }),
        blk('eq1', 1, '$$H = H_0 + H_{\\mathrm{int}},$$', 'equation', { bbox: [100, 600, 460, 640] }),
      ];

      const plan = planTranslation(blocks);
      const merged = plan.visible.find((b) => b.id === 'p1a');
      expect(merged?.page).toBe(0);
      expect(merged?.bbox).toEqual([520, 740, 920, 850]);
      expect(merged?.src).toBe(
        'Majorana quantum Monte Carlo. To explicitly illustrate how MQMC could solve the fermion sign problem in a class of spinless fermion models, we consider the following general Hamiltonian of spinless fermions,'
      );
      const pIdx = plan.visible.findIndex((b) => b.id === 'p1a');
      const figIdx = plan.visible.findIndex((b) => b.id === 'fig1');
      const eqIdx = plan.visible.findIndex((b) => b.id === 'eq1');
      expect(figIdx).toBe(pIdx + 1);
      expect(eqIdx).toBe(figIdx + 1);
    }
  );

  it('extracts inline APS PACS number(s): from end of prose while preserving the trailing period', () => {
    const blocks: SourceBlock[] = [
      blk('t', 0, 'Solving the fermion sign problem', 'heading', { level: 1 }),
      blk('aff', 0, 'Institute for Advanced Study, Tsinghua University, Beijing 100084, China', 'text', {
        role: 'affiliation',
      }),
      blk('abs', 0, 'We propose an auxiliary field QMC approach to solve the fermion sign problem in spinless fermion models. The method scales linearly in inverse temperature.', 'text'),
      blk(
        'p_pacs',
        0,
        'MQMC scales as beta^3 [20] (see also recent discussions in Ref. [24]). PACS number(s): 05.30.Fk, 02.70.Ss, 71.27.+a',
        'text'
      ),
    ];

    const plan = planTranslation(blocks);
    const prose = plan.visible.find((b) => b.id === 'p_pacs');
    expect(prose?.src).toBe('MQMC scales as beta^3 [20] (see also recent discussions in Ref. [24]).');

    const meta = plan.visible.find((b) => b.role === 'metadata');
    expect(meta?.src).toBe('PACS numbers: 05.30.Fk, 02.70.Ss, 71.27.+a');
    expect(plan.preserved.has(meta!)).toBe(true);
    expect(plan.pending.some((b) => b.src.includes('05.30.Fk'))).toBe(false);
    // Placed right after Abstract paragraph and before body paragraph
    expect(plan.visible.indexOf(meta!)).toBe(plan.visible.findIndex((b) => b.id === 'abs') + 1);
  });
});

describe('metadata extraction and unified relocation', () => {
  it('rescues DOI/PACS/email from page-1 footer, omits References DOIs, and is idempotent', () => {
    const blocks: SourceBlock[] = [
      blk('title', 0, 'Topological Flat Bands', 'heading', { level: 1 }),
      blk('auth', 0, 'Jane Doe¹, John Roe²', 'text', { role: 'author' }),
      blk('aff', 0, 'Institute of Physics, Example City', 'text', { role: 'affiliation' }),
      blk('abs', 0, 'Abstract', 'heading', { level: 2 }),
      blk('abs_t', 0, 'We present a unified theory of flat-band transport.', 'text'),
      blk('intro', 0, 'I. Introduction', 'heading', { level: 2 }),
      blk('body', 0, 'Recent experiments discovered correlated phases [1].', 'text'),
      blk('p1_footer', 0, 'DOI: 10.1103/ PhysRevLett.120.017702  PACS numbers: 74. 20. -z, 71.10.Pm', 'other', {
        role: 'running',
        bbox: [80, 930, 920, 965],
      }),
      blk('p1_email', 0, '*Corresponding author: jane.doe@example.org', 'other', {
        role: 'running',
        bbox: [80, 895, 500, 920],
      }),
      blk('refs_h', 1, 'References', 'heading', { level: 2 }),
      blk('ref1', 1, '[1] A. Other, Phys. Rev. B 99, 014501 (2019). DOI: 10.1103/PhysRevB.99.014501', 'text'),
    ];

    const plan1 = planTranslation(blocks);
    const vis = plan1.visible;

    const affIdx = vis.findIndex((b) => b.id === 'aff');
    const emailIdx = vis.findIndex((b) => b.src.includes('jane.doe@example.org'));
    const absIdx = vis.findIndex((b) => b.id === 'abs');
    const absTIdx = vis.findIndex((b) => b.id === 'abs_t');
    const doiPacsIdx = vis.findIndex((b) => b.src.includes('DOI: 10.1103/PhysRevLett.120.017702'));
    const introIdx = vis.findIndex((b) => b.id === 'intro');

    expect(emailIdx).toBe(affIdx + 1);
    expect(emailIdx).toBeLessThan(absIdx);
    expect(doiPacsIdx).toBe(absTIdx + 1);
    expect(doiPacsIdx).toBeLessThan(introIdx);
    expect(vis[doiPacsIdx].src).toBe(
      'DOI: 10.1103/PhysRevLett.120.017702  \nPACS numbers: 74.20.-z, 71.10.Pm'
    );
    expect(vis[doiPacsIdx].role).toBe('metadata');
    expect(plan1.preserved.has(vis[emailIdx])).toBe(true);
    expect(plan1.preserved.has(vis[doiPacsIdx])).toBe(true);
    // References DOI must stay untouched
    expect(vis.find((b) => b.id === 'ref1')?.src).toContain('PhysRevB.99.014501');

    // Idempotency: re-running yields identical structure
    const plan2 = planTranslation(vis);
    expect(plan2.visible.map((b) => b.src)).toEqual(vis.map((b) => b.src));
  });

  it('omits missing metadata fields cleanly and places DOI after abstract on PRL letters without Introduction', () => {
    const blocks: SourceBlock[] = [
      blk('t', 0, 'A Short Letter', 'heading', { level: 1 }),
      blk('aff', 0, 'Department of Physics, Test University', 'text', { role: 'affiliation' }),
      blk('abs', 0, 'This is a long abstract paragraph without an Abstract heading describing the main results and implications of our experiment in detail.', 'text'),
      blk('body', 0, 'In recent years, topology has revolutionized condensed matter physics and photonics across many experimental platforms.', 'text'),
      blk('doi', 0, 'DOI: 10.1103/PhysRevLett.130.010101', 'other', { bbox: [100, 920, 480, 950] }),
    ];

    const res = restructureDocumentBlocks(blocks, { firstContentPage: 0 });
    expect(res.hasDoi).toBe(true);
    expect(res.hasPacs).toBe(false);
    expect(res.extractedContacts).toBe(0);
    const doiIdx = res.blocks.findIndex((b) => b.role === 'metadata');
    expect(doiIdx).toBe(res.blocks.findIndex((b) => b.id === 'abs') + 1);
    expect(res.blocks[doiIdx].src).toBe('DOI: 10.1103/PhysRevLett.130.010101');
    expect(res.blocks[doiIdx].src).not.toContain('PACS');
  });

  it('peels inline email line off affiliation block without losing affiliation text', () => {
    const blocks: SourceBlock[] = [
      blk('t', 0, 'Title', 'heading', { level: 1 }),
      blk('aff', 0, 'Example University, City\n*Email: prof@example.edu', 'text', { role: 'affiliation' }),
      blk('abs', 0, 'Abstract', 'heading', { level: 2 }),
      blk('abs_t', 0, 'Summary of work.', 'text'),
    ];
    const res = restructureDocumentBlocks(blocks, { firstContentPage: 0 });
    expect(res.blocks.find((b) => b.id === 'aff')?.src).toBe('Example University, City');
    const contact = res.blocks.find((b) => b.role === 'metadata');
    expect(contact?.src).toBe('*Email: prof@example.edu');
  });
});

describe('TOC detection, format repair, and unified page-number preservation', () => {
  it('parses APS Roman/Letter/Number hierarchy, strips dot leaders, and preserves unified (p. N) format', () => {
    const entries = parseTocEntries([
      { text: 'I. Introduction . . . . . . . . . . 2' },
      { text: 'II. Theoretical Model ........ 5 A. Flat bands ... 5 B. $d$-wave pairing 8' },
      { text: '1. Mean-field equations ...... 9' },
      { text: 'III. Long Section Title Across' },
      { text: 'Two Lines . . . . . . . . 14' },
      { text: 'References ...... 20' },
    ]);

    expect(entries.map((e) => [e.depth, e.title, e.pageLabel])).toEqual([
      [0, 'I. Introduction', '2'],
      [0, 'II. Theoretical Model', '5'],
      [1, 'A. Flat bands', '5'],
      [1, 'B. $d$-wave pairing', '8'],
      [2, '1. Mean-field equations', '9'],
      [0, 'III. Long Section Title Across Two Lines', '14'],
      [0, 'References', '20'],
    ]);
  });

  it('repairs HTML table TOC, marks it role=toc (translatable), promotes body headings, and stays idempotent', () => {
    const blocks: SourceBlock[] = [
      blk('t', 0, 'Review Article', 'heading', { level: 1 }),
      blk('toc_h', 0, 'Contents', 'heading', { level: 2 }),
      blk(
        'toc_tbl',
        0,
        '<table><tr><td>1. Introduction</td><td>1</td></tr><tr><td>1.1 Background</td><td>2</td></tr><tr><td>2. Methods</td><td>5</td></tr></table>',
        'table'
      ),
      blk('b_intro', 1, '1. Introduction', 'heading', { level: 2 }),
      blk('b_p1', 1, 'This review surveys recent advances in quantum geometry and correlated electron systems across twisted materials.', 'text'),
      blk('b_sub', 1, '1.1 Background', 'text'),
      blk('b_p2', 1, 'Historical development began with early studies of Berry curvature.', 'text'),
    ];

    const plan = planTranslation(blocks);
    const tocBlock = plan.visible.find((b) => b.role === 'toc');
    expect(tocBlock).toBeDefined();
    expect(tocBlock?.type).toBe('list');
    expect(tocBlock?.src).toBe('- 1. Introduction (p. 1)\n  - 1.1 Background (p. 2)\n- 2. Methods (p. 5)');
    // TOC must participate in translation!
    expect(plan.pending.some((b) => b.role === 'toc')).toBe(true);
    expect(plan.preserved.has(tocBlock!)).toBe(false);

    // Unmarked body heading matching TOC should be promoted
    expect(plan.visible.find((b) => b.id === 'b_sub')?.type).toBe('heading');

    // Idempotency: re-running must not duplicate (p. N)
    const plan2 = planTranslation(plan.visible);
    expect(plan2.visible.find((b) => b.role === 'toc')?.src).toBe(tocBlock?.src);
  });

  it('omits page numbers when absent in source PDF and keeps filterNonContent=false untouched', () => {
    const blocks: SourceBlock[] = [
      blk('toc_h', 0, '目录', 'heading', { level: 2 }),
      blk('e1', 0, '一、引言\n（一）研究背景\n二、实验方法', 'text'),
      blk('b1', 1, '一、引言', 'heading', { level: 2 }),
      blk('p1', 1, '这里是正文第一段，内容足够长以标识正文开始。'.repeat(4), 'text'),
    ];

    const planOn = planTranslation(blocks, true);
    const tocOn = planOn.visible.find((b) => b.role === 'toc');
    expect(tocOn?.src).toBe('- 一、引言\n  - （一）研究背景\n- 二、实验方法');
    expect(tocOn?.src).not.toContain('(p.');

    const planOff = planTranslation(blocks, false);
    expect(planOff.visible).toEqual(blocks);
  });
});
