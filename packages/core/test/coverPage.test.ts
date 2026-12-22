import { describe, expect, it } from 'vitest';
import {
  detectCoverPages,
  OpenAITranslator,
  parseZmtMarkdown,
  translatePdfToZmtDocument,
  type HttpFetch,
  type SourceBlock,
} from '../src/index.js';
import { paperContext, planTranslation } from '../src/translator/paperContent.js';

const blk = (
  id: string,
  page: number,
  src: string,
  type: SourceBlock['type'] = 'text',
  extras: Partial<SourceBlock> = {}
): SourceBlock => ({ id, page, type, src, ...extras });

describe('cover page filtering', () => {
  it('filters IOPscience classic download cover page and preserves zero-offset physical page numbers', async () => {
    const blocks: SourceBlock[] = [
      blk('b0', 0, 'Quantum Transport in Layered Materials', 'heading', { level: 1, bbox: [100, 120, 900, 170] }),
      blk('b1', 0, 'To cite this article: Alice Smith et al 2025 J. Phys.: Condens. Matter 37 015001'),
      blk('b2', 0, 'View the article online for updates and enhancements.'),
      blk('b3', 0, 'You may also like', 'heading', { level: 2 }),
      blk('b4', 0, 'Related content: Superconductivity in thin films'),
      blk('b5', 0, 'This content was downloaded from IP address 203.0.113.10 on 20/12/2026 at 08:15'),
      blk('b6', 1, 'Quantum Transport in Layered Materials', 'heading', { level: 1, bbox: [90, 90, 910, 145] }),
      blk('b7', 1, 'Alice Smith¹, Bob Lee²', 'text', { bbox: [90, 155, 600, 180] }),
      blk('b8', 1, '¹Department of Physics, Example University, London', 'text', { bbox: [90, 185, 700, 210] }),
      blk('b9', 1, 'Received 12 January 2025', 'text', { bbox: [90, 220, 400, 240] }),
      blk('b10', 1, 'Abstract', 'heading', { level: 2, bbox: [90, 260, 250, 285] }),
      blk('b11', 1, 'We investigate quantum transport phenomena across layered van der Waals heterostructures.', 'text', { bbox: [90, 295, 910, 380] }),
    ];

    const decisions = detectCoverPages(blocks);
    expect(decisions).toHaveLength(1);
    expect(decisions[0].ruleId).toBe('iopscience');
    expect(decisions[0].page).toBe(0);

    const plan = planTranslation(blocks, { filterNonContent: true, filterCoverPage: true });
    expect(plan.skippedCoverPages).toHaveLength(1);
    // All remaining blocks keep physical page 1 (PDF page 2) with zero offset!
    expect(plan.visible.every((b) => b.page === 1)).toBe(true);
    // Author, affiliation, and received date on page 2 are still preserved (firstContentPage adapted!)
    expect(plan.preserved.has(blocks[7])).toBe(true);
    expect(plan.preserved.has(blocks[8])).toBe(true);
    expect(plan.preserved.has(blocks[9])).toBe(true);
    // Paper title is inferred from physical page 2's heading
    expect(paperContext(undefined, plan.pending).title).toBe('Quantum Transport in Layered Materials');

    // Verify end-to-end translation never sends cover page blocks and saves page=1 in .zh.md
    const requestedKeys: string[] = [];
    const fetchImpl: HttpFetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      const user = body.messages[1].content;
      const req = JSON.parse(user.slice(user.lastIndexOf('\n{') + 1)) as Record<string, string>;
      requestedKeys.push(...Object.keys(req));
      const out = Object.fromEntries(Object.keys(req).map((k) => [k, `译-${k}`]));
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: (n) => (n.toLowerCase() === 'content-type' ? 'application/json' : null) },
        async json() {
          return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(out) } }] };
        },
        async text() {
          return '';
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      };
    };

    const translator = new OpenAITranslator({
      baseUrl: 'https://test.invalid',
      apiKey: '',
      model: 'mock',
      fetchImpl,
    });
    const doc = await translatePdfToZmtDocument({
      fileName: 'iop.pdf',
      pdfBytes: new Uint8Array(),
      parser: { name: 'test', parse: async () => blocks },
      translator,
    });
    expect(requestedKeys).not.toContain('b0');
    expect(requestedKeys).not.toContain('b5');
    expect(requestedKeys).toContain('b6');
    expect(requestedKeys).toContain('b11');

    const reopened = parseZmtMarkdown(doc.markdown);
    expect(reopened.blocks.some((b) => b.page === 0)).toBe(false);
    expect(reopened.blocks[0].id).toBe('b6');
    expect(reopened.blocks[0].page).toBe(1);
    expect(reopened.blocks[0].bbox).toEqual([90, 90, 910, 145]);

    // Disabling filterCoverPage restores page 0
    const offPlan = planTranslation(blocks, { filterNonContent: true, filterCoverPage: false });
    expect(offPlan.skippedCoverPages).toHaveLength(0);
    expect(offPlan.visible.some((b) => b.page === 0)).toBe(true);
  });

  it('filters IOPscience Accepted Manuscript cover page', () => {
    const blocks: SourceBlock[] = [
      blk('b0', 0, 'ACCEPTED MANUSCRIPT', 'heading', { level: 1 }),
      blk('b1', 0, 'This Accepted Manuscript is available as a Version of Record online at IOPscience.'),
      blk('b2', 0, 'Please note that terms and conditions apply.'),
      blk('b3', 0, 'Download details: This content was downloaded from IP address 198.51.100.5'),
      blk('b4', 1, '1. Introduction', 'heading', { level: 2 }),
      blk('b5', 1, 'Body starts on page two.'),
    ];
    expect(detectCoverPages(blocks)[0]?.ruleId).toBe('iopscience');
  });

  it('never drops a normal IOP or IEEE paper first page that only has copyright/download footers', () => {
    const normalIop: SourceBlock[] = [
      blk('p0', 0, 'Thermal Conductivity of Graphene', 'heading', { level: 1 }),
      blk('p1', 0, 'Abstract', 'heading', { level: 2 }),
      blk(
        'p2',
        0,
        'We present detailed molecular dynamics simulations of thermal conductivity in suspended monolayer graphene over a wide temperature range. Our calculations reveal strong phonon scattering effects near grain boundaries and agree closely with recent experimental reports [1, 2].'
      ),
      blk('p3', 0, '1. Introduction', 'heading', { level: 2 }),
      blk(
        'p4',
        0,
        'Two-dimensional materials have attracted immense attention because of their unusual electronic and thermal properties. Previous studies demonstrated ballistic transport in clean samples at low temperature [3].'
      ),
      blk('p5', 0, '© 2025 IOP Publishing Ltd. Please note that terms and conditions apply. IOPscience.'),
      blk('p6', 1, '2. Methods', 'heading', { level: 2 }),
    ];
    expect(detectCoverPages(normalIop)).toEqual([]);

    const normalIeee: SourceBlock[] = [
      blk('i0', 0, 'Fast Attention Mechanisms', 'heading', { level: 1 }),
      blk('i1', 0, 'Abstract', 'heading', { level: 2 }),
      blk(
        'i2',
        0,
        'Transformer architectures achieve state-of-the-art accuracy on sequence modeling benchmarks, yet quadratic attention complexity limits long-context inference. We propose a sparse routing kernel that preserves modeling quality while reducing memory bandwidth usage significantly [1].'
      ),
      blk('i3', 0, 'I. INTRODUCTION', 'heading', { level: 2 }),
      blk('i4', 0, 'Authorized licensed use limited to Example University. Downloaded on December 22, 2026 from IEEE Xplore. Terms and conditions apply.'),
      blk('i5', 1, 'II. RELATED WORK', 'heading', { level: 2 }),
    ];
    expect(detectCoverPages(normalIeee)).toEqual([]);
  });

  it('detects ResearchGate, JSTOR, Taylor & Francis, and HAL cover pages, and never drops single-page PDFs', () => {
    const rg: SourceBlock[] = [
      blk('b0', 0, 'See discussions, stats, and author profiles for this publication at: https://www.researchgate.net/publication/12345'),
      blk('b1', 0, 'CITATIONS 12 READS 340'),
      blk('b2', 0, 'All content following this page was uploaded by Alice Smith on 01 Jan 2025.'),
      blk('b3', 0, 'The user has requested enhancement of the downloaded file.'),
      blk('b4', 1, 'Abstract', 'heading'),
    ];
    expect(detectCoverPages(rg)[0]?.ruleId).toBe('researchgate');

    const jstor: SourceBlock[] = [
      blk('b0', 0, 'JSTOR is a not-for-profit service that helps scholars, researchers, and students discover content.'),
      blk('b1', 0, 'Your use of the JSTOR archive indicates your acceptance of the Terms & Conditions of Use.'),
      blk('b2', 0, 'Stable URL: https://www.jstor.org/stable/123456'),
      blk('b3', 1, 'Introduction', 'heading'),
    ];
    expect(detectCoverPages(jstor)[0]?.ruleId).toBe('jstor');

    const tandf: SourceBlock[] = [
      blk('b0', 0, 'This article was downloaded by: [Example University]'),
      blk('b1', 0, 'Full Terms & Conditions of access and use can be found at https://www.tandfonline.com/action/journalInformation'),
      blk('b2', 0, 'Submit your article to this journal'),
      blk('b3', 1, '1. Introduction', 'heading'),
    ];
    expect(detectCoverPages(tandf)[0]?.ruleId).toBe('tandf');

    const hal: SourceBlock[] = [
      blk('b0', 0, 'HAL is a multi-disciplinary open access archive for the deposit and dissemination of scientific research documents.'),
      blk('b1', 0, 'HAL Id: hal-01234567'),
      blk('b2', 0, 'https://hal.science/hal-01234567'),
      blk('b3', 0, 'Submitted on 10 Feb 2025'),
      blk('b4', 1, '1. Introduction', 'heading'),
    ];
    expect(detectCoverPages(hal)[0]?.ruleId).toBe('hal');

    // Single-page PDF must never drop page 0
    const singlePage = rg.filter((b) => b.page === 0);
    expect(detectCoverPages(singlePage)).toEqual([]);
  });
});
