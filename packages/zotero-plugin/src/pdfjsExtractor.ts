import {
  groupPdfJsTextItemsToBlocks,
  type PdfJsPageInput,
  type PdfJsTextItemLike,
  type ProgressEvent,
  type SourceBlock,
} from '@zmt/core';
import { raceWithAbort, safeSleep } from './runtimeCompat';
import type { PdfDocumentLike, ZoteroReaderLike } from './zoteroTypes';

interface ViewerWindow {
  wrappedJSObject?: ViewerWindow;
  PDFViewerApplication?: {
    pdfDocument?: PdfDocumentLike;
    pdfViewer?: { pdfDocument?: PdfDocumentLike };
  };
}

interface ExtractOptions {
  signal?: AbortSignal;
  onProgress?: (event: ProgressEvent) => void;
}

function validDocument(doc?: PdfDocumentLike): doc is PdfDocumentLike {
  return !!doc && Number.isInteger(doc.numPages) && doc.numPages > 0 && typeof doc.getPage === 'function';
}

function documentInWindow(win?: Window | null): PdfDocumentLike | undefined {
  const viewer = win as ViewerWindow | undefined;
  if (!viewer) return;
  // Gecko Xray wrappers can hide globals defined by the viewer script.
  for (const unwrap of [true, false]) {
    try {
      const app = (unwrap ? viewer.wrappedJSObject : viewer)?.PDFViewerApplication;
      if (validDocument(app?.pdfDocument)) return app.pdfDocument;
      if (validDocument(app?.pdfViewer?.pdfDocument)) return app.pdfViewer.pdfDocument;
    } catch {
      // The browsing context might be getting replaced as the reader loads.
    }
  }
}

function findPdfDocument(reader: ZoteroReaderLike): PdfDocumentLike | undefined {
  // In Zotero 10 the outer reader contains a second iframe for pdf/web/viewer.html.
  const view = reader._internalReader?._primaryView;
  const inner = documentInWindow(view?._iframeWindow) ?? documentInWindow(view?._iframe?.contentWindow);
  if (inner) return inner;
  if (validDocument(view?._pdfDocument)) return view._pdfDocument;
  return documentInWindow(reader._iframeWindow) ?? documentInWindow(reader._iframe?.contentWindow);
}

async function readPages(reader: ZoteroReaderLike, { signal, onProgress }: ExtractOptions) {
  let pdfDoc = findPdfDocument(reader);
  if (!pdfDoc) {
    onProgress?.({ stage: 'parsing', message: '正在等待 PDF.js 加载当前文档…' });
    // A reader can be returned before either the view or its PDF is ready.
    for (let attempt = 0; !pdfDoc && attempt < 50; attempt++) {
      await safeSleep(200, signal);
      pdfDoc = findPdfDocument(reader);
    }
  }
  if (!pdfDoc) throw new Error('等待 10 秒后仍无法访问阅读器中的 PDF.js 文档。');

  const pages: PdfJsPageInput[] = [];
  const total = pdfDoc.numPages;
  for (let pageNum = 1; pageNum <= total; pageNum++) {
    if (signal?.aborted) throw new Error('Operation aborted');
    // Awaiting getPage() crosses back into the plugin sandbox. Even when pdfDoc
    // is already unwrapped, Gecko gives us a new Xray hiding PDFPageProxy methods.
    const rawPage = await raceWithAbort(pdfDoc.getPage(pageNum), signal);
    const page = rawPage.wrappedJSObject ?? rawPage;
    // Text transforms use the unscaled PDF coordinate system, relative to the page's crop box.
    const box = page.view;
    const [left, bottom] = box ?? [0, 0];
    const { width, height } = box
      ? { width: box[2] - left, height: box[3] - bottom }
        : page.getViewport({ scale: 1, rotation: 0 });
    const textContent = await raceWithAbort(page.getTextContent(), signal);
    const items: PdfJsTextItemLike[] = [];

    for (const raw of textContent.items) {
      if (typeof raw.str !== 'string') continue;
      const matrix = raw.transform;
      if (!Array.isArray(matrix) && !ArrayBuffer.isView(matrix)) continue;
      const transform = Array.from(matrix as ArrayLike<number>, Number);
      if (transform.length < 6 || !transform.every(Number.isFinite)) continue;
      transform[4] -= left;
      transform[5] -= bottom;
      items.push({
        str: raw.str,
        transform,
        width: typeof raw.width === 'number' ? raw.width : 0,
        height: typeof raw.height === 'number' ? raw.height : undefined,
        hasEOL: Boolean(raw.hasEOL),
      });
    }

    pages.push({ pageIndex: pageNum - 1, pageWidth: width, pageHeight: height, items });
    if (pageNum === 1 || pageNum % 10 === 0 || pageNum === total) {
      onProgress?.({ stage: 'parsing', message: 'PDF.js 已读取 ' + pageNum + '/' + total + ' 页', current: pageNum, total });
    }
  }
  const blocks = groupPdfJsTextItemsToBlocks(pages);
  const found = new Set(blocks.map(b => b.page));
  const empty = pages.filter(p => !found.has(p.pageIndex)).map(p => p.pageIndex + 1);
  if (empty.length) {
    const nums = empty.slice(0, 20).join('、') + (empty.length > 20 ? `等 ${empty.length}` : '');
    onProgress?.({ stage: 'parsing', message: `PDF.js 第 ${nums} 页未提取到可用文本，可能为空白、图片或扫描页。未自动调用 OCR。` });
  }
  return blocks;
}

export async function extractBlocksFromReader(
  reader: ZoteroReaderLike,
  options: ExtractOptions = {}
): Promise<SourceBlock[]> {
  const { signal, onProgress } = options;
  if (signal?.aborted) throw new Error('Operation aborted');
  let reason: string;
  try {
    const blocks = await readPages(reader, options);
    if (blocks.length) return blocks;
    reason = 'PDF.js 未提取到可用文本。';
  } catch (err) {
    if (signal?.aborted) throw err;
    reason = err instanceof Error ? err.message : String(err);
  }

  if (typeof Zotero.PDFWorker?.getFullText === 'function') {
    onProgress?.({ stage: 'parsing', message: reason + ' 正在使用 Zotero 本地全文提取，结果不含段落坐标。' });
    try {
      const { text } = await raceWithAbort(Zotero.PDFWorker.getFullText(reader.itemID, null, true), signal);
      const blocks: SourceBlock[] = [];
      // Zotero's document worker separates pages with form feeds, paragraphs with newlines.
      for (const [page, content] of text.split('\f').entries()) {
        for (const line of content.split(/\r?\n/)) {
          const src = line.trim();
          if (src) blocks.push({ id: 'b' + blocks.length, page, type: 'text', src });
        }
      }
      if (blocks.length) return blocks;
      reason += ' Zotero 本地全文提取也未发现文本，扫描件需要 OCR。';
    } catch (err) {
      if (signal?.aborted) throw err;
      reason += ' Zotero 本地全文提取失败，' + (err instanceof Error ? err.message : String(err));
    }
  }
  throw new Error(reason + ' 请检查 PDF 是否可读，或切换至 MinerU。');
}
