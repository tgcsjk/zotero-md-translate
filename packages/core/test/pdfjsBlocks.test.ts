import { describe, expect, it } from 'vitest';
import { groupPdfJsTextItemsToBlocks, pdfJsRectToNorm1000 } from '../src/index.js';

describe('pdfjsBlocks', () => {
  it('separates a narrow gutter and reads the spanning abstract before both columns', () => {
    const line = (str: string, x: number, y: number, width: number, h = 10) =>
      ({ str, transform: [h, 0, 0, h, x, y], width, height: h });
    const blocks = groupPdfJsTextItemsToBlocks([{
      pageIndex: 0, pageHeight: 800, pageWidth: 600,
      items: [
        line('Short header', 50, 775, 135), line('Issue 5', 485, 775, 65),
        line('Early Childhood Literacy', 140, 725, 320, 16),
        line('Abstract text starts here', 120, 680, 365),
        line('and ends here.', 120, 667, 146),
        ...[0, 1, 2, 3].flatMap(i => [
          line('Left ' + i, 50, 590 - 12 * i, 241), line('Right ' + i, 309, 590 - 12 * i, 241),
        ]),
      ],
    }]);
    const text = blocks.map(b => b.src).join(' ');
    expect(text).toContain('Early Childhood Literacy Abstract text starts here and ends here. Left 0 Left 1 Left 2 Left 3 Right 0');
    expect(blocks.some(b => b.src.includes('Left') && b.src.includes('Right'))).toBe(false);
  });

  it('keeps an isolated centered gap together on a single-column page', () => {
    const [block] = groupPdfJsTextItemsToBlocks([{
      pageIndex: 0, pageHeight: 800, pageWidth: 600,
      items: [
        { str: 'Language', transform: [12, 0, 0, 12, 200, 680], width: 91 },
        { str: 'Learning', transform: [12, 0, 0, 12, 309, 680], width: 91 },
      ],
    }]);
    expect(block.src).toBe('Language Learning');
  });

  it('flips PDF bottom-left coordinates into norm1000 top-left space', () => {
    // Page 500x1000; box near the top of the PDF page (y from 900 to 950)
    const bbox = pdfJsRectToNorm1000([50, 900, 250, 950], 500, 1000);
    expect(bbox).toEqual([100, 50, 500, 100]);
  });

  it('orders two-column academic pages left-column before right-column', () => {
    const blocks = groupPdfJsTextItemsToBlocks([
      {
        pageIndex: 0,
        pageWidth: 600,
        pageHeight: 800,
        items: [
          // Title spanning both columns
          { str: 'A Great Paper', transform: [18, 0, 0, 18, 120, 740], width: 360, height: 18 },
          // Left column
          { str: 'Left line one.', transform: [10, 0, 0, 10, 40, 680], width: 180, height: 10 },
          { str: 'Left line two.', transform: [10, 0, 0, 10, 40, 666], width: 180, height: 10 },
          // Right column
          { str: 'Right line one.', transform: [10, 0, 0, 10, 320, 680], width: 180, height: 10 },
          { str: 'Right line two.', transform: [10, 0, 0, 10, 320, 666], width: 180, height: 10 },
        ],
      },
    ]);

    expect(blocks.length).toBeGreaterThanOrEqual(3);
    expect(blocks[0].type).toBe('heading');
    expect(blocks[0].src).toBe('A Great Paper');
    expect(blocks[1].src).toContain('Left line one.');
    expect(blocks[1].src).toContain('Left line two.');
    expect(blocks[2].src).toContain('Right line one.');
    expect(blocks[2].src).toContain('Right line two.');
    // Confirm top-left Y order: title has smaller ny0 than body columns
    expect(blocks[0].bbox![1]).toBeLessThan(blocks[1].bbox![1]);
  });
});
