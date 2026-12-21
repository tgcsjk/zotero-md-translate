import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractBlocksFromReader } from '../src/pdfjsExtractor';
import type { ZoteroReaderLike } from '../src/zoteroTypes';

function reader(): ZoteroReaderLike {
  return { tabID: 'test', itemID: 42, navigate: vi.fn(), _internalReader: { _primaryView: {} } };
}

function page(number: number) {
  return {
    view: [10, 20, 210, 420],
    getViewport: () => ({ width: 200, height: 400 }),
    getTextContent: async () => ({
      items: [
        { type: 'beginMarkedContent' },
        { str: 'Page ' + number, width: 80, height: 10, transform: new Float32Array([10, 0, 0, 10, 30, 320]) },
      ],
    }),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('PDF.js reader access', () => {
  it('waits for the inner Zotero 10 viewer and unwraps each page returned by getPage', async () => {
    vi.useFakeTimers();
    const r = reader();
    const progress = vi.fn();
    const pending = extractBlocksFromReader(r, { onProgress: progress });
    await vi.advanceTimersByTimeAsync(400);
    const getPage = vi.fn(async (number: number) => ({ wrappedJSObject: page(number) }));
    r._internalReader!._primaryView!._iframeWindow = {
      PDFViewerApplication: { pdfDocument: { numPages: 2, getPage } },
    } as unknown as Window;
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject([
      { id: 'b0', page: 0, src: 'Page 1', bbox: [100, 225, 500, 250] },
      { id: 'b1', page: 1, src: 'Page 2', bbox: [100, 225, 500, 250] },
    ]);
    expect(getPage.mock.calls).toEqual([[1], [2]]);
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ current: 2, total: 2 }));
  });

  it('supports an Xray-wrapped viewer and the legacy reader shape', async () => {
    const r = reader();
    const doc = { numPages: 1, getPage: async () => page(1) };
    r._iframeWindow = {
      wrappedJSObject: { PDFViewerApplication: { pdfViewer: { pdfDocument: doc } } },
    } as unknown as Window;
    expect(await extractBlocksFromReader(r)).toHaveLength(1);
    r._iframeWindow = undefined;
    r._internalReader!._primaryView!._pdfDocument = doc;
    expect(await extractBlocksFromReader(r)).toHaveLength(1);
  });

  it('uses Zotero full text after a bounded wait, preserving blank page indices without fake coordinates', async () => {
    vi.useFakeTimers();
    const getFullText = vi.fn(async () => ({ text: 'First\nParagraph\n\n\f\fLast' }));
    vi.stubGlobal('Zotero', { PDFWorker: { getFullText } });
    const pending = extractBlocksFromReader(reader());
    await vi.advanceTimersByTimeAsync(10000);
    expect(await pending).toEqual([
      { id: 'b0', page: 0, type: 'text', src: 'First' },
      { id: 'b1', page: 0, type: 'text', src: 'Paragraph' },
      { id: 'b2', page: 2, type: 'text', src: 'Last' },
    ]);
    expect(getFullText).toHaveBeenCalledWith(42, null, true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops before translation for an image-only PDF', async () => {
    const r = reader();
    r._internalReader!._primaryView!._pdfDocument = {
      numPages: 1,
      getPage: async () => ({ ...page(1), getTextContent: async () => ({ items: [] }) }),
    };
    vi.stubGlobal('Zotero', { PDFWorker: { getFullText: async () => ({ text: ' \f ' }) } });
    await expect(extractBlocksFromReader(r)).rejects.toThrow(/OCR/);
  });

  it.each(['wait', 'page'])('cancels during %s without running the fallback', async (step) => {
    vi.useFakeTimers();
    const getFullText = vi.fn();
    vi.stubGlobal('Zotero', { PDFWorker: { getFullText } });
    const r = reader();
    if (step === 'page') {
      r._internalReader!._primaryView!._pdfDocument = { numPages: 1, getPage: () => new Promise(() => {}) };
    }
    const controller = new AbortController();
    const pending = extractBlocksFromReader(r, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow('aborted');
    expect(getFullText).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
