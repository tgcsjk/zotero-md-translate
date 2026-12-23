import { describe, expect, it } from 'vitest';
import {
  cleanFigureCaptionText,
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
    // Placed after affiliation and before Abstract
    expect(plan.visible.indexOf(meta!)).toBe(plan.visible.findIndex((b) => b.id === 'aff') + 1);
    expect(plan.visible.indexOf(meta!)).toBeLessThan(plan.visible.findIndex((b) => b.id === 'abs'));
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
    expect(doiPacsIdx).toBe(emailIdx + 1);
    expect(doiPacsIdx).toBeLessThan(absIdx);
    expect(absTIdx).toBeGreaterThan(absIdx);
    expect(absTIdx).toBeLessThan(introIdx);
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

  it('omits missing metadata fields cleanly and places DOI after affiliation before abstract on PRL letters', () => {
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
    expect(doiIdx).toBe(res.blocks.findIndex((b) => b.id === 'aff') + 1);
    expect(doiIdx).toBeLessThan(res.blocks.findIndex((b) => b.id === 'abs'));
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

describe('Nature/PRB/IOP front-matter ordering and affiliation relocation', () => {
  it('relocates Nature page-bottom packed affiliations, splits notes/email, places DOI then dates before abstract, and stays idempotent', () => {
    const blocks: SourceBlock[] = [
      blk('b0', 0, 'Signatures of chiral superconductivity in rhombohedral graphene', 'heading', {
        level: 1,
        bbox: [60, 56, 867, 130],
      }),
      blk('b1', 0, 'https://doi.org/10.1038/s41586-025-09169-7', 'text', { bbox: [60, 179, 342, 196] }),
      blk('b2', 0, 'Received: 1 September 2024', 'text', { bbox: [60, 201, 248, 217] }),
      blk('b3', 0, 'Accepted: 16 May 2025', 'text', { bbox: [60, 221, 216, 237] }),
      blk('b4', 0, 'Published online: 22 May 2025', 'text', { bbox: [60, 241, 260, 256] }),
      blk('b5', 0, 'Check for updates', 'text', { bbox: [62, 262, 206, 278] }),
      blk(
        'b6',
        0,
        'Tonghang Han<sup>1,6</sup>, Zhengguang Lu<sup>1,2,6</sup>, Zach Hadjri<sup>1,6</sup>, Liang Fu<sup>1</sup> & Long Ju<sup>1\u2009✉</sup>',
        'text',
        { bbox: [357, 179, 910, 250] }
      ),
      blk(
        'b7',
        0,
        'Chiral superconductors are unconventional superconducting states that break time-reversal symmetry spontaneously and typically feature Cooper pairing at non-zero angular momentum. Such states may host Majorana fermions and provide an important platform for topological physics research and fault-tolerant quantum computing.',
        'text',
        { bbox: [357, 273, 939, 654] }
      ),
      blk(
        'b8',
        0,
        'Topological superconductivity has been conceived as a new quantum state of matter with great potential applications in quantum computing.',
        'text',
        { bbox: [58, 683, 497, 889] }
      ),
      blk(
        'b12',
        0,
        '<sup>1</sup>Department of Physics, Massachusetts Institute of Technology, Cambridge, MA, USA. <sup>2</sup>Department of Physics, Florida State University, Tallahassee, FL, USA. <sup>3</sup>Department of Physics, University of Basel, Basel, Switzerland. <sup>4</sup>Research Center for Electronic and Optical Materials, National Institute for Materials Science, Tsukuba, Japan. <sup>5</sup>Research Center for Materials Nanoarchitectonics, National Institute for Materials Science, Tsukuba, Japan. <sup>6</sup>These authors contributed equally: Tonghang Han, Zhengguang Lu, Zach Hadjri. <sup>✉</sup>e-mail: longju@mit.edu',
        'other',
        { bbox: [60, 906, 939, 943] }
      ),
    ];

    const plan = planTranslation(blocks);
    const vis = plan.visible;

    expect(vis.some((b) => /check for updates/i.test(b.src))).toBe(false);
    expect(vis.map((b) => b.src.slice(0, 24))).toEqual([
      'Signatures of chiral sup',
      'Tonghang Han<sup>1,6</su',
      '<sup>1</sup>Department o',
      '<sup>6</sup>These author',
      'DOI: 10.1038/s41586-025-',
      'Received: 1 September 20',
      'Chiral superconductors a',
      'Topological superconduct',
    ]);

    // Check line splits and preservation
    expect(vis[2].role).toBe('affiliation');
    expect(vis[2].src.split('\n')).toHaveLength(5);
    expect(vis[3].role).toBe('metadata');
    expect(vis[3].src).toContain('These authors contributed equally');
    expect(vis[3].src).toContain('longju@mit.edu');
    expect(vis[4].src).toBe('DOI: 10.1038/s41586-025-09169-7');
    expect(vis[5].src).toBe(
      'Received: 1 September 2024  \nAccepted: 16 May 2025  \nPublished online: 22 May 2025'
    );

    // Front metadata preserved, abstract & body translated
    for (const i of [1, 2, 3, 4, 5]) {
      expect(plan.preserved.has(vis[i])).toBe(true);
    }
    expect(plan.preserved.has(vis[0])).toBe(false);
    expect(plan.preserved.has(vis[6])).toBe(false);
    expect(plan.preserved.has(vis[7])).toBe(false);

    // Idempotency
    const plan2 = planTranslation(vis);
    expect(plan2.visible.map((b) => b.src)).toEqual(vis.map((b) => b.src));
  });

  it('keeps PRB sequential affiliations contiguous and preserved before email, DOI/PACS, and dates', () => {
    const blocks: SourceBlock[] = [
      blk('b0', 0, 'PHYSICAL REVIEW B 91, 241117(R) (2015)', 'heading', { level: 1, bbox: [357, 50, 640, 65] }),
      blk('b1', 0, 'Solving the fermion sign problem', 'heading', { level: 1, bbox: [77, 81, 920, 100] }),
      blk('b2', 0, 'Zi-Xiang Li,<sup>1</sup> Yi-Fan Jiang,<sup>1,2</sup> and Hong Yao<sup>1,3,\\*</sup>', 'text', { bbox: [332, 113, 663, 128] }),
      blk('b3', 0, '<sup>1</sup>Institute for Advanced Study, Tsinghua University, Beijing 100084, China', 'text', { bbox: [273, 128, 724, 143] }),
      blk('b4', 0, '<sup>2</sup>Department of Physics, Stanford University, Stanford, California 94305, USA', 'text', { bbox: [263, 141, 734, 156] }),
      blk('b5', 0, '<sup>3</sup>Collaborative Innovation Center of Quantum Matter, Beijing 100084, China', 'text', { bbox: [266, 156, 733, 171] }),
      blk('b6', 0, '(Received 27 August 2014; published 30 June 2015)', 'text', { bbox: [202, 171, 795, 185] }),
      blk('b7', 0, 'We discover a quantum Monte Carlo method to solve the fermion sign problem in interacting fermion models.', 'text', { bbox: [164, 193, 833, 320] }),
      blk('b8', 0, 'DOI: 10.1103/PhysRevB.91.241117', 'text', { bbox: [166, 330, 385, 344] }),
      blk('b12', 0, 'PACS number(s): 05.30.Fk, 02.70.Ss, 71.27.+a', 'text', { bbox: [538, 330, 831, 345] }),
      blk('b18', 0, '<sup>\\*</sup>yaohong@tsinghua.edu.cn', 'other', { bbox: [87, 917, 257, 932] }),
    ];

    const plan = planTranslation(blocks);
    const ids = plan.visible.map((b) => b.id);
    expect(ids).toEqual(['b0', 'b1', 'b2', 'b3', 'b4', 'b5', 'b18', 'b8', 'b6', 'b7']);
    for (const id of ['b2', 'b3', 'b4', 'b5', 'b18', 'b8', 'b6']) {
      expect(plan.preserved.has(plan.visible.find((b) => b.id === id)!)).toBe(true);
    }
    expect(plan.preserved.has(plan.visible.find((b) => b.id === 'b7')!)).toBe(false);

    const plan2 = planTranslation(plan.visible);
    expect(plan2.visible.map((b) => b.src)).toEqual(plan.visible.map((b) => b.src));
  });

  it('does not relocate substantive page-bottom prose footnotes (IOP style)', () => {
    const blocks: SourceBlock[] = [
      blk('t', 0, 'Chiral superconductors', 'heading', { level: 1, bbox: [75, 143, 532, 173] }),
      blk('a', 0, 'Catherine Kallin<sup>1</sup> and John Berlinsky<sup>2</sup>', 'text', { bbox: [75, 202, 411, 218] }),
      blk('aff1', 0, '<sup>1</sup> McMaster University, Hamilton, ON, Canada', 'text', { bbox: [75, 228, 371, 242] }),
      blk('abs_h', 0, 'Abstract', 'heading', { level: 2, bbox: [75, 360, 200, 380] }),
      blk('abs', 0, 'Chiral superconductivity is a striking quantum phenomenon in which the gap breaks time-reversal symmetry.', 'text', { bbox: [75, 390, 900, 460] }),
      blk('fn3', 0, '<sup>3</sup> For an overview of the status of superconductivity theory and experiment in 1969, see [3].', 'other', { bbox: [75, 860, 482, 885] }),
      blk('fn4', 0, '<sup>4</sup> For an overview of early experiments on superfluid <sup>3</sup>He, see [9].', 'other', { bbox: [75, 884, 433, 898] }),
    ];

    const plan = planTranslation(blocks);
    const fn3 = plan.visible.find((b) => b.id === 'fn3')!;
    const fn4 = plan.visible.find((b) => b.id === 'fn4')!;
    expect(plan.visible.indexOf(fn3)).toBeGreaterThan(plan.visible.findIndex((b) => b.id === 'abs'));
    expect(plan.preserved.has(fn3)).toBe(false);
    expect(plan.preserved.has(fn4)).toBe(false);
  });
});

describe('multi-panel figure caption noise cleaning and split merging', () => {
  it('cleans orphan panel labels, strips glued leading labels, and preserves genuine short captions', () => {
    expect(cleanFigureCaptionText('a', true)).toBe('');
    expect(cleanFigureCaptionText('j\nk', true)).toBe('');
    expect(cleanFigureCaptionText('C\n」', true)).toBe('');
    expect(cleanFigureCaptionText('8', true)).toBe('');
    expect(cleanFigureCaptionText('一', true)).toBe('');
    expect(cleanFigureCaptionText('(a)', true)).toBe('');
    expect(cleanFigureCaptionText('b\nT2', true)).toBe('');
    expect(cleanFigureCaptionText('$B _ { \\perp }$ (T)', true)).toBe('');
    expect(cleanFigureCaptionText('n\nFig. 3 | Spin and valley polarization.', true)).toBe(
      'Fig. 3 | Spin and valley polarization.'
    );
    expect(cleanFigureCaptionText('h\ni\nExtended Data Fig. 4 | Device T3.', true)).toBe(
      'Extended Data Fig. 4 | Device T3.'
    );
    expect(cleanFigureCaptionText('(e)\nFigure 7. Fermi surfaces.', true)).toBe(
      'Figure 7. Fermi surfaces.'
    );
    expect(cleanFigureCaptionText('一\nQM to the right of SC1.', true)).toBe(
      'QM to the right of SC1.'
    );
    expect(cleanFigureCaptionText('d\n$n_e = 0.5$ in tetralayer graphene.', true)).toBe(
      '$n_e = 0.5$ in tetralayer graphene.'
    );
    expect(cleanFigureCaptionText('Fig. 1. Schematic.', true)).toBe('Fig. 1. Schematic.');
  });

  it('merges two-column split captions across body text and adjacent post-References Extended Data captions without merging distinct figures', () => {
    const blocks: SourceBlock[] = [
      blk('h', 0, 'Introduction', 'heading', { level: 2 }),
      blk('fig1a', 1, 'Fig. 1 | Superconductivity in flat bands. c,d, Four-terminal', 'figure_caption', {
        bbox: [344, 288, 635, 432],
      }),
      blk('body1', 1, 'Here we report the DC transport study of rhombohedral stacked graphene devices.', 'text', {
        bbox: [58, 711, 497, 943],
      }),
      blk('noise1', 1, 'j\nk', 'figure_caption', { bbox: [287, 402, 507, 512] }),
      blk('noise2', 1, '$B _ { \\perp }$ (T)', 'figure_caption', { bbox: [369, 413, 647, 510] }),
      blk('fig1b', 1, 'resistance $R_{xx}$ as a function of $n_e$ and $D$.', 'figure_caption', {
        bbox: [652, 287, 941, 432],
      }),
      blk('p2_fig1', 2, 'Figure 1. First distinct caption on page 2.', 'figure_caption', { bbox: [100, 100, 480, 200] }),
      blk('p2_fig2', 2, 'Figure 2. Second distinct caption on page 2.', 'figure_caption', { bbox: [520, 100, 900, 200] }),
      blk('refs_h', 3, 'References', 'heading', { level: 2 }),
      blk('ref1', 3, '1. Author, A. Title. Nature 600, 1 (2022).', 'other', { role: 'reference' }),
      blk('ed4_noise', 4, 'h', 'figure_caption', { bbox: [100, 100, 200, 200] }),
      blk('ed4a', 4, 'h\ni\nExtended Data Fig. 4 | Device T3. d–f, Inside SC1 and SC3.', 'figure_caption', {
        bbox: [351, 491, 662, 669],
      }),
      blk('ed4b', 4, 'The vanishing differential resistance persists to about 1 T.', 'figure_caption', {
        bbox: [670, 526, 931, 624],
      }),
    ];

    const res = restructureDocumentBlocks(blocks, { firstContentPage: 0 });
    expect(res.droppedCaptionNoise).toBe(3);
    expect(res.mergedCaptions).toBe(2);

    const caps = res.blocks.filter((b) => b.type === 'figure_caption');
    expect(caps).toHaveLength(4);
    expect(caps[0].src).toBe(
      'Fig. 1 | Superconductivity in flat bands. c,d, Four-terminal resistance $R_{xx}$ as a function of $n_e$ and $D$.'
    );
    expect(caps[0].bbox).toEqual([344, 287, 941, 432]);
    // Body paragraph preserved intact
    expect(res.blocks.find((b) => b.id === 'body1')?.src).toContain('DC transport study');
    // Distinct figures on page 2 remain separate
    expect(caps[1].src).toBe('Figure 1. First distinct caption on page 2.');
    expect(caps[2].src).toBe('Figure 2. Second distinct caption on page 2.');
    // Post-References Extended Data Fig. 4 merged cleanly with leading noise stripped
    expect(caps[3].src).toBe(
      'Extended Data Fig. 4 | Device T3. d–f, Inside SC1 and SC3. The vanishing differential resistance persists to about 1 T.'
    );
    expect(caps[3].bbox).toEqual([351, 491, 931, 669]);

    // Idempotency
    const res2 = restructureDocumentBlocks(res.blocks, { firstContentPage: 0 });
    expect(res2.blocks.map((b) => b.src)).toEqual(res.blocks.map((b) => b.src));
  });
});
