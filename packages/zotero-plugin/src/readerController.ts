import {
  assembleZmtFromTranslatedBlocks,
  matchSelectionToBlock,
  normalizeMinerUBaseUrl,
  OpenAITranslator,
  pdfJsRectToNorm1000,
  resolveChatCompletionsUrl,
  translatePdfToZmtDocument,
  type BBox,
  type ZmtDocument,
} from '@zmt/core';
import { getPaperContext, getPdfContext, loadTranslation, resolvePdfItem, saveTranslation } from './attachmentStore';
import { createMinerUParser } from './mineruDownload';
import { extractBlocksFromReader } from './pdfjsExtractor';
import { getPluginConfig, setPref } from './prefs';
import {
  createAbortController,
  safeClearTimeout,
  safeSetTimeout,
  safeSleep,
  toLocalUint8Array,
  type CompatAbortController,
} from './runtimeCompat';
import { SplitPanelManager } from './splitPanelManager';
import { zoteroFetch } from './zoteroFetch';
import type { ZoteroItemLike, ZoteroReaderLike } from './zoteroTypes';

const HTML_NS = 'http://www.w3.org/1999/xhtml';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export class ReaderController {
  private readonly pluginID: string;
  private readonly splitManager: SplitPanelManager;
  private readonly docsByTab = new Map<string, { doc: ZmtDocument; filePath: string; title: string }>();
  private readonly activeJobs = new Map<string, CompatAbortController>();
  private readonly mouseUpCleanups = new Map<string, () => void>();
  private readonly menuIDs: string[] = [];

  private toolbarListener?: (event: Record<string, unknown>) => void;
  private popupListener?: (event: Record<string, unknown>) => void;

  constructor(pluginID: string, rootURI: string, onOpenSettings: () => void) {
    this.pluginID = pluginID;
    this.splitManager = new SplitPanelManager(rootURI, {
      onRetranslate: (tabID, refreshParse) => {
        const reader = Zotero.Reader.getByTabID(tabID);
        if (reader) void this.runTranslationForReader(reader, { forceRetranslate: true, refreshParse });
      },
      onStartTranslate: (tabID) => {
        const reader = Zotero.Reader.getByTabID(tabID);
        if (reader) void this.runTranslationForReader(reader, { forceRetranslate: false });
      },
      onCancel: (tabID) => {
        const controller = this.activeJobs.get(tabID);
        if (controller) {
          controller.abort();
          this.splitManager.appendLog(tabID, 'warn', '正在中断当前翻译任务...');
        }
      },
      onOpenFile: (tabID) => {
        const cached = this.docsByTab.get(tabID);
        if (cached?.filePath) {
          try {
            Zotero.launchFile(cached.filePath);
          } catch (err) {
            this.splitManager.showError(tabID, '打开文件', err instanceof Error ? err.message : String(err));
            Zotero.logError(err);
          }
        }
      },
      onOpenSettings,
      onClose: (tabID) => {
        this.splitManager.close(tabID);
      },
      onToggleFollow: (_tabID, enabled) => {
        setPref('autoFollowSelection', enabled);
        for (const id of this.splitManager.getOpenTabIDs()) {
          this.splitManager.setFollowState(id, enabled);
        }
      },
      onJumpToPage: (tabID, pageIndex) => {
        const reader = Zotero.Reader.getByTabID(tabID);
        if (reader && typeof reader.navigate === 'function') {
          reader.navigate({ pageIndex });
        }
      },
    });
  }

  public register(): void {
    this.toolbarListener = (event) => this.handleRenderToolbar(event);
    this.popupListener = (event) => this.handleRenderTextSelectionPopup(event);

    Zotero.Reader.registerEventListener('renderToolbar', this.toolbarListener, this.pluginID);
    Zotero.Reader.registerEventListener('renderTextSelectionPopup', this.popupListener, this.pluginID);

    if (Zotero.MenuManager?.registerMenu) {
      try {
        const id = Zotero.MenuManager.registerMenu({
          menuID: 'zmt-item-context-translate',
          pluginID: this.pluginID,
          target: 'main/library/item',
          menus: [
            {
              menuType: 'menuitem',
              onShowing: (_event: unknown, context: { setVisible?: (v: boolean) => void }) => {
                context.setVisible?.(true);
              },
              onCreated: (el: HTMLElement) => {
                el.setAttribute('label', '打开 / 生成 MD 译文（分屏）');
              },
              onCommand: async (_event: unknown, context: { items?: ZoteroItemLike[] }) => {
                const item = context.items?.[0] ?? Zotero.Items.getSelectedItems?.()?.[0];
                if (!item) return;
                await this.openForItem(item);
              },
            },
          ],
        });
        if (id) this.menuIDs.push(id);
      } catch (err) {
        Zotero.debug('[ZoteroMDTranslate] MenuManager registration skipped: ' + err);
      }
    }
  }

  public unregister(): void {
    for (const controller of this.activeJobs.values()) {
      controller.abort();
    }
    this.activeJobs.clear();

    if (this.toolbarListener && Zotero.Reader.unregisterEventListener) {
      Zotero.Reader.unregisterEventListener('renderToolbar', this.toolbarListener);
    }
    if (this.popupListener && Zotero.Reader.unregisterEventListener) {
      Zotero.Reader.unregisterEventListener('renderTextSelectionPopup', this.popupListener);
    }
    for (const id of this.menuIDs) {
      try {
        Zotero.MenuManager?.unregisterMenu(id);
      } catch {
        // ignore
      }
    }
    this.menuIDs.length = 0;

    for (const cleanup of this.mouseUpCleanups.values()) {
      cleanup();
    }
    this.mouseUpCleanups.clear();
    this.splitManager.destroyAll();
    this.docsByTab.clear();
  }

  private handleRenderToolbar(event: Record<string, unknown>): void {
    const reader = event.reader as ZoteroReaderLike | undefined;
    const doc = event.doc as Document | undefined;
    const append = event.append as ((el: HTMLElement) => void) | undefined;
    if (!reader || !doc || typeof append !== 'function') return;

    this.attachSelectionListener(reader);

    const btn = doc.createElementNS(HTML_NS, 'button') as HTMLButtonElement;
    btn.className = 'toolbar-button zmt-toolbar-btn';
    btn.type = 'button';
    btn.title = '打开/关闭 Markdown 译文分屏';
    btn.setAttribute('aria-label', btn.title);
    // Let Zotero size and theme the toolbar slot, including hover and focus states.
    btn.style.cssText = 'padding:0;flex-shrink:0;cursor:pointer';
    const svgNS = 'http://www.w3.org/2000/svg';
    const icon = doc.createElementNS(svgNS, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('width', '19');
    icon.setAttribute('height', '19');
    icon.setAttribute('aria-hidden', 'true');
    icon.style.pointerEvents = 'none';
    const path = doc.createElementNS(svgNS, 'path');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.9');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('d', 'M2 5h12M8 2.5V5M5 5c.7 3.7 3 6.7 6.3 8.5M11.8 5C11 10 7.6 13.4 2 15.4M11.8 21l4.9-12 4.9 12M13.3 17.5h6.8');
    icon.appendChild(path);
    btn.appendChild(icon);

    btn.addEventListener('click', () => {
      void this.toggleForReader(reader);
    });

    append(btn);
  }

  private attachSelectionListener(reader: ZoteroReaderLike): void {
    if (this.mouseUpCleanups.has(reader.tabID)) return;
    const win = reader._iframeWindow;
    if (!win?.document) return;

    let timer: unknown = null;
    const onMouseUp = () => {
      if (timer) safeClearTimeout(timer);
      timer = safeSetTimeout(() => {
        if (!getPluginConfig().autoFollowSelection) return;
        if (!this.splitManager.isOpen(reader.tabID)) return;
        const text = win.getSelection()?.toString().trim() ?? '';
        if (!text || text.length < 2) return;
        const pageIndex = this.getReaderPageIndex(reader);
        this.alignSelection(reader.tabID, text, pageIndex);
      }, 220);
    };

    win.document.addEventListener('mouseup', onMouseUp);
    this.mouseUpCleanups.set(reader.tabID, () => {
      if (timer) safeClearTimeout(timer);
      try {
        win.document.removeEventListener('mouseup', onMouseUp);
      } catch {
        // ignore if iframe already closed
      }
    });
  }

  private getReaderPageIndex(reader: ZoteroReaderLike): number {
    const idx =
      reader._internalReader?._state?.primaryViewStats?.pageIndex ??
      reader._internalReader?._primaryView?._stats?.pageIndex ??
      0;
    return typeof idx === 'number' && Number.isFinite(idx) ? idx : 0;
  }

  private extractPopupSelection(reader: ZoteroReaderLike, params: Record<string, unknown> | undefined) {
    const ann = (params?.annotation ?? {}) as {
      text?: string;
      position?: { pageIndex?: number; rects?: number[][] };
    };
    const text =
      (typeof params?.text === 'string' && params.text.trim()) ||
      (typeof ann.text === 'string' && ann.text.trim()) ||
      reader._iframeWindow?.getSelection()?.toString().trim() ||
      '';

    const pageIndex =
      typeof ann.position?.pageIndex === 'number'
        ? ann.position.pageIndex
        : this.getReaderPageIndex(reader);

    const rects: BBox[] = [];
    const rawRects = ann.position?.rects;
    if (Array.isArray(rawRects) && rawRects.length > 0) {
      const pageW = 612;
      const pageH = 792;
      for (const r of rawRects) {
        if (Array.isArray(r) && r.length === 4) {
          rects.push(pdfJsRectToNorm1000([Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3])], pageW, pageH));
        }
      }
    }
    return { text, pageIndex, rects };
  }

  private handleRenderTextSelectionPopup(event: Record<string, unknown>): void {
    const reader = event.reader as ZoteroReaderLike | undefined;
    const doc = event.doc as Document | undefined;
    const params = event.params as Record<string, unknown> | undefined;
    const append = event.append as ((el: HTMLElement) => void) | undefined;
    if (!reader || !doc || typeof append !== 'function') return;

    const sel = this.extractPopupSelection(reader, params);
    if (!sel.text) return;

    if (getPluginConfig().autoFollowSelection && this.splitManager.isOpen(reader.tabID)) {
      this.alignSelection(reader.tabID, sel.text, sel.pageIndex, sel.rects);
    }

    const btn = doc.createElementNS(HTML_NS, 'button') as HTMLButtonElement;
    btn.type = 'button';
    btn.textContent = '定位译文';
    btn.className = 'zmt-popup-locate-btn';
    btn.style.cssText = [
      'margin: 2px 4px',
      'padding: 2px 7px',
      'font-size: 11px',
      'border: 1px solid rgba(37, 99, 235, 0.45)',
      'border-radius: 4px',
      'background: rgba(37, 99, 235, 0.08)',
      'color: #1d4ed8',
      'cursor: pointer',
    ].join(';');

    btn.addEventListener('click', () => {
      void this.ensureOpenAndLocate(reader, sel.text, sel.pageIndex, sel.rects);
    });

    append(btn);
  }

  private alignSelection(tabID: string, text: string, pageIndex: number, rects?: BBox[]): boolean {
    const cached = this.docsByTab.get(tabID);
    if (!cached) return false;
    const match = matchSelectionToBlock(cached.doc.meta, {
      text,
      pageIndex,
      rects: rects && rects.length > 0 ? rects : undefined,
    });
    if (match) {
      this.splitManager.highlightBlock(tabID, match.blockId);
      return true;
    }
    return false;
  }

  private async ensureOpenAndLocate(
    reader: ZoteroReaderLike,
    text: string,
    pageIndex: number,
    rects?: BBox[]
  ): Promise<void> {
    if (!this.splitManager.isOpen(reader.tabID)) {
      await this.toggleForReader(reader);
    }
    const matched = this.alignSelection(reader.tabID, text, pageIndex, rects);
    if (!matched) {
      this.splitManager.showNotice(reader.tabID, `未能在译文中匹配到当前选区（第 ${pageIndex + 1} 页）`);
    }
  }

  public async openForItem(item: ZoteroItemLike): Promise<void> {
    const pdfItem = await resolvePdfItem(item);
    if (!pdfItem) return;
    const reader = await Zotero.Reader.open(pdfItem.id);
    if (reader) {
      await this.openOrTranslateForReader(reader, false);
    }
  }

  public async toggleForReader(reader: ZoteroReaderLike): Promise<void> {
    try {
      if (this.splitManager.isOpen(reader.tabID)) {
        this.splitManager.close(reader.tabID);
        return;
      }
      await this.openOrTranslateForReader(reader, false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      Zotero.logError(err);
      this.splitManager.open(reader);
      this.splitManager.showError(reader.tabID, '打开译文面板', msg, stack);
    }
  }

  public async openOrTranslateForReader(reader: ZoteroReaderLike, forceRetranslate: boolean): Promise<void> {
    this.splitManager.open(reader, '正在加载...');
    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!pdfItem) {
        this.splitManager.showError(reader.tabID, '步骤 1：准备', '无法获取当前阅读器对应的文献条目对象。');
        return;
      }

      const ctx = await getPdfContext(pdfItem);
      this.splitManager.open(reader, ctx.displayTitle);

      if (!forceRetranslate) {
        const existing = await loadTranslation(pdfItem);
        if (existing) {
          this.docsByTab.set(reader.tabID, {
            doc: existing.doc,
            filePath: existing.filePath,
            title: ctx.displayTitle,
          });
          this.splitManager.showDocument(reader.tabID, existing.doc, {
            title: ctx.displayTitle,
            filePath: existing.filePath,
          });
          this.splitManager.appendLog(reader.tabID, 'info', `已加载条目内缓存译文：${ctx.mdFileName}（${existing.doc.blocks.length} 段）`);
          return;
        }
      }

      await this.runTranslationForReader(reader, { forceRetranslate });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      Zotero.logError(err);
      this.splitManager.showError(reader.tabID, '步骤 1：准备', msg, stack);
    }
  }

  public async runTranslationForReader(
    reader: ZoteroReaderLike,
    options: { forceRetranslate?: boolean; refreshParse?: boolean; interactive?: boolean } = {}
  ): Promise<{ filePath: string; blockCount: number } | null> {
    this.splitManager.open(reader);

    if (this.activeJobs.has(reader.tabID)) {
      this.splitManager.showNotice(reader.tabID, '当前文献正在翻译中，请稍候...');
      return null;
    }

    let currentStageLabel = '步骤 1：准备';
    const abortController = createAbortController();
    this.activeJobs.set(reader.tabID, abortController);

    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!pdfItem) {
        throw new Error('无法获取当前阅读器对应的文献条目对象。');
      }

      const ctx = await getPdfContext(pdfItem);
      this.splitManager.open(reader, ctx.displayTitle);

      const cfg = getPluginConfig();
      const parserLabel = cfg.parserProvider === 'pdfjs' ? '内置 PDF.js' : `MinerU (${cfg.mineruModelVersion})`;
      this.splitManager.startRun(
        reader.tabID,
        `解析=${parserLabel} | 模型=${cfg.llmModel} | 目标=${cfg.targetLang}`
      );
      const llmEndpoint = resolveChatCompletionsUrl(cfg.llmBaseUrl);
      if (cfg.parserProvider === 'mineru') {
        const mineruBase = normalizeMinerUBaseUrl(cfg.mineruBaseUrl);
        this.splitManager.appendLog(
          reader.tabID,
          'info',
          `接口地址：MinerU=${mineruBase}/api/v4/file-urls/batch | LLM=${llmEndpoint}`
        );
      } else {
        this.splitManager.appendLog(reader.tabID, 'info', `接口地址：LLM=${llmEndpoint}`);
      }

      if (!cfg.llmApiKey && /openai\.com/i.test(cfg.llmBaseUrl)) {
        this.splitManager.showError(
          reader.tabID,
          '步骤 1：准备（配置检查）',
          '尚未配置翻译模型 API Key。\n请在插件「设置」中填写 OpenAI 兼容 API Key、Base URL 和模型名称。'
        );
        return null;
      }

      const paper = getPaperContext(ctx.parentItem);
      const translator = new OpenAITranslator({
        baseUrl: cfg.llmBaseUrl,
        apiKey: cfg.llmApiKey,
        model: cfg.llmModel,
        targetLang: cfg.targetLang,
        translationPrompt: cfg.translationPrompt,
        filterNonContent: cfg.filterNonContent,
        translationMode: cfg.translationMode,
        fetchImpl: zoteroFetch,
        sleepImpl: safeSleep,
      });

      let zmtDoc: ZmtDocument;

      if (cfg.parserProvider === 'pdfjs') {
        currentStageLabel = '步骤 2：解析 PDF 结构（内置 PDF.js）';
        this.splitManager.setStep(reader.tabID, 'parsing', '正在使用 Zotero 内置 PDF.js 提取段落与坐标...');
        const sourceBlocks = await extractBlocksFromReader(reader, {
          signal: abortController.signal,
          onProgress: (ev) => this.splitManager.showProgress(reader.tabID, ev),
        });
        this.splitManager.appendLog(reader.tabID, 'info', `本地提取完成，共 ${sourceBlocks.length} 个段落块。`);

        currentStageLabel = '步骤 3：调用大模型翻译';
        const translatedBlocks = await translator.translateBlocks(sourceBlocks, {
          paper,
          signal: abortController.signal,
          onProgress: (ev) => this.splitManager.showProgress(reader.tabID, ev),
        });
        zmtDoc = assembleZmtFromTranslatedBlocks(translatedBlocks, {
          sourceFile: ctx.pdfPath ? PathUtils.filename(ctx.pdfPath) : ctx.mdFileName,
          title: ctx.displayTitle,
          parser: 'zotero-pdfjs',
          model: cfg.llmModel,
          targetLang: cfg.targetLang,
        });
      } else {
        if (!ctx.pdfPath || !(await IOUtils.exists(ctx.pdfPath))) {
          throw new Error(`找不到本地 PDF 文件：${ctx.pdfPath || '(空路径)'}`);
        }
        const rawPdf = await IOUtils.read(ctx.pdfPath);
        const pdfBytes = toLocalUint8Array(rawPdf);
        if (!pdfBytes || pdfBytes.byteLength === 0) {
          throw new Error(`读取本地 PDF 失败或文件为空（0 字节）：${ctx.pdfPath}`);
        }
        const fileName = PathUtils.filename(ctx.pdfPath);
        this.splitManager.setStep(
          reader.tabID,
          'prepare',
          `已读取本地 PDF：${fileName}（${formatBytes(pdfBytes.byteLength)}，${pdfBytes.byteLength} 字节）`
        );

        currentStageLabel = '步骤 2：解析 PDF 结构（MinerU）';
        const parser = createMinerUParser(cfg, options.interactive !== false, options.refreshParse);

        zmtDoc = await translatePdfToZmtDocument({
          pdfBytes,
          fileName,
          parser,
          translator,
          paper,
          signal: abortController.signal,
          meta: {
            title: ctx.displayTitle,
            model: cfg.llmModel,
            targetLang: cfg.targetLang,
          },
          onProgress: (ev) => {
            if (ev.stage === 'parsing') currentStageLabel = '步骤 2：解析 PDF 结构（MinerU）';
            else if (ev.stage === 'translating') currentStageLabel = '步骤 3：调用大模型翻译';
            else if (ev.stage === 'assembling' || ev.stage === 'saving') currentStageLabel = '步骤 4：保存附件';
            this.splitManager.showProgress(reader.tabID, ev);
          },
        });
      }

      currentStageLabel = '步骤 4：保存附件';
      this.splitManager.setStep(reader.tabID, 'saving', `正在保存到文献条目 (${ctx.mdFileName})...`);
      const saved = await saveTranslation(pdfItem, zmtDoc.markdown, {
        replaceExisting: options.forceRetranslate !== false,
        fileName: ctx.mdFileName,
      });

      this.docsByTab.set(reader.tabID, {
        doc: zmtDoc,
        filePath: saved.filePath,
        title: ctx.displayTitle,
      });
      this.splitManager.showDocument(reader.tabID, zmtDoc, {
        title: ctx.displayTitle,
        filePath: saved.filePath,
      });
      this.splitManager.finishRun(
        reader.tabID,
        saved.updated
          ? `翻译完成，已更新附件：${ctx.mdFileName}（${zmtDoc.blocks.length} 段）`
          : `翻译完成，已保存到条目：${ctx.mdFileName}（${zmtDoc.blocks.length} 段）`
      );
      return { filePath: saved.filePath, blockCount: zmtDoc.blocks.length };
    } catch (err) {
      if (abortController.signal.aborted) {
        this.splitManager.cancelRun(reader.tabID, `已在「${currentStageLabel}」中断并取消翻译`);
        return null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      Zotero.logError(err);
      this.splitManager.showError(reader.tabID, currentStageLabel, msg, stack);
      return null;
    } finally {
      this.activeJobs.delete(reader.tabID);
    }
  }

  public async notifyImported(
    pdfItem: ZoteroItemLike,
    doc: ZmtDocument,
    filePath: string,
    openSplitView: boolean
  ): Promise<void> {
    const ctx = await getPdfContext(pdfItem);
    const readers = Zotero.Reader._readers ?? [];
    const matching = readers.filter((r) => r.itemID === pdfItem.id);

    if (matching.length === 0 && openSplitView) {
      const opened = await Zotero.Reader.open(pdfItem.id);
      if (opened) matching.push(opened);
    }

    for (const reader of matching) {
      this.docsByTab.set(reader.tabID, { doc, filePath, title: ctx.displayTitle });
      if (openSplitView || this.splitManager.isOpen(reader.tabID)) {
        this.splitManager.open(reader, ctx.displayTitle);
        this.splitManager.showDocument(reader.tabID, doc, {
          title: ctx.displayTitle,
          filePath,
        });
        this.splitManager.finishRun(reader.tabID, `已通过本地接口更新译文：${ctx.mdFileName}（${doc.blocks.length} 段）`);
      }
    }
  }
}
