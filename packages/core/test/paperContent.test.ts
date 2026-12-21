import { describe, expect, it } from 'vitest';
import { markdownToSourceBlocks, mineruContentListToBlocks, type SourceBlock } from '../src/index.js';
import { paperContext, planTranslation } from '../src/translator/paperContent.js';

const text = (src: string, type: SourceBlock['type'] = 'text', page = 0): SourceBlock =>
  ({ src, type, page, id: src });

describe('academic content selection', () => {
  it('keeps a mixed abstract, substantive notes and headings separate when Markdown has no blank lines', () => {
    const blocks = markdownToSourceBlocks([
      '# Chemical transport', 'University of Example, Abstract: We model solute transport.',
      '## Results', 'The coefficient changes with time.', '## Bibliography', 'Z. Smith, 2004.',
      '## Notes', 'Limitations of these estimates.',
    ].join('\n'));
    const { pending } = planTranslation(blocks);
    expect(pending.map(b => b.id)).toEqual(['b0', 'b1', 'b2', 'b3', 'b6', 'b7']);
  });

  it('does not drop a new body section after a contents entry or references', () => {
    const blocks = [text('Contents'), text('References'), text('1. Introduction'), text('In this paper, we study migration.')];
    expect(planTranslation(blocks).pending.map(b => b.src)).toEqual(['Contents', '1. Introduction', 'In this paper, we study migration.']);
  });
  it('honors MinerU roles, distinguishes footnotes from footers and collects chart captions', () => {
    const raw = mineruContentListToBlocks([
      { type: 'header', text: 'Running head' },
      { type: 'title', text: 'Evidence for language change' },
      { type: 'author', text: 'A. N. Author' },
      { type: 'affiliation', text: 'Affiliation' },
      { type: 'chart', chart_caption: ['Fig. 2: Dialects'], chart_footnote: ['Survey notes'] },
      { type: 'page_footnote', text: 'A substantive footnote' },
      { type: 'footer', text: 'Journal Copyright' },
      { type: 'page_number', text: '10' },
      { type: 'ref_text', text: 'A cited book' },
      { type: 'list', sub_type: 'ref_text', list_items: ['A', 'B'] },
      { type: 'text', text: 'New section' },
    ]);
    const plan = planTranslation(raw);
    expect(plan.visible.map(b => b.id)).toEqual(['b1', 'b2', 'b3', 'b4', 'b5', 'b8', 'b9', 'b10']);
    expect(plan.pending.map(b => b.src)).toEqual([
      'Evidence for language change', 'Fig. 2: Dialects\nSurvey notes', 'A substantive footnote', 'New section',
    ]);
    expect(plan.pending[1].type).toBe('figure_caption');
    expect(paperContext(undefined, plan.pending).title).toBe('Evidence for language change');
    expect(planTranslation(raw, false).pending).toEqual(raw);
  });

  it.each([
    ['Access to hospital care', 'Ana García and Marc Germain', 'Université de Lyon, France', 'Résumé', 'Références', 'Appendix A'],
    ['Changes in crop yields', 'M. Santos, J. Silva', 'Universidade de São Paulo', 'Resumo', 'Referências', 'Supporting information'],
    ['Learning in the classroom', 'Maya Chen', 'School of Education, New York', 'Abstract', 'Works Cited', 'Appendices'],
    ['社区与邻里关系', '李明、王雪', '某某大学社会学院', '摘要', '参考文献', '附录一'],
  ])('recognizes the front and back matter of %s', (title, authors, org, abstract, refs, appendix) => {
    const blocks = [
      text(title, 'heading'), text(authors), text(org), text('contact@sample.example'),
      text(abstract), text('Our hospital study was conducted at two universities [1].'),
      text('University Funding and Social Outcomes', 'heading'), text('In 2023 we recorded a change.'),
      text(refs, 'heading'), text('Some citation, 2020.'), text('A continuation', 'text', 1),
      text(appendix, 'text', 1), text('More results', 'text', 1),
    ];
    const { pending, visible } = planTranslation(blocks);
    expect(visible).toEqual(blocks);
    expect(pending).toEqual([blocks[0], ...blocks.slice(4, 8), ...blocks.slice(11)]);
  });

  it('preserves a numbered bibliography and its continuations without dropping inline citations or appendices', () => {
    const blocks = [
      text('Access to University Education'), text('Abstract'), text('[1] reports a different trend. See also [2].'),
      text('Data were collected in 2010.'),
      text('[1] A. Scholar, Regional data (2019).', 'text', 3), text('Vol. 1.', 'text', 3),
      text('[2] L. Author, A survey (2022).', 'text', 3),
      text('Additional tables', 'heading', 4), text('Table 1', 'table', 4),
    ];
    const { pending } = planTranslation(blocks);
    expect(pending).toEqual([...blocks.slice(0, 4), ...blocks.slice(7)]);
  });

  it('requires page-edge evidence, avoids treating substantive repeats and captions as running heads', () => {
    const blocks: SourceBlock[] = [0, 1].flatMap(page => [
      { ...text('Running title | ' + (page + 1), 'text', page), bbox: [180, 20, 820, 40] },
      { ...text('Figure ' + (page + 1) + '. Trend', 'text', page), bbox: [70, 52, 460, 72] },
      { ...text('The same survey question.', 'text', page), bbox: [70, 180, 460, 220] },
      { ...text(String(page + 1), 'text', page), bbox: [480, 960, 520, 980] },
    ] as SourceBlock[]);
    expect(planTranslation(blocks).visible).toEqual([blocks[1], blocks[2], blocks[5], blocks[6]]);
    expect(planTranslation([text('Page 1'), text('1')]).visible).toHaveLength(2);
  });
});
