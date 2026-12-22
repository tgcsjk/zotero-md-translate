import { describe, expect, it, vi } from 'vitest';
import { PdfLocator } from '../src/pdfLocator';
import type { ZoteroReaderLike } from '../src/zoteroTypes';

function createMockReader(options: {
  pageCount?: number;
  withViewer?: boolean;
  pages?: Array<{
    view?: number[];
    items: Array<{ str: string; transform: number[]; width: number; height: number }>;
  }>;
  containerScrollWidth?: number;
  containerClientWidth?: number;
} = {}) {
  const pageCount = options.pageCount ?? 3;
  const appended: Array<{ style: { cssText: string; opacity?: string }; remove: ReturnType<typeof vi.fn>; className: string; setAttribute: ReturnType<typeof vi.fn> }> = [];
  const doc = {
    createElementNS: vi.fn(() => {
      const el = {
        className: '',
        style: { cssText: '', opacity: '1' },
        setAttribute: vi.fn(),
        remove: vi.fn(),
      };
      appended.push(el);
      return el;
    }),
  };

  const container = {
    scrollTop: 0,
    scrollLeft: 0,
    clientHeight: 600,
    clientWidth: options.containerClientWidth ?? 500,
    scrollWidth: options.containerScrollWidth ?? 500,
    getBoundingClientRect: () => ({ top: 0, left: 0, width: options.containerClientWidth ?? 500, height: 600 }),
    scrollTo: vi.fn(({ top, left }: { top: number; left: number }) => {
      container.scrollTop = top;
      container.scrollLeft = left;
    }),
  };

  const pageDiv = {
    ownerDocument: doc,
    clientWidth: 800,
    clientHeight: 1000,
    offsetTop: 1000,
    getBoundingClientRect: () => ({ top: 1000, left: 0, width: 800, height: 1000 }),
    querySelectorAll: () => [],
    appendChild: vi.fn(),
  };

  const pdfDoc = {
    numPages: pageCount,
    getPage: vi.fn(async (pageNum: number) => {
      const data = options.pages?.[pageNum - 1] ?? { view: [0, 0, 600, 800], items: [] };
      const vb = data.view ?? [0, 0, 600, 800];
      return {
        view: vb,
        getViewport: () => ({ width: vb[2] - vb[0], height: vb[3] - vb[1], viewBox: vb }),
        getTextContent: async () => ({ items: data.items }),
      };
    }),
  };

  const navigate = vi.fn();
  const viewerWin = options.withViewer === false
    ? undefined
    : {
        document: doc,
        PDFViewerApplication: {
          pdfDocument: pdfDoc,
          pdfViewer: {
            container,
            pdfDocument: pdfDoc,
            getPageView: (pageIndex: number) => ({
              div: pageDiv,
              viewport: {
                width: 800,
                height: 1000,
                viewBox: options.pages?.[pageIndex]?.view ?? [0, 0, 600, 800],
              },
            }),
          },
        },
      };

  const reader = {
    tabID: 'tab-1',
    itemID: 1,
    _iframeWindow: viewerWin,
    navigate,
  } as unknown as ZoteroReaderLike;

  return { reader, navigate, container, pageDiv, appended, pdfDoc };
}

describe('PdfLocator', () => {
  it('Tier 1: jumps via norm1000 bbox, scrolls vertically and horizontally for zoomed two-column PDFs, and removes highlight', async () => {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const locator = new PdfLocator({
      sleepImpl: async () => {},
      setTimeoutImpl: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimeoutImpl: () => {},
    });

    const { reader, navigate, container, appended } = createMockReader({
      containerClientWidth: 400,
      containerScrollWidth: 800,
    });

    const result = await locator.jumpToBlock(reader, {
      blockId: 'b6',
      page: 1,
      bbox: [550, 400, 920, 500],
    });

    expect(result).toEqual({ tier: 1, page: 1, bbox: [550, 400, 920, 500] });
    expect(navigate).toHaveBeenCalledWith({ pageIndex: 1 });
    // Target vertical position: pageDiv.top (1000) + 40% of 1000 (400) - 25% of 600 (150) = 1250
    expect(container.scrollTop).toBe(1250);
    // Right column (55%..92% of 800px = 440..736px) centered in 400px viewport -> 388px
    expect(container.scrollLeft).toBe(388);
    expect(appended).toHaveLength(1);
    expect(appended[0].className).toBe('zmt-pdf-locator-highlight');

    // Run fade + remove timers
    timers.forEach((t) => t.fn());
    expect(appended[0].style.opacity).toBe('0');
    expect(appended[0].remove).toHaveBeenCalledTimes(1);
  });

  it('Tier 2: matches block src against target page textContent when bbox is absent', async () => {
    const locator = new PdfLocator({
      sleepImpl: async () => {},
      setTimeoutImpl: () => 1,
      clearTimeoutImpl: () => {},
    });

    const { reader, appended } = createMockReader({
      pages: [
        { items: [] },
        {
          view: [0, 0, 600, 800],
          items: [
            { str: 'Experimental results confirm the hypothesis.', transform: [1, 0, 0, 12, 60, 400], width: 300, height: 12 },
          ],
        },
      ],
    });

    const result = await locator.jumpToBlock(reader, {
      blockId: 'b2',
      page: 1,
      src: 'Experimental results confirm the hypothesis.',
    });
    expect(result.tier).toBe(2);
    expect(result.page).toBe(1);
    expect(result.bbox).toBeDefined();
    expect(appended).toHaveLength(1);
  });

  it('Tier 3: scans subsequent pages when both bbox and real page number are missing', async () => {
    const locator = new PdfLocator({
      sleepImpl: async () => {},
      setTimeoutImpl: () => 1,
      clearTimeoutImpl: () => {},
    });

    const { reader, navigate } = createMockReader({
      pageCount: 3,
      pages: [
        { items: [{ str: 'Cover sheet', transform: [1, 0, 0, 12, 60, 700], width: 100, height: 12 }] },
        { items: [{ str: 'Introduction text here', transform: [1, 0, 0, 12, 60, 600], width: 150, height: 12 }] },
        { items: [{ str: 'Conclusion summarizes all main findings clearly.', transform: [1, 0, 0, 12, 60, 300], width: 320, height: 12 }] },
      ],
    });

    const result = await locator.jumpToBlock(reader, {
      blockId: 'ext-1',
      page: 0,
      src: 'Conclusion summarizes all main findings clearly.',
    });
    expect(result.tier).toBe(3);
    expect(result.page).toBe(2);
    expect(navigate).toHaveBeenCalledWith({ pageIndex: 2 });
  });

  it('Tier 4: falls back cleanly to whole-page navigation when viewer context is unavailable', async () => {
    const locator = new PdfLocator({ sleepImpl: async () => {} });
    const { reader, navigate } = createMockReader({ withViewer: false });
    const result = await locator.jumpToBlock(reader, { blockId: 'b0', page: 2 });
    expect(result).toEqual({ tier: 4, page: 2 });
    expect(navigate).toHaveBeenCalledWith({ pageIndex: 2 });
  });

  it('cancels stale jump requests when user clicks another P.x rapidly', async () => {
    let releaseFirst: (() => void) | undefined;
    let firstCall = true;
    const locator = new PdfLocator({
      sleepImpl: async () => {},
      setTimeoutImpl: () => 1,
      clearTimeoutImpl: () => {},
    });

    const { reader, navigate, pdfDoc } = createMockReader({ pageCount: 3 });
    const origGetPage = pdfDoc.getPage;
    pdfDoc.getPage = vi.fn(async (pageNum: number) => {
      if (firstCall && pageNum === 1) {
        firstCall = false;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return origGetPage(pageNum);
    });

    const p1 = locator.jumpToBlock(reader, { blockId: 'slow', page: 0, src: 'alpha' });
    const p2 = locator.jumpToBlock(reader, { blockId: 'fast', page: 2, bbox: [100, 200, 500, 300] });
    const r2 = await p2;
    releaseFirst?.();
    await p1;

    expect(r2).toEqual({ tier: 1, page: 2, bbox: [100, 200, 500, 300] });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({ pageIndex: 2 });
  });
});
