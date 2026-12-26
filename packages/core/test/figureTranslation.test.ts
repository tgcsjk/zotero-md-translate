import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  buildAgentSourcePackage, OpenAITranslator, parseAnchorSectionList, parseZmtMarkdown,
  translatePdfToZmtDocument, type BBox, type HttpFetch, type SourceBlock, type TranslatedBlock,
} from '../src/index.js';

const block = (id: string, type: SourceBlock['type'], src: string, bbox: BBox): SourceBlock =>
  ({ id, page: 6, type, src, bbox });

// Two labels with adjacent equations on the top row of a multi-panel image.
// The extractor associates the caption with only the bottom-right tile.
const introduction = block('intro', 'heading', 'Introduction', [70, 82, 480, 106]);
const prior = block('calibration', 'equation', '$$I=I_0 e^{-kd}$$', [112, 161, 379, 182]);
const left = block('signal', 'text', 'The detector records the average', [70, 278, 481, 352]);
const plot = [
  block('labelA', 'text', '(a)', [95, 384, 113, 397]),
  block('traceA', 'equation', '$$\nT_{A}=280\\,\\mathrm{K}\n$$', [124, 385, 241, 399]),
  block('labelB', 'text', '(b)', [279, 383, 297, 396]),
  block('traceB', 'equation', '$$\nT_{B}=320\\,\\mathrm{K}\n$$', [319, 382, 445, 398]),
];
const caption = block('spectra', 'figure_caption',
  'Figure 12. (a) Absorption at $\\lambda_1$. (b) Emission at $\\lambda_2$.', [281, 545, 479, 672]);
const table = block('peaks', 'table',
  'Table IV. Peaks.\n\n<table><tr><td>600 nm</td></tr></table>', [522, 109, 938, 240]);
const right = block('continuation', 'text', 'intensity at both wavelengths.', [520, 263, 934, 462]);
const next = block('flux', 'equation', '$$J=I/A\\tag{16}$$', [655, 484, 877, 509]);
const raw = [introduction, prior, left, ...plot, caption, table, right, next];
const merged = { ...left, src: 'The detector records the average intensity at both wavelengths.' };
const filtered = [introduction, prior, merged, caption, table, next];

it.each([true, false])('keeps requests, previews, saved Markdown and Agent input aligned (filter=%s)',
  async (filterNonContent) => {
    const expected = filterNonContent ? filtered : raw;
    const frames: TranslatedBlock[][] = [];
    const sent: [string, string][] = [];
    const translate = (text: string) => '译文 ' + text;
    const fetchImpl: HttpFetch = async (_url, init) => {
      const user: string = JSON.parse(String(init?.body)).messages[1].content;
      const payload: Record<string, string> = JSON.parse(user.slice(user.lastIndexOf('\n{') + 1));
      sent.push(...Object.entries(payload));
      const reply = Object.fromEntries(Object.entries(payload).map(([id, text]) => [id, translate(text)]));
      return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
    };
    const translator = new OpenAITranslator({
      baseUrl: 'https://synthetic.invalid', apiKey: '', model: 'mock', stream: false,
      maxBatchBlocks: 2, fetchImpl, filterNonContent,
    });
    const doc = await translatePdfToZmtDocument({
      fileName: 'spectra.pdf', pdfBytes: new Uint8Array(), translator,
      parser: { name: 'synthetic', parse: async () => structuredClone(raw) },
      onProgress: ({ partialBlocks }) => { if (partialBlocks) frames.push(partialBlocks); },
    });

    expect(sent).toEqual(expected.filter(b => b.type !== 'equation').map(b => [b.id, b.src]));
    expect(frames.length).toBeGreaterThanOrEqual(3);
    for (const frame of frames) {
      expect(frame.map(({ translated, ...source }) => source)).toEqual(expected);
      for (const b of frame.filter(b => b.type === 'equation')) expect(b.translated).toBe(b.src);
    }
    expect(frames.at(-1)).toEqual(doc.blocks);

    const dir = await mkdtemp(join(tmpdir(), 'zmt-figure-'));
    const file = join(dir, 'spectra.zh.md');
    try {
      await writeFile(file, doc.markdown, { encoding: 'utf8', flag: 'wx' });
      const saved = parseZmtMarkdown(await readFile(file, 'utf8'));
      const indexed = expected.map(b => ({ ...b, src: b.src.replace(/\s+/g, ' ') }));
      expect(saved.meta.version).toBe(1);
      expect(saved.meta.blocks).toEqual(indexed);
      expect(saved.blocks.map(b => [b.id, b.translated])).toEqual(
        expected.map(b => [b.id, b.type === 'equation' ? b.src : translate(b.src)]));

      const agent = buildAgentSourcePackage(structuredClone(raw), { filterNonContent });
      expect(agent.meta.blocks).toEqual(indexed);
      expect(parseAnchorSectionList(agent.sourceMarkdown)).toEqual(expected.map(b => ({
        id: b.id, content: b.src, ...(b.type === 'equation' ? { keep: true } : {}),
      })));
    } finally {
      await unlink(file);
      await rmdir(dir);
    }
  });
