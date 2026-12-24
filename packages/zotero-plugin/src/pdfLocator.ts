import {
  matchTextToPageSpans,
  norm1000ToPdfRect,
  pdfJsRectToNorm1000,
  type BBox,
  type PageSpanItem,
  type PdfJumpTarget,
} from '@zmt/core';
import { safeClearTimeout, safeSetTimeout, safeSleep } from './runtimeCompat';
import type { PdfDocumentLike, PdfPageViewLike, PdfViewerLike, ZoteroReaderLike } from './zoteroTypes';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const HIGHLIGHT_ATTR = 'data-zmt-locator-hl';
const HIGHLIGHT_FADE_MS = 1800;
const HIGHLIGHT_REMOVE_MS = 2500;
const MAX_SEARCH_PAGES = 30;
const PAGE_READY_ATTEMPTS = 36;
const PAGE_READY_DELAY_MS = 40;

interface ViewerAppLike {
  pdfDocument?: PdfDocumentLike;
  pdfViewer?: PdfViewerLike;
}

interface ViewerWindowLike {
  wrappedJSObject?: ViewerWindowLike;
  PDFViewerApplication?: ViewerAppLike;
  document?: Document;
}

export interface PdfViewerContext {
  viewerWin: Window;
  viewerDoc: Document;
  app?: ViewerAppLike;
  pdfViewer?: PdfViewerLike;
  pdfDoc?: PdfDocumentLike;
}

function isValidPdfDoc(doc?: PdfDocumentLike): doc is PdfDocumentLike {
  return !!doc && Number.isInteger(doc.numPages) && doc.numPages > 0 && typeof doc.getPage === 'function';
}

function unwrapViewerWindow(win?: Window | null): PdfViewerContext | undefined {
  const viewer = win as ViewerWindowLike | undefined;
  if (!viewer) return undefined;
  // Gecko Xray wrappers can hide globals defined by PDF.js viewer script.
  for (const unwrap of [true, false]) {
    try {
      const target = unwrap ? viewer.wrappedJSObject : viewer;
      const app = target?.PDFViewerApplication;
      if (app) {
        const pdfDoc = isValidPdfDoc(app.pdfDocument)
          ? app.pdfDocument
          : isValidPdfDoc(app.pdfViewer?.pdfDocument)
            ? app.pdfViewer?.pdfDocument
            : undefined;
        const viewerDoc = target?.document ?? win?.document;
        if (viewerDoc) {
          return {
            viewerWin: win!,
            viewerDoc,
            app,
            pdfViewer: app.pdfViewer,
            pdfDoc,
          };
        }
      }
    } catch {
      // Viewer frame may be navigating or torn down
    }
  }
  return undefined;
}

export function findPdfViewerContext(reader: ZoteroReaderLike): PdfViewerContext | undefined {
  const view = reader._internalReader?._primaryView;
  const candidates: Array<Window | null | undefined> = [
    view?._iframeWindow,
    view?._iframe?.contentWindow,
    reader._iframeWindow,
    reader._iframe?.contentWindow,
  ];
  for (const win of candidates) {
    const ctx = unwrapViewerWindow(win);
    if (ctx) return ctx;
  }
  if (isValidPdfDoc(view?._pdfDocument) && reader._iframeWindow?.document) {
    return {
      viewerWin: reader._iframeWindow,
      viewerDoc: reader._iframeWindow.document,
      pdfDoc: view._pdfDocument,
    };
  }
  return undefined;
}

function validViewBox(raw: unknown): [number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length < 4) return null;
  const nums = [Number(raw[0]), Number(raw[1]), Number(raw[2]), Number(raw[3])];
  if (nums.some((n) => !Number.isFinite(n))) return null;
  if (nums[2] - nums[0] <= 0 || nums[3] - nums[1] <= 0) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

export function getReaderPageViewBox(
  reader: ZoteroReaderLike,
  pageIndex: number
): [number, number, number, number] | null {
  try {
    const ctx = findPdfViewerContext(reader);
    const pageView = ctx?.pdfViewer?.getPageView?.(pageIndex);
    const vb = validViewBox(pageView?.viewport?.viewBox) ?? validViewBox(pageView?.pdfPage?.view);
    if (vb) return vb;
    if (pageView?.viewport && pageView.viewport.width > 0 && pageView.viewport.height > 0) {
        const { width, height, rotation } = pageView.viewport;
        return rotation && Math.abs(rotation) % 180 === 90 ? [0, 0, height, width] : [0, 0, width, height];
    }
  } catch {
    // ignore cross-frame/unready view errors
  }
  return null;
}

interface HighlightHandle {
  el: HTMLElement;
  fadeTimer: unknown;
  removeTimer: unknown;
}

export interface JumpResult {
  tier: 1 | 2 | 3 | 4;
  page: number;
  bbox?: BBox;
}

interface LocatorDeps {
  sleepImpl?: (ms: number) => Promise<void>;
  setTimeoutImpl?: (fn: () => void, ms: number) => unknown;
  clearTimeoutImpl?: (id: unknown) => void;
}

/**
 * Four-tier PDF paragraph locator for Zotero 7–10:
 * - Tier 1: Direct norm1000 bbox -> real viewBox/viewport conversion -> smooth scroll + temporary highlight
 * - Tier 2: Missing bbox -> match block `src` against target page's PDF.js textContent spans
 * - Tier 3: Missing bbox & default page 0 -> scan first N pages for high-confidence match
 * - Tier 4: Fallback -> whole-page `reader.navigate({ pageIndex })`
 */
export class PdfLocator {
  private readonly seqByTab = new Map<string, number>();
  private readonly activeHighlights = new Map<string, HighlightHandle>();
  private readonly pageSpanCache = new Map<string, Map<number, { viewBox: [number, number, number, number]; spans: PageSpanItem[] }>>();
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly setTimeoutImpl: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutImpl: (id: unknown) => void;

  constructor(deps: LocatorDeps = {}) {
    this.sleepImpl = deps.sleepImpl ?? ((ms) => safeSleep(ms));
    this.setTimeoutImpl = deps.setTimeoutImpl ?? safeSetTimeout;
    this.clearTimeoutImpl = deps.clearTimeoutImpl ?? safeClearTimeout;
  }

  private clearHighlight(tabID: string): void {
    const existing = this.activeHighlights.get(tabID);
    if (!existing) return;
    this.activeHighlights.delete(tabID);
    this.clearTimeoutImpl(existing.fadeTimer);
    this.clearTimeoutImpl(existing.removeTimer);
    try {
      existing.el.remove();
    } catch {
      // ignore if viewer page DOM was already recycled
    }
  }

  public clearTab(tabID: string): void {
    this.seqByTab.set(tabID, (this.seqByTab.get(tabID) ?? 0) + 1);
    this.clearHighlight(tabID);
    this.pageSpanCache.delete(tabID);
  }

  public destroy(): void {
    for (const tabID of Array.from(this.activeHighlights.keys())) {
      this.clearHighlight(tabID);
    }
    this.seqByTab.clear();
    this.pageSpanCache.clear();
  }

  private async getPageSpans(
    tabID: string,
    pdfDoc: PdfDocumentLike,
    pageIndex: number
  ): Promise<{ viewBox: [number, number, number, number]; spans: PageSpanItem[] } | null> {
    if (pageIndex < 0 || pageIndex >= pdfDoc.numPages) return null;
    let tabCache = this.pageSpanCache.get(tabID);
    if (!tabCache) {
      tabCache = new Map();
      this.pageSpanCache.set(tabID, tabCache);
    }
    const cached = tabCache.get(pageIndex);
    if (cached) return cached;

    try {
      const rawPage = await pdfDoc.getPage(pageIndex + 1);
      const page = rawPage.wrappedJSObject ?? rawPage;
      const box = validViewBox(page.view);
      const viewport = page.getViewport({ scale: 1, rotation: 0 });
      const viewBox: [number, number, number, number] =
        box ?? [0, 0, viewport.width > 0 ? viewport.width : 612, viewport.height > 0 ? viewport.height : 792];
      const pageW = viewBox[2] - viewBox[0];
      const pageH = viewBox[3] - viewBox[1];

      const textContent = await page.getTextContent();
      const spans: PageSpanItem[] = [];
      for (const raw of textContent.items) {
        const str = typeof raw.str === 'string' ? raw.str : '';
        if (!str.trim()) continue;
        const matrix = raw.transform;
        if (!Array.isArray(matrix) && !ArrayBuffer.isView(matrix)) continue;
        const t = Array.from(matrix as ArrayLike<number>, Number);
        if (t.length < 6 || !t.every(Number.isFinite)) continue;
        const tx = t[4] - viewBox[0];
        const ty = t[5] - viewBox[1];
        const h = typeof raw.height === 'number' && raw.height > 0 ? raw.height : Math.abs(t[3] || t[0] || 10);
        const w = typeof raw.width === 'number' && raw.width > 0 ? raw.width : Math.max(h * 0.5 * str.length, 1);
        spans.push({
          text: str,
          bbox: pdfJsRectToNorm1000([tx, ty, tx + w, ty + h], pageW, pageH),
        });
      }

      const entry = { viewBox, spans };
      tabCache.set(pageIndex, entry);
      return entry;
    } catch {
      return null;
    }
  }

  private async waitForPageView(
    tabID: string,
    seq: number,
    pdfViewer: PdfViewerLike,
    pageIndex: number
  ): Promise<PdfPageViewLike | null> {
    for (let i = 0; i < PAGE_READY_ATTEMPTS; i++) {
      if ((this.seqByTab.get(tabID) ?? 0) !== seq) return null;
      try {
        const pv = pdfViewer.getPageView?.(pageIndex);
        if (pv?.div) {
          const rect = pv.div.getBoundingClientRect?.();
          if ((rect && rect.height > 10 && rect.width > 10) || pv.div.clientHeight > 10) {
            return pv;
          }
        }
      } catch {
        // page view not yet ready
      }
      await this.sleepImpl(PAGE_READY_DELAY_MS);
    }
    return null;
  }

  private computePercentAndPixelBox(
    bbox: BBox,
    pageView: PdfPageViewLike,
    fallbackViewBox: [number, number, number, number] | null
  ): null | {
    pctLeft: number;
    pctTop: number;
    pctWidth: number;
    pctHeight: number;
    pxLeft: number;
    pxTop: number;
    pxWidth: number;
    pxHeight: number;
    divW: number;
    divH: number;
  } {
    const div = pageView.div!;
    const rect = div.getBoundingClientRect?.();
    const divW = (rect?.width && rect.width > 0 ? rect.width : div.clientWidth) || 1;
    const divH = (rect?.height && rect.height > 0 ? rect.height : div.clientHeight) || 1;

    const vp = pageView.viewport;
    // Stored boxes are unrotated crop-box coordinates. Prefer PDF.js below.
    const rotation = ((vp?.rotation ?? pageView.pdfPage?.rotate ?? 0) % 360 + 360) % 360;
    const [l, t, r, b] = bbox;
    const fallback = rotation === 90 ? [1000 - b, l, 1000 - t, r]
      : rotation === 180 ? [1000 - r, 1000 - b, 1000 - l, 1000 - t]
      : rotation === 270 ? [t, 1000 - r, b, 1000 - l] : bbox;
    if (rotation % 90 || !fallback.every(Number.isFinite) || r <= l || b <= t) return null;
    let pctLeft = fallback[0] / 10;
    let pctTop = fallback[1] / 10;
    let pctWidth = Math.max(2, (fallback[2] - fallback[0]) / 10);
    let pctHeight = Math.max(1.2, (fallback[3] - fallback[1]) / 10);
    const vb = validViewBox(vp?.viewBox) ?? validViewBox(pageView.pdfPage?.view) ?? fallbackViewBox;
    if (vp && vb && typeof vp.convertToViewportRectangle === 'function') {
      try {
        const pdfRect = norm1000ToPdfRect(bbox, vb);
        const vpRect = vp.convertToViewportRectangle(pdfRect);
        const x0 = Math.min(vpRect[0], vpRect[2]);
        const x1 = Math.max(vpRect[0], vpRect[2]);
        const y0 = Math.min(vpRect[1], vpRect[3]);
        const y1 = Math.max(vpRect[1], vpRect[3]);
        if (vp.width > 0 && vp.height > 0 && [x0, y0, x1, y1].every(Number.isFinite) && x1 > x0 && y1 > y0) {
          pctLeft = Math.max(0, Math.min(98, (x0 / vp.width) * 100));
          pctTop = Math.max(0, Math.min(98, (y0 / vp.height) * 100));
          pctWidth = Math.max(2, Math.min(100 - pctLeft, ((x1 - x0) / vp.width) * 100));
          pctHeight = Math.max(1.2, Math.min(100 - pctTop, ((y1 - y0) / vp.height) * 100));
        }
      } catch {
        // Use the rotation-aware normalized fallback.
      }
    }

    return {
      pctLeft,
      pctTop,
      pctWidth,
      pctHeight,
      pxLeft: (pctLeft / 100) * divW,
      pxTop: (pctTop / 100) * divH,
      pxWidth: (pctWidth / 100) * divW,
      pxHeight: (pctHeight / 100) * divH,
      divW,
      divH,
    };
  }

  private scrollContainerToBox(
    container: HTMLElement,
    pageDiv: HTMLElement,
    box: { pxLeft: number; pxTop: number; pxWidth: number; pxHeight: number }
  ): void {
    const cRect = container.getBoundingClientRect?.();
    const pRect = pageDiv.getBoundingClientRect?.();
    const viewH = container.clientHeight || cRect?.height || 0;
    const viewW = container.clientWidth || cRect?.width || 0;

    let targetScrollTop = container.scrollTop;
    let targetScrollLeft = container.scrollLeft;

    if (cRect && pRect && viewH > 0) {
      const boxTopInContainer = pRect.top - cRect.top + container.scrollTop + box.pxTop;
      targetScrollTop = Math.max(0, boxTopInContainer - Math.round(viewH * 0.25));
    } else if (typeof pageDiv.offsetTop === 'number' && viewH > 0) {
      targetScrollTop = Math.max(0, pageDiv.offsetTop + box.pxTop - Math.round(viewH * 0.25));
    }

    // Horizontal alignment for zoomed-in two-column PDFs
    if (viewW > 0 && cRect && pRect && container.scrollWidth > viewW + 4) {
      const boxLeftInContainer = pRect.left - cRect.left + container.scrollLeft + box.pxLeft;
      const boxRightInContainer = boxLeftInContainer + box.pxWidth;
      const visibleLeft = container.scrollLeft;
      const visibleRight = container.scrollLeft + viewW;
      if (boxLeftInContainer < visibleLeft + 16 || boxRightInContainer > visibleRight - 16) {
        const boxCenterX = boxLeftInContainer + box.pxWidth / 2;
        targetScrollLeft = Math.max(0, Math.min(container.scrollWidth - viewW, boxCenterX - viewW / 2));
      }
    }

    if (typeof container.scrollTo === 'function') {
      try {
        container.scrollTo({
          top: targetScrollTop,
          left: targetScrollLeft,
          behavior: 'smooth',
        });
        return;
      } catch {
        // fallback to direct property assignment
      }
    }
    container.scrollTop = targetScrollTop;
    container.scrollLeft = targetScrollLeft;
  }

  private showTemporaryHighlight(
    tabID: string,
    pageDiv: HTMLElement,
    box: { pctLeft: number; pctTop: number; pctWidth: number; pctHeight: number }
  ): void {
    this.clearHighlight(tabID);
    const doc = pageDiv.ownerDocument;
    if (!doc) return;

    // Remove any orphaned highlight elements from prior sessions on the same page
    try {
      pageDiv.querySelectorAll?.(`[${HIGHLIGHT_ATTR}]`).forEach((n) => n.remove());
    } catch {
      // ignore
    }

    const padX = 0.6;
    const padY = 0.4;
    const left = Math.max(0, box.pctLeft - padX);
    const top = Math.max(0, box.pctTop - padY);
    const width = Math.min(100 - left, box.pctWidth + padX * 2);
    const height = Math.min(100 - top, box.pctHeight + padY * 2);

    const hl = doc.createElementNS(HTML_NS, 'div') as HTMLElement;
    hl.className = 'zmt-pdf-locator-highlight';
    hl.setAttribute(HIGHLIGHT_ATTR, '1');
    hl.style.cssText = [
      'position: absolute',
      `left: ${left.toFixed(2)}%`,
      `top: ${top.toFixed(2)}%`,
      `width: ${width.toFixed(2)}%`,
      `height: ${height.toFixed(2)}%`,
      'background: rgba(37, 99, 235, 0.16)',
      'border: 2px solid rgba(37, 99, 235, 0.72)',
      'border-radius: 4px',
      'box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14)',
      'pointer-events: none',
      'z-index: 40',
      'opacity: 1',
      'transition: opacity 0.6s ease-out',
      'box-sizing: border-box',
    ].join(';');

    pageDiv.appendChild(hl);

    const fadeTimer = this.setTimeoutImpl(() => {
      try {
        hl.style.opacity = '0';
      } catch {
        // ignore
      }
    }, HIGHLIGHT_FADE_MS);

    const removeTimer = this.setTimeoutImpl(() => {
      const cur = this.activeHighlights.get(tabID);
      if (cur?.el === hl) this.activeHighlights.delete(tabID);
      try {
        hl.remove();
      } catch {
        // ignore
      }
    }, HIGHLIGHT_REMOVE_MS);

    this.activeHighlights.set(tabID, { el: hl, fadeTimer, removeTimer });
  }

  public async jumpToBlock(reader: ZoteroReaderLike, target: PdfJumpTarget): Promise<JumpResult> {
    const tabID = reader.tabID;
    const seq = (this.seqByTab.get(tabID) ?? 0) + 1;
    this.seqByTab.set(tabID, seq);
    this.clearHighlight(tabID);

    let targetPage = Math.max(0, Math.floor(Number.isFinite(target.page) ? target.page : 0));
    let resolvedBBox: BBox | undefined = target.bbox;
    let tier: 1 | 2 | 3 | 4 = resolvedBBox ? 1 : 4;
    let fallbackViewBox: [number, number, number, number] | null = null;

    const ctx = findPdfViewerContext(reader);

    // Tier 2: missing bbox on target page -> match `src` against PDF.js textContent spans
    if (!resolvedBBox && target.src?.trim() && ctx?.pdfDoc) {
      const pageData = await this.getPageSpans(tabID, ctx.pdfDoc, targetPage);
      if ((this.seqByTab.get(tabID) ?? 0) !== seq) {
        return { tier: 4, page: targetPage };
      }
      if (pageData) {
        fallbackViewBox = pageData.viewBox;
        const hit = matchTextToPageSpans(target.src, pageData.spans);
        if (hit) {
          resolvedBBox = hit.bbox;
          tier = 2;
        }
      }
    }

    // Tier 3: missing bbox AND default page 0 (e.g. external Agent markdown without page numbers)
    if (!resolvedBBox && targetPage === 0 && target.src?.trim() && ctx?.pdfDoc) {
      const limit = Math.min(ctx.pdfDoc.numPages, MAX_SEARCH_PAGES);
      let best: { page: number; bbox: BBox; score: number; viewBox: [number, number, number, number] } | null = null;
      for (let p = 1; p < limit; p++) {
        if ((this.seqByTab.get(tabID) ?? 0) !== seq) {
          return { tier: 4, page: targetPage };
        }
        const pageData = await this.getPageSpans(tabID, ctx.pdfDoc, p);
        if (!pageData) continue;
        const hit = matchTextToPageSpans(target.src, pageData.spans);
        if (hit && hit.score >= 0.55 && (!best || hit.score > best.score)) {
          best = { page: p, bbox: hit.bbox, score: hit.score, viewBox: pageData.viewBox };
          if (hit.score >= 0.92) break;
        }
      }
      if (best) {
        targetPage = best.page;
        resolvedBBox = best.bbox;
        fallbackViewBox = best.viewBox;
        tier = 3;
      }
    }

    if ((this.seqByTab.get(tabID) ?? 0) !== seq) {
      return { tier, page: targetPage, bbox: resolvedBBox };
    }

    // Always navigate to the target physical page first so PDF.js mounts/scrolls it into view
    const navigateToPage = (withPositionRect?: [number, number, number, number]) => {
      if (typeof reader.navigate !== 'function') return;
      if (withPositionRect) {
        reader.navigate({
          pageIndex: targetPage,
          position: { pageIndex: targetPage, rects: [withPositionRect] },
        });
      } else {
        reader.navigate({ pageIndex: targetPage });
      }
    };

    if (!resolvedBBox) {
      navigateToPage();
      return { tier: 4, page: targetPage };
    }

    const pdfViewer = ctx?.pdfViewer;
    if (!pdfViewer || !pdfViewer.container || typeof pdfViewer.getPageView !== 'function') {
      const vb = fallbackViewBox ?? getReaderPageViewBox(reader, targetPage);
      if (!vb) { navigateToPage(); return { tier: 4, page: targetPage }; }
      navigateToPage(norm1000ToPdfRect(resolvedBBox, vb));
      return { tier, page: targetPage, bbox: resolvedBBox };
    }

    navigateToPage();
    const pageView = await this.waitForPageView(tabID, seq, pdfViewer, targetPage);
    if ((this.seqByTab.get(tabID) ?? 0) !== seq) {
      return { tier, page: targetPage, bbox: resolvedBBox };
    }

    if (!pageView?.div) {
      const vb = fallbackViewBox ?? getReaderPageViewBox(reader, targetPage);
      if (!vb) return { tier: 4, page: targetPage };
      navigateToPage(norm1000ToPdfRect(resolvedBBox, vb));
      return { tier, page: targetPage, bbox: resolvedBBox };
    }

    const box = this.computePercentAndPixelBox(resolvedBBox, pageView, fallbackViewBox);
    if (!box) return { tier: 4, page: targetPage };
    this.scrollContainerToBox(pdfViewer.container, pageView.div, box);
    this.showTemporaryHighlight(tabID, pageView.div, box);

    return { tier, page: targetPage, bbox: resolvedBBox };
  }
}
