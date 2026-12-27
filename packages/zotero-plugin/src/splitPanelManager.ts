import type { PdfJumpTarget, ProgressEvent, TranslatedBlock, ZmtDocument } from '@zmt/core';
import {
  MarkdownPanelView,
  removeGlobalFontStyles,
  type AgentPromptReadyInfo,
  type FormulaRepairTarget,
  type NoticeOptions,
  type PanelDocumentInfo,
  type PanelFiles,
  type PanelViewCallbacks,
  type StepStage,
} from './markdownPanelView';
import { getPluginConfig, setPref } from './prefs';
import type { ZoteroReaderLike } from './zoteroTypes';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SPLITTER_WIDTH = 8;
const MIN_PANE_WIDTH = 240;

export interface SplitPanelCallbacks {
  onRetranslate(tabID: string, refreshParse?: boolean): void;
  onStartTranslate(tabID: string): void;
  onCopyAgentPrompt(tabID: string, refreshParse?: boolean, recopy?: boolean): void;
  onRefreshTranslation(tabID: string): void;
  onOpenDirectory(tabID: string): void;
  onCancel(tabID: string): void;
  onOpenFile(tabID: string): void;
  onOpenSettings(): void;
  onClose(tabID: string): void;
  onToggleFollow(tabID: string, enabled: boolean): void;
  onJumpToBlock(tabID: string, target: PdfJumpTarget): void;
  onRetranslateBlocks?: (tabID: string, blockIds: string[]) => void;
  onRepairFormula?: (tabID: string, target: FormulaRepairTarget) => void;
  onUndoBlockChange?: (tabID: string, blockId: string) => void;
  canUndoBlock?: (tabID: string, blockId: string) => boolean;
  isBlockBusy?: (tabID: string, blockId: string) => boolean;
}

type SavedProp = [string, string];

interface SavedElementStyles {
  el: HTMLElement;
  props: Record<string, SavedProp>;
}

function captureProps(el: HTMLElement, names: string[]): SavedElementStyles {
  const props: Record<string, SavedProp> = {};
  for (const name of names) {
    props[name] = [el.style.getPropertyValue(name), el.style.getPropertyPriority(name)];
  }
  return { el, props };
}

function restoreProps(saved: SavedElementStyles): void {
  for (const [name, [val, prio]] of Object.entries(saved.props)) {
    if (val) {
      saved.el.style.setProperty(name, val, prio);
    } else {
      saved.el.style.removeProperty(name);
    }
  }
}

interface SplitPanelSession {
  tabID: string;
  reader: ZoteroReaderLike;
  parent: HTMLElement;
  pdfIframe: HTMLIFrameElement;
  splitter: HTMLElement;
  panelHost: HTMLElement;
  view: MarkdownPanelView;
  previewFailed?: boolean;
  mode: 'flex' | 'docked';
  savedParent: SavedElementStyles;
  savedPdf: SavedElementStyles;
  ratio: number;
  resizeObserver?: ResizeObserver;
  resizeRaf?: number;
  cleanupDrag?: () => void;
}

export class SplitPanelManager {
  private readonly sessions = new Map<string, SplitPanelSession>();
  private readonly callbacks: SplitPanelCallbacks;

  constructor(_rootURI: string, callbacks: SplitPanelCallbacks) {
    this.callbacks = callbacks;
  }

  public isOpen(tabID: string): boolean {
    return this.sessions.has(tabID);
  }

  public getOpenTabIDs(): string[] {
    return Array.from(this.sessions.keys());
  }

  private detectLayoutMode(parent: HTMLElement, pdfIframe: HTMLIFrameElement, win: Window): 'flex' | 'docked' {
    const tag = parent.tagName.toLowerCase();
    // Stacking XUL containers cannot be safely turned into horizontal flex rows
    if (tag === 'deck' || tag === 'tabpanels' || tag === 'stack') {
      return 'docked';
    }

    const pdfRect = pdfIframe.getBoundingClientRect();
    for (const child of Array.from(parent.children)) {
      if (child === pdfIframe) continue;
      if (child.classList.contains('zmt-splitter') || child.classList.contains('zmt-panel-host')) continue;
      const cs = win.getComputedStyle(child);
      // XUL collapsed="true" sets visibility: collapse (ignore collapsed siblings!)
      if (cs.display === 'none' || cs.visibility !== 'visible') continue;
      const rect = child.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) continue;
      // Only treat strictly vertical siblings (above/below PDF) as blocking horizontal flex
      if (rect.bottom <= pdfRect.top + 4 || rect.top >= pdfRect.bottom - 4) {
        return 'docked';
      }
    }

    return 'flex';
  }

  public open(reader: ZoteroReaderLike, initialTitle?: string): void {
    const existing = this.sessions.get(reader.tabID);
    if (existing && existing.pdfIframe === reader._iframe && existing.panelHost.isConnected) {
      if (initialTitle) existing.view.setTitle(initialTitle, true);
      return;
    }

    const pdfIframe = reader._iframe;
    if (!pdfIframe || !pdfIframe.parentElement) {
      Zotero.debug('[ZoteroMDTranslate] Reader iframe or parent not found for tab ' + reader.tabID);
      return;
    }

    const parent = pdfIframe.parentElement as HTMLElement;
    const ownerDoc = parent.ownerDocument;
    const ownerWin = ownerDoc.defaultView;
    if (!ownerWin) return;

    // Zotero 11 moves the loaded document into a new browser. Reattach just our
    // panel to that browser's parent, preserving its state and pending operations.
    const moving = existing?.reader === reader && existing.pdfIframe !== pdfIframe
      ? existing : undefined;
    const finishMove = moving?.view.prepareWindowMove();
    if (moving) this.releaseLayout(moving);
    else if (existing) this.close(reader.tabID);

    const savedParent = captureProps(parent, [
      'display',
      'flex-direction',
      'align-items',
      'min-width',
      'overflow',
      'position',
    ]);
    const savedPdf = captureProps(pdfIframe, [
      'flex',
      'width',
      'min-width',
      'max-width',
      'margin-right',
      'box-sizing',
    ]);

    const mode = this.detectLayoutMode(parent, pdfIframe, ownerWin);
    const ratio = moving?.ratio ?? getPluginConfig().splitRatio;

    // Draggable vertical splitter with visible grip dots
    const splitter = ownerDoc.createElementNS(HTML_NS, 'div') as HTMLElement;
    splitter.className = 'zmt-splitter';
    splitter.setAttribute('role', 'separator');
    splitter.setAttribute('aria-orientation', 'vertical');
    splitter.title = '拖动调整左右宽度（双击恢复 50/50）';
    splitter.style.cssText = [
      `width: ${SPLITTER_WIDTH}px`,
      `min-width: ${SPLITTER_WIDTH}px`,
      `flex: 0 0 ${SPLITTER_WIDTH}px`,
      'cursor: col-resize',
      'display: flex',
      'align-items: center',
      'justify-content: center',
      'background: rgba(148, 163, 184, 0.16)',
      'border-left: 1px solid rgba(148, 163, 184, 0.35)',
      'border-right: 1px solid rgba(148, 163, 184, 0.35)',
      'box-sizing: border-box',
      'user-select: none',
      'z-index: 20',
      'transition: background 0.12s ease',
    ].join(';');

    const grip = ownerDoc.createElementNS(HTML_NS, 'div') as HTMLElement;
    grip.style.cssText = [
      'width: 2px',
      'height: 36px',
      'border-radius: 999px',
      'background: rgba(100, 116, 139, 0.55)',
      'pointer-events: none',
    ].join(';');
    splitter.appendChild(grip);

    // Shadow DOM host element (NEVER blocked by Gecko jar:file:// iframe CSP)
    const panelHost = moving?.panelHost ?? ownerDoc.createElementNS(HTML_NS, 'div') as HTMLElement;
    panelHost.className = 'zmt-panel-host';
    panelHost.style.cssText = [
      'display: flex',
      'flex-direction: column',
      'height: 100%',
      'min-width: 260px',
      'min-height: 0',
      'overflow: hidden',
      'box-sizing: border-box',
      'z-index: 19',
    ].join(';');

    const tabID = reader.tabID;
    const viewCallbacks: PanelViewCallbacks = {
      onRetranslate: (refreshParse) => this.callbacks.onRetranslate(tabID, refreshParse),
      onStartTranslate: () => this.callbacks.onStartTranslate(tabID),
      onCopyAgentPrompt: (refreshParse, recopy) => this.callbacks.onCopyAgentPrompt(tabID, refreshParse, recopy),
      onRefreshTranslation: () => this.callbacks.onRefreshTranslation(tabID),
      onOpenDirectory: () => this.callbacks.onOpenDirectory(tabID),
      onCancel: () => this.callbacks.onCancel(tabID),
      onOpenFile: () => this.callbacks.onOpenFile(tabID),
      onOpenSettings: () => this.callbacks.onOpenSettings(),
      onClose: () => this.callbacks.onClose(tabID),
      onToggleFollow: (enabled) => this.callbacks.onToggleFollow(tabID, enabled),
      onJumpToBlock: (target) => this.callbacks.onJumpToBlock(tabID, target),
      getCopyMode: () => getPluginConfig().copyMode,
      onRetranslateBlocks: (blockIds) => this.callbacks.onRetranslateBlocks?.(tabID, blockIds),
      onRepairFormula: (target) => this.callbacks.onRepairFormula?.(tabID, target),
      onUndoBlockChange: (blockId) => this.callbacks.onUndoBlockChange?.(tabID, blockId),
      canUndoBlock: (blockId) => Boolean(this.callbacks.canUndoBlock?.(tabID, blockId)),
      isBlockBusy: (blockId) => Boolean(this.callbacks.isBlockBusy?.(tabID, blockId)),
    };
    const view = moving?.view ?? new MarkdownPanelView(panelHost, viewCallbacks);

    const session: SplitPanelSession = {
      tabID,
      reader,
      parent,
      pdfIframe,
      splitter,
      panelHost,
      view,
      mode,
      savedParent,
      savedPdf,
      ratio,
      previewFailed: moving?.previewFailed,
    };

    // IMPORTANT: Never reparent `pdfIframe` (moving an iframe reloads PDF.js state in Gecko).
    if (mode === 'flex') {
      parent.style.setProperty('display', 'flex', 'important');
      parent.style.setProperty('flex-direction', 'row', 'important');
      parent.style.setProperty('align-items', 'stretch', 'important');
      parent.style.setProperty('min-width', '0', 'important');
      parent.style.setProperty('overflow', 'hidden', 'important');

      pdfIframe.insertAdjacentElement('afterend', splitter);
      splitter.insertAdjacentElement('afterend', panelHost);
    } else {
      const parentPos = ownerWin.getComputedStyle(parent).position;
      if (parentPos === 'static') {
        parent.style.setProperty('position', 'relative', 'important');
      }
      splitter.style.setProperty('position', 'absolute', 'important');
      panelHost.style.setProperty('position', 'absolute', 'important');
      parent.appendChild(splitter);
      parent.appendChild(panelHost);
    }

    this.applyLayout(session);
    finishMove?.();

    if (typeof ownerWin.ResizeObserver === 'function') {
      session.resizeObserver = new ownerWin.ResizeObserver(() => {
        this.applyLayout(session);
        this.schedulePdfResize(session, ownerWin);
      });
      session.resizeObserver.observe(parent);
    }

    this.attachDragHandlers(session, ownerDoc, ownerWin);
    this.sessions.set(tabID, session);

    if (initialTitle) view.setTitle(initialTitle);
    view.setFollowState(getPluginConfig().autoFollowSelection);

    Zotero.debug(`[ZoteroMDTranslate] Opened split panel (${mode}) for tab ${tabID}`);
  }

  private computeWidths(parentWidth: number, ratio: number): { leftW: number; panelW: number } {
    const usable = Math.max(parentWidth - SPLITTER_WIDTH, MIN_PANE_WIDTH * 2);
    const minW = Math.min(MIN_PANE_WIDTH, Math.floor(usable / 2));
    const panelW = Math.max(minW, Math.min(usable - minW, Math.round(usable * ratio)));
    const leftW = Math.max(minW, usable - panelW);
    return { leftW, panelW };
  }

  private applyLayout(session: SplitPanelSession): void {
    const parentRect = session.parent.getBoundingClientRect();
    const totalW = Math.max(parentRect.width, 520);
    const { leftW, panelW } = this.computeWidths(totalW, session.ratio);

    if (session.mode === 'flex') {
      // Explicit pixel width on right pane + flex-basis: 0 on PDF guarantees ZERO overlap
      session.pdfIframe.style.setProperty('flex', '1 1 0px', 'important');
      session.pdfIframe.style.setProperty('width', '0px', 'important');
      session.pdfIframe.style.setProperty('min-width', `${MIN_PANE_WIDTH}px`, 'important');
      session.pdfIframe.style.setProperty('max-width', 'none', 'important');
      session.pdfIframe.style.setProperty('box-sizing', 'border-box', 'important');

      session.panelHost.style.setProperty('flex', `0 0 ${panelW}px`, 'important');
      session.panelHost.style.setProperty('width', `${panelW}px`, 'important');
      session.panelHost.style.setProperty('min-width', `${MIN_PANE_WIDTH}px`, 'important');
      session.panelHost.style.setProperty('height', '100%', 'important');
    } else {
      const pdfRect = session.pdfIframe.getBoundingClientRect();
      const top = Math.max(0, Math.round(pdfRect.top - parentRect.top));
      const height = Math.max(120, Math.round(pdfRect.height || parentRect.height));

      // Reserve exact right margin so PDF iframe never sits underneath the panel
      session.pdfIframe.style.setProperty('flex', 'none', 'important');
      session.pdfIframe.style.setProperty('width', `${leftW}px`, 'important');
      session.pdfIframe.style.setProperty('max-width', `${leftW}px`, 'important');
      session.pdfIframe.style.setProperty('min-width', `${MIN_PANE_WIDTH}px`, 'important');
      session.pdfIframe.style.setProperty('margin-right', `${panelW + SPLITTER_WIDTH}px`, 'important');
      session.pdfIframe.style.setProperty('box-sizing', 'border-box', 'important');

      session.splitter.style.setProperty('top', `${top}px`, 'important');
      session.splitter.style.setProperty('right', `${panelW}px`, 'important');
      session.splitter.style.setProperty('height', `${height}px`, 'important');

      session.panelHost.style.setProperty('top', `${top}px`, 'important');
      session.panelHost.style.setProperty('right', '0px', 'important');
      session.panelHost.style.setProperty('width', `${panelW}px`, 'important');
      session.panelHost.style.setProperty('height', `${height}px`, 'important');
    }
  }

  private schedulePdfResize(session: SplitPanelSession, win: Window): void {
    if (session.resizeRaf) return;
    session.resizeRaf = win.requestAnimationFrame(() => {
      session.resizeRaf = undefined;
      try {
        const pdfWin = session.reader._iframeWindow as (Window & { Event?: typeof Event }) | undefined;
        if (pdfWin && typeof pdfWin.dispatchEvent === 'function') {
          const EvCtor = pdfWin.Event ?? (typeof Event !== 'undefined' ? Event : undefined);
          if (EvCtor) pdfWin.dispatchEvent(new EvCtor('resize'));
        }
      } catch {
        // ignore cross-origin/closed frame errors
      }
    });
  }

  private attachDragHandlers(session: SplitPanelSession, doc: Document, win: Window): void {
    let dragging = false;
    let overlay: HTMLElement | null = null;

    const onPointerDown = (e: PointerEvent) => {
      if (dragging || e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      session.splitter.style.background = 'rgba(37, 99, 235, 0.55)';

      // Cover iframes with a transparent overlay so pointermove events aren't swallowed by PDF iframe
      overlay = doc.createElementNS(HTML_NS, 'div') as HTMLElement;
      overlay.style.cssText = 'position: fixed; inset: 0; cursor: col-resize; z-index: 99999; background: transparent;';
      doc.documentElement.appendChild(overlay);
      win.addEventListener('pointermove', onPointerMove);
      win.addEventListener('pointerup', onPointerUp);
      win.addEventListener('pointercancel', onPointerUp);
      win.addEventListener('blur', onPointerUp);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!dragging) return;
      const rect = session.parent.getBoundingClientRect();
      if (rect.width <= 0) return;
      const rightWidth = rect.right - e.clientX;
      const usable = Math.max(rect.width - SPLITTER_WIDTH, 1);
      const rawRatio = rightWidth / usable;
      const minRatio = Math.min(0.45, MIN_PANE_WIDTH / usable);
      const maxRatio = Math.max(0.55, 1 - MIN_PANE_WIDTH / usable);
      session.ratio = Math.min(maxRatio, Math.max(minRatio, rawRatio));
      this.applyLayout(session);
      this.schedulePdfResize(session, win);
    };

    const onPointerUp = () => {
      if (!dragging) return;
      dragging = false;
      session.splitter.style.background = 'rgba(148, 163, 184, 0.16)';
      overlay?.remove();
      overlay = null;
      win.removeEventListener('pointermove', onPointerMove);
      win.removeEventListener('pointerup', onPointerUp);
      win.removeEventListener('pointercancel', onPointerUp);
      win.removeEventListener('blur', onPointerUp);
      setPref('splitRatio', session.ratio.toFixed(3));
      this.schedulePdfResize(session, win);
    };

    const onDoubleClick = () => {
      session.ratio = 0.5;
      this.applyLayout(session);
      setPref('splitRatio', '0.500');
      this.schedulePdfResize(session, win);
    };

    const onEnter = () => {
      if (!dragging) session.splitter.style.background = 'rgba(37, 99, 235, 0.35)';
    };
    const onLeave = () => {
      if (!dragging) session.splitter.style.background = 'rgba(148, 163, 184, 0.16)';
    };

    session.splitter.addEventListener('pointerdown', onPointerDown);
    session.splitter.addEventListener('dblclick', onDoubleClick);
    session.splitter.addEventListener('pointerenter', onEnter);
    session.splitter.addEventListener('pointerleave', onLeave);

    session.cleanupDrag = () => {
      overlay?.remove();
      overlay = null;
      if (session.resizeRaf) {
        win.cancelAnimationFrame(session.resizeRaf);
        session.resizeRaf = undefined;
      }
      session.splitter.removeEventListener('pointerdown', onPointerDown);
      session.splitter.removeEventListener('dblclick', onDoubleClick);
      session.splitter.removeEventListener('pointerenter', onEnter);
      session.splitter.removeEventListener('pointerleave', onLeave);
      win.removeEventListener('pointermove', onPointerMove);
      win.removeEventListener('pointerup', onPointerUp);
      win.removeEventListener('pointercancel', onPointerUp);
      win.removeEventListener('blur', onPointerUp);
    };
  }

  public startRun(tabID: string, configSummary: string): void {
    const session = this.sessions.get(tabID);
    if (!session) return;
    session.previewFailed = false;
    session.view.startRun(configSummary);
  }

  public setStep(tabID: string, stage: StepStage, message: string, current?: number, total?: number): void {
    this.sessions.get(tabID)?.view.setStep(stage, message, current, total);
  }

  public appendLog(tabID: string, level: 'info' | 'warn' | 'error', message: string): void {
    this.sessions.get(tabID)?.view.appendLog(level, message);
  }

  public finishRun(tabID: string, noticeMessage?: string): void {
    this.sessions.get(tabID)?.view.finishRun(noticeMessage);
  }

  public cancelRun(tabID: string, message?: string): void {
    this.sessions.get(tabID)?.view.cancelRun(message);
  }

  public showDocument(tabID: string, doc: ZmtDocument, info?: PanelDocumentInfo): void {
    this.sessions.get(tabID)?.view.showDocument(doc, info);
  }

  public showPartialBlocks(tabID: string, blocks: TranslatedBlock[], title?: string, files?: PanelFiles): void {
    this.sessions.get(tabID)?.view.showPartialBlocks(blocks, title, files);
  }

  public showProgress(tabID: string, event: ProgressEvent, files?: PanelFiles): void {
    const session = this.sessions.get(tabID);
    if (!session) return;
    const { view } = session;
    const stage: StepStage =
      event.stage === 'parsing' || event.stage === 'translating' || event.stage === 'saving' || event.stage === 'done'
        ? event.stage
        : 'saving';
    if (event.ephemeral) {
      view.setStep(stage, event.message, event.current, event.total, true);
    } else {
      view.setStep(stage, event.message, event.current, event.total);
    }
    if (event.partialBlocks?.length && !session.previewFailed) {
      try {
        view.showPartialBlocks(event.partialBlocks, undefined, files);
      } catch {
        // This callback runs between paid requests. Keep translating and retry display after saving.
        session.previewFailed = true;
        view.appendLog('warn', '实时预览暂时不可用，翻译将继续，保存完成后会重新显示译文。');
      }
    }
  }

  public showError(tabID: string, stageLabel: string, message: string, detail?: string, retry?: { label: string; run: () => void }): void {
    this.sessions.get(tabID)?.view.showError(stageLabel, message, detail, retry);
  }

  public showNotice(tabID: string, message: string, options?: NoticeOptions): void {
    this.sessions.get(tabID)?.view.showNotice(message, options);
  }

  public updateBlock(tabID: string, block: TranslatedBlock, options?: { flash?: boolean }): boolean {
    return Boolean(this.sessions.get(tabID)?.view.updateBlock(block, options));
  }

  public setBlockBusy(tabID: string, blockId: string, label: string | null, onCancel?: () => void): void {
    this.sessions.get(tabID)?.view.setBlockBusy(blockId, label, onCancel);
  }

  public showAgentPromptReady(tabID: string, info: AgentPromptReadyInfo): void {
    this.sessions.get(tabID)?.view.showAgentPromptReady(info);
  }

  public hideAgentPromptReady(tabID: string): void {
    this.sessions.get(tabID)?.view.hideAgentPromptReady();
  }

  public highlightBlock(tabID: string, blockId: string): void {
    this.sessions.get(tabID)?.view.highlightBlock(blockId);
  }

  public setFollowState(tabID: string, enabled: boolean): void {
    this.sessions.get(tabID)?.view.setFollowState(enabled);
  }

  public close(tabID: string): void {
    const session = this.sessions.get(tabID);
    if (!session) return;
    session.view.destroy();
    this.releaseLayout(session);
    const win = session.parent.ownerDocument.defaultView;
    if (win && !win.closed && session.pdfIframe.isConnected) this.schedulePdfResize(session, win);
  }

  private releaseLayout(session: SplitPanelSession): void {
    this.sessions.delete(session.tabID);
    session.cleanupDrag?.();
    session.resizeObserver?.disconnect();
    session.splitter.remove();
    session.panelHost.remove();

    restoreProps(session.savedParent);
    restoreProps(session.savedPdf);

    if (![...this.sessions.values()].some(s => s.parent.ownerDocument === session.parent.ownerDocument)) {
      removeGlobalFontStyles(session.parent.ownerDocument);
    }
  }

  public destroyAll(): void {
    const docs = new Set<Document>();
    for (const tabID of Array.from(this.sessions.keys())) {
      const s = this.sessions.get(tabID);
      if (s) docs.add(s.parent.ownerDocument);
      this.close(tabID);
    }
    for (const doc of docs) {
      removeGlobalFontStyles(doc);
    }
  }
}
