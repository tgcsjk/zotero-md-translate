import { matchSource, needsSourceLookup } from './sourceLookup';
import {
  DEFAULT_AGENT_PROMPT_TEMPLATE,
  assembleZmtFromTranslatedBlocks,
  buildAgentSourcePackage,
  getProviderPreset,
  matchSelectionToBlock,
  normalizeMinerUBaseUrl,
  OpenAITranslator,
  pdfJsRectToNorm1000,
  planTranslation,
  parseZmtMarkdown,
  providerRequiresApiKey,
  renderAgentPrompt,
  replaceMathSpanInBlock,
  replaceRawFormulaSnippetInBlock,
  resolveChatCompletionsUrl,
  sanitizeRepairedTex,
  scanMarkdownMathSpans,
  translatePdfToZmtDocument,
  type BBox,
  type BlockContextPair,
  type SourceBlock,
  type TranslatedBlock,
  type ZmtDocument,
} from '@zmt/core';
import {
  createAgentTask,
  PendingDraft,
  retireAgentTask,
  getFileModifiedTime,
  openOrRevealPath,
  resolveAgentOutputTarget,
  syncExternalTranslation,
} from './agentWorkflow';
import {
  getPaperContext,
  getPdfContext,
  claimDocument,
  commitDocument,
  patchTranslationBlocks,
  readRevision,
  type BlockEdit,
  type PdfContext,
  resolvePdfItem,
  saveTranslation,
} from './attachmentStore';
import { writeTextToClipboard } from './clipboard';
import { validateKatexFormula, type FormulaRepairTarget, type PanelFiles } from './markdownPanelView';
import { readCachedMinerUBlocks } from './mineruCache';
import { createMinerUParser } from './mineruDownload';
import { extractBlocksFromReader } from './pdfjsExtractor';
import { getReaderPageViewBox, PdfLocator } from './pdfLocator';
import { getPluginConfig, safeDiagnostic, setPref, type PluginConfig } from './prefs';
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

// A reader can change its host tab ID without changing its document (Zotero 11).
// Keep the first ID as our session key so pending callbacks still address the same view.
interface ReaderContext extends ZoteroReaderLike {
  readonly host: ZoteroReaderLike;
}

interface TrackedReader {
  reader: ReaderContext;
  hostTabID: string;
  itemID: number;
  owner?: Window;
  detach(): void;
}

interface LibraryMenuContext {
  menuElem?: Element;
  items?: ZoteroItemLike[];
  setVisible?(visible: boolean): void;
}

interface LoadedDocument {
  doc: ZmtDocument;
  filePath: string;
  title: string;
  itemID: number;
  files: PanelFiles;
}

function displayName(path: string): string {
  // Strip either platform's directory separators and direction/line overrides.
  return safeDiagnostic((path.split(/[\\/]/).pop() || '').replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ''));
}

function pdfFiles(ctx: PdfContext): PanelFiles {
  return {
    pdfName: displayName(ctx.pdfPath || ctx.pdfItem.attachmentFilename || ctx.baseName + '.pdf'),
    pdfKey: ctx.pdfItem.key,
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export class ReaderController {
  private readonly pluginID: string;
  private readonly onOpenSettings: () => void;
  private readonly splitManager: SplitPanelManager;
  private readonly pdfLocator = new PdfLocator();
  private readonly docsByTab = new Map<string, LoadedDocument>();
  private readonly activeJobs = new Map<string, CompatAbortController>();
  private readonly blockJobs = new Map<string, CompatAbortController>();
  private readonly undoSnapshots = new Map<string, { previousTranslated: string; applied: string; filePath: string; label: string }>();
  private readonly prompts = new Map<string, { itemID: number; prompt: string; base: import('./attachmentStore').Revision; info: import('./markdownPanelView').AgentPromptReadyInfo }>();
  private readonly mouseUpCleanups = new Map<string, () => void>();
  private readonly selectionDocs = new Map<string, Document>();
  private readonly readers = new Map<string, TrackedReader>();
  private readonly panelLoads = new Map<string, object>();
  private tabObserver?: string;
  private disposed = false;
  private readonly toolbarMenuCleanups = new Map<string, () => void>();
  private readonly agentWatchers = new Map<string, (newOwner?: Window) => void>();
  private readonly menuIDs: string[] = [];

  private toolbarListener?: (event: Record<string, unknown>) => void;
  private popupListener?: (event: Record<string, unknown>) => void;

  constructor(pluginID: string, rootURI: string, onOpenSettings: () => void) {
    this.pluginID = pluginID;
    this.onOpenSettings = onOpenSettings;
    this.splitManager = new SplitPanelManager(rootURI, {
      onRetranslate: (tabID, refreshParse) => {
        const reader = this.findReader(tabID);
        if (reader) void this.runTranslationForReader(reader, { forceRetranslate: true, refreshParse });
      },
      onStartTranslate: (tabID) => {
        const reader = this.findReader(tabID);
        if (reader) void this.runTranslationForReader(reader, { forceRetranslate: false });
      },
      onCopyAgentPrompt: (tabID, refreshParse, recopy) => {
        const reader = this.findReader(tabID);
        if (reader && recopy) void this.recopyAgentPrompt(reader);
        else if (reader) void this.prepareAndCopyAgentPrompt(reader, { refreshParse });
      },
      onRefreshTranslation: (tabID) => {
        const reader = this.findReader(tabID);
        if (reader) void this.refreshTranslationForReader(reader, { silentIfMissing: false });
      },
      onOpenDirectory: (tabID) => {
        const reader = this.findReader(tabID);
        if (reader) void this.openItemDirectoryForReader(reader);
      },
      onCancel: (tabID) => {
        const controller = this.activeJobs.get(tabID);
        if (controller) {
          controller.abort();
          this.splitManager.appendLog(tabID, 'warn', '正在中断当前任务...');
        }
      },
      onOpenSettings,
      onOpenFile: tabID => this.openFile(tabID),
      onClose: tabID => this.closePanel(tabID),
      onToggleFollow: (_tabID, enabled) => {
        setPref('autoFollowSelection', enabled);
        for (const id of this.splitManager.getOpenTabIDs()) {
          this.splitManager.setFollowState(id, enabled);
        }
      },
      onJumpToBlock: (tabID, target) => {
        const reader = this.findReader(tabID);
        if (reader) {
          void this.pdfLocator.jumpToBlock(reader, target);
        }
      },
      onRetranslateBlocks: (tabID, blockIds) => {
        void this.retranslateSelectedBlocks(tabID, blockIds);
      },
      onRepairFormula: (tabID, target) => {
        void this.repairFormulaForBlock(tabID, target);
      },
      onUndoBlockChange: (tabID, blockId) => {
        void this.undoBlockChange(tabID, blockId);
      },
      canUndoBlock: (tabID, blockId) => this.undoSnapshots.has(this.blockKey(tabID, blockId)),
      isBlockBusy: (tabID, blockId) => this.blockJobs.has(this.blockKey(tabID, blockId)),
    });
  }

  private blockKey(tabID: string, blockId: string): string {
    return `${tabID}:${blockId}`;
  }

  private clearTabBlockState(tabID: string): void {
    const prefix = `${tabID}:`;
    for (const [key, controller] of Array.from(this.blockJobs.entries())) {
      if (key.startsWith(prefix)) {
        controller.abort();
        this.blockJobs.delete(key);
      }
    }
    for (const key of Array.from(this.undoSnapshots.keys())) {
      if (key.startsWith(prefix)) {
        this.undoSnapshots.delete(key);
      }
    }
  }

  private createTranslator(cfg: PluginConfig): OpenAITranslator {
    if (!/^https?:\/\//i.test(cfg.llmBaseUrl)) throw new Error('请在设置中填写完整的模型服务地址。');
    return new OpenAITranslator({
      provider: cfg.llmProvider,
      baseUrl: cfg.llmBaseUrl,
      apiKey: cfg.llmApiKey,
      model: cfg.llmModel,
      targetLang: cfg.targetLang,
      reasoningEffort: cfg.reasoningEffort,
      timeoutMs: cfg.llmTimeoutSec * 1000,
      stream: true,
      translationPrompt: cfg.translationPrompt,
      filterNonContent: cfg.filterNonContent,
      filterCoverPage: cfg.filterCoverPage,
      translationMode: cfg.translationMode,
      fetchImpl: zoteroFetch,
      sleepImpl: safeSleep,
      setTimeoutImpl: safeSetTimeout,
      clearTimeoutImpl: safeClearTimeout,
      createAbortControllerImpl: createAbortController,
    });
  }

  private currentDocument(tabID: string): LoadedDocument | undefined {
    const cached = this.docsByTab.get(tabID);
    const tracked = this.readers.get(tabID);
    // A toolbar callback may arrive before the next reader/render notification.
    if (tracked && tracked.reader.itemID !== cached?.itemID) return;
    return cached;
  }

  private readerWindow(tabID: string): Window | undefined {
    // getMainWindow() can prefer a library in a different window on Zotero 11.
    return this.readers.get(tabID)?.owner ?? Zotero.getMainWindow();
  }

  private openFile(tabID: string): void {
    const cached = this.currentDocument(tabID);
    if (!cached?.filePath) return;
    try { Zotero.launchFile(cached.filePath); }
    catch (err) {
      this.splitManager.showError(tabID, '打开文件', String(err), undefined, {
        label: '重新打开文件', run: () => { if (this.docsByTab.get(tabID) === cached) this.openFile(tabID); },
      });
    }
  }

  private showPendingDraft(reader: ZoteroReaderLike, draft: PendingDraft, ctx: PdfContext) {
    const tabID = reader.tabID;
    if (draft.text && !this.docsByTab.has(tabID)) {
      this.splitManager.showPartialBlocks(tabID, parseZmtMarkdown(draft.text).blocks, ctx.displayTitle, {
        ...pdfFiles(ctx), translationName: displayName(draft.path),
      });
    }
    if (!this.agentWatchers.has(tabID)) this.watchAgentOutput(reader, { outputPath: draft.path, sidecarPath: '' }, 0);
    this.splitManager.showNotice(tabID, draft.message, {
      tone: 'warn', actionLabel: '写完后加载', onAction: () => void this.refreshTranslationForReader(reader),
    });
  }

  private async recopyAgentPrompt(reader: ZoteroReaderLike): Promise<void> {
    const task = this.prompts.get(reader.tabID);
    if (!task || task.itemID !== reader.itemID) {
      this.splitManager.showNotice(reader.tabID, '任务已失效，请重新生成提示词。');
      return;
    }
    const copied = await writeTextToClipboard(task.prompt, this.readerWindow(reader.tabID)?.document);
    if (this.prompts.get(reader.tabID) !== task) return;
    this.splitManager.showAgentPromptReady(reader.tabID, { ...task.info, copied });
    this.splitManager.showNotice(reader.tabID, copied ? '已重新复制本次提示词' : '复制未成功，请重试。');
  }

  private displayDocument(
    tabID: string, ctx: PdfContext, doc: ZmtDocument, filePath: string, translationKey?: string, mirror = true
  ): string {
    const translationName = displayName(filePath);
    const entry: LoadedDocument = {
      doc, filePath, title: ctx.displayTitle, itemID: ctx.pdfItem.id,
      files: { ...pdfFiles(ctx), translationName, translationKey },
    };
    this.resetDocument(tabID);
    this.docsByTab.set(tabID, entry);
    this.splitManager.showDocument(tabID, doc, entry);
    if (!mirror || !filePath) return translationName;
    for (const [id, other] of this.docsByTab) {
      if (id === tabID || other.filePath !== filePath || other.itemID !== entry.itemID ||
          this.readers.get(id)?.reader.itemID !== entry.itemID) continue;
      this.resetDocument(id);
      this.docsByTab.set(id, entry);
      this.splitManager.showDocument(id, doc, entry);
    }
    return translationName;
  }

  private resetDocument(tabID: string): void {
    this.panelLoads.delete(tabID);
    this.clearTabBlockState(tabID);
    this.prompts.delete(tabID);
    this.clearAgentWatcher(tabID);
    this.splitManager.hideAgentPromptReady(tabID);
  }

  private reserve(reader: ZoteroReaderLike, ids?: string[]) {
    const release = claimDocument(reader.itemID, ids);
    if (!release) this.splitManager.showNotice(reader.tabID, '当前附件正在处理，请稍后重试。', { tone: 'warn' });
    return release;
  }

  private async resolveFullSourceForBlocks(
    pdfItem: ZoteroItemLike,
    reader: ZoteroReaderLike | undefined,
    cfg: PluginConfig,
    doc: ZmtDocument,
    blockIds: string[]
  ): Promise<{ resolvedSrcById: Map<string, string>; fallbackPolishIds: Set<string>; incompleteIds: Set<string> }> {
    const resolvedSrcById = new Map<string, string>();
    const fallbackPolishIds = new Set<string>();
    const incompleteIds = new Set<string>();
    const result = { resolvedSrcById, fallbackPolishIds, incompleteIds };
    const selected = doc.blocks.filter(b => blockIds.includes(b.id));
    for (const b of selected) {
      const indexed = doc.meta.blocks?.find(m => m.id === b.id);
      const legacy = indexed?.src === b.src && !indexed?.sourceLength;
      if (!needsSourceLookup(b, legacy)) resolvedSrcById.set(b.id, b.src.trim());
    }
    const needsLookup = selected.filter(b => !resolvedSrcById.has(b.id));
    if (!needsLookup.length) return result;
    const parser = doc.meta.parser?.toLowerCase() ?? '';
    const recover = (blocks: SourceBlock[], sameParser: boolean) => {
      const planned = planTranslation(blocks, {
        filterNonContent: cfg.filterNonContent, filterCoverPage: cfg.filterCoverPage,
      }).visible;
      for (const b of needsLookup) {
        if (resolvedSrcById.has(b.id)) continue;
        const source = matchSource(b, planned, sameParser);
        if (source) resolvedSrcById.set(b.id, source);
      }
    };
    // Read-only cache lookup uses the PDF byte fingerprint. Never submit a parsing job.
    try {
      const ctx = await getPdfContext(pdfItem);
      if (ctx.pdfPath && (await IOUtils.exists(ctx.pdfPath))) {
        const pdfBytes = toLocalUint8Array(await IOUtils.read(ctx.pdfPath));
        const cachedRaw = pdfBytes && pdfBytes.byteLength > 0
          ? await readCachedMinerUBlocks(cfg, pdfBytes)
          : null;
        if (cachedRaw?.length) recover(cachedRaw, parser.includes('mineru'));
      }
    } catch { /* Cache unavailable. Prefer a verified local match. */ }
    if (reader?.itemID === pdfItem.id && needsLookup.some(b => !resolvedSrcById.has(b.id))) {
      try {
        recover(await extractBlocksFromReader(reader), /pdf[.-]?js/.test(parser));
      } catch { /* Leave incomplete sources unresolved. */ }
    }
    for (const b of needsLookup) {
      if (resolvedSrcById.has(b.id)) continue;
      if (b.src?.trim()) incompleteIds.add(b.id);
      else fallbackPolishIds.add(b.id);
    }
    return result;
  }

  private async persistEdits(
    tabID: string, pdf: ZoteroItemLike, base: { doc: ZmtDocument; filePath: string },
    edits: BlockEdit[], label: string, signal: AbortSignal
  ): Promise<void> {
    await commitDocument(pdf.id, async () => {
      const cached = this.currentDocument(tabID);
      if (!cached || cached.filePath !== base.filePath || this.findReader(tabID)?.itemID !== pdf.id ||
          signal.aborted) throw new Error('当前任务已失效。');
      const doc = await patchTranslationBlocks(pdf, cached.filePath, base.doc, edits, signal);
      for (const [id, entry] of this.docsByTab) {
        if (entry.filePath !== cached.filePath || entry.itemID !== pdf.id) continue;
        this.docsByTab.set(id, { ...entry, doc });
        const previous = new Map(entry.doc.blocks.map(b => [b.id, b]));
        for (const block of doc.blocks) {
          const prev = previous.get(block.id);
          if (!prev || prev.translated === block.translated) continue;
          const key = this.blockKey(id, block.id);
          const edited = id === tabID && edits.some(edit => edit.id === block.id);
          if (edited && label) {
            this.undoSnapshots.set(key, {
              applied: block.translated, previousTranslated: prev.translated, filePath: cached.filePath, label,
            });
          } else this.undoSnapshots.delete(key);
          try { this.splitManager.updateBlock(id, block, { flash: edited }); }
          catch { this.splitManager.showNotice(id, '文件已更新，请刷新译文面板。'); }
        }
      }
    });
  }

  private recoverEdits(tabID: string, text: string, msg: string): void {
    this.splitManager.showNotice(tabID, msg, {
      tone: 'warn', actionLabel: '复制结果', durationMs: 60000,
      onAction: () => { void writeTextToClipboard(text, this.readerWindow(tabID)?.document); },
    });
  }

  public async retranslateSelectedBlocks(tabID: string, rawBlockIds: string[]): Promise<boolean> {
    const cached = this.currentDocument(tabID);
    if (!cached) return false;
    if (this.activeJobs.has(tabID)) {
      this.splitManager.showNotice(tabID, '整篇翻译正在进行中，请等待完成后再局部重译。', { tone: 'warn' });
      return false;
    }

    const uniqueIds = Array.from(new Set(rawBlockIds));
    if (uniqueIds.some(id => !cached.doc.blocks.some(b => b.id === id))) {
      this.splitManager.showNotice(tabID, '选区已经变化，请重新选择段落。', { tone: 'warn' });
      return false;
    }
    if (uniqueIds.length === 0) return false;
    if (uniqueIds.length > 8) {
      this.splitManager.showNotice(tabID, '单次最多局部重译 8 段，整篇请使用工具栏重译。', { tone: 'warn' });
      return false;
    }

    const busyIds = uniqueIds.filter((id) => this.blockJobs.has(this.blockKey(tabID, id)));
    if (busyIds.length > 0) {
      this.splitManager.showNotice(tabID, '所选段落正在处理中，请稍候…', { tone: 'warn' });
      return false;
    }

    const cfg = getPluginConfig();
    if (!cfg.llmApiKey && providerRequiresApiKey(cfg.llmProvider, cfg.llmBaseUrl)) {
      this.splitManager.showNotice(tabID, `尚未配置 ${getProviderPreset(cfg.llmProvider).name} 的 API Key。`, {
        tone: 'error',
        actionLabel: '打开设置',
        onAction: () => this.onOpenSettings(),
      });
      return false;
    }

    const reader = this.findReader(tabID);
    if (!reader) return false;
    const release = this.reserve(reader, uniqueIds);
    if (!release) return false;
    const controller = createAbortController();
    const busyLabel = uniqueIds.length === 1 ? '正在重译该段…' : `正在重译所选 ${uniqueIds.length} 段…`;
    for (const id of uniqueIds) {
      this.blockJobs.set(this.blockKey(tabID, id), controller);
      this.splitManager.setBlockBusy(tabID, id, busyLabel, () => controller.abort());
    }

    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!pdfItem || controller.signal.aborted) return false;
      const ctx = await getPdfContext(pdfItem);
      const paper = getPaperContext(ctx.parentItem);
      const { resolvedSrcById, fallbackPolishIds, incompleteIds } = await this.resolveFullSourceForBlocks(
        pdfItem,
        reader,
        cfg,
        cached.doc,
        uniqueIds
      );
      if (controller.signal.aborted) throw new Error('Operation aborted');

      const allBlocks = cached.doc.blocks;
      const targetIndices = uniqueIds
        .map((id) => allBlocks.findIndex((b) => b.id === id))
        .filter((idx) => idx >= 0)
        .sort((a, b) => a - b);
      const firstIdx = targetIndices[0];
      const lastIdx = targetIndices[targetIndices.length - 1];

      const beforeContext: BlockContextPair[] = allBlocks
        .slice(Math.max(0, firstIdx - 2), firstIdx)
        .filter((b) => b.src || b.translated)
        .map((b) => ({ src: b.src, translated: b.translated }));
      const afterContext: BlockContextPair[] = allBlocks
        .slice(lastIdx + 1, Math.min(allBlocks.length, lastIdx + 3))
        .filter((b) => b.src || b.translated)
        .map((b) => ({ src: b.src, translated: b.translated }));

      const opening = allBlocks.find((b) => b.type === 'text' && b.src && b.src.length >= 120 && !uniqueIds.includes(b.id));
      const openingReference: BlockContextPair | undefined = opening
        ? { src: opening.src, translated: opening.translated }
        : undefined;

      if (incompleteIds.size) {
        this.splitManager.showNotice(tabID, `有 ${incompleteIds.size} 段原文可能已截断，未能从本地恢复。本组选区未重译，请核对原文。`, { tone: 'warn' });
        return false;
      }
      const polishCount = fallbackPolishIds.size;
      if (polishCount && !this.readerWindow(tabID)?.confirm(
        `所选 ${uniqueIds.length} 段中，有 ${polishCount} 段未找到可信原文，只能润色现有译文。其余段落按原文重译。是否继续并一起保存？`
      )) return false;
      const translator = this.createTranslator(cfg);
      const mapped: Record<string, string> = Object.create(null);
      for (const polishMode of [false, true]) {
        const targets = targetIndices.map(idx => allBlocks[idx])
          .filter(b => fallbackPolishIds.has(b.id) === polishMode)
          .map(b => ({ ...b, src: polishMode ? b.translated : resolvedSrcById.get(b.id)! }));
        if (!targets.length) continue;
        if (controller.signal.aborted) throw new Error('Operation aborted');
        const output = await translator.retranslateBlocks(targets, {
          paper, beforeContext, afterContext, openingReference, polishMode, signal: controller.signal,
          onStatus: msg => {
            for (const b of targets) this.splitManager.setBlockBusy(tabID, b.id, msg, () => controller.abort());
          },
        });
        for (const b of targets) mapped[b.id] = output[b.id];
      }
      if (controller.signal.aborted) throw new Error('Operation aborted');

      const edits = targetIndices.map(i => ({ id: allBlocks[i].id, translated: mapped[allBlocks[i].id]?.trim() }));
      if (edits.some(e => !e.translated)) throw new Error('返回结果缺少部分段落，本组未写入。');
      try {
        await this.persistEdits(tabID, pdfItem, cached, edits, polishCount ? '重译与润色' : '重译', controller.signal);
      } catch (error) {
        if (controller.signal.aborted) throw error;
        this.recoverEdits(tabID, edits.map(e => e.translated).join('\n\n'), `写回失败，原稿已保留。${String(error)}`);
        return false;
      }
      const updatedCount = edits.length;

      if (updatedCount > 0) {
        const msg = polishCount
          ? `已按原文重译 ${updatedCount - polishCount} 段，润色 ${polishCount} 段，已写回 .md`
          : `已重新翻译 ${updatedCount} 段并写回 .md`;
        this.splitManager.appendLog(tabID, 'info', msg);
        if (updatedCount === 1) {
          const singleId = targetIndices.map((i) => allBlocks[i].id).find((id) => mapped[id]?.trim());
          this.splitManager.showNotice(tabID, msg, {
            actionLabel: singleId ? '撤销' : undefined,
            onAction: singleId ? () => void this.undoBlockChange(tabID, singleId) : undefined,
          });
        } else {
          this.splitManager.showNotice(tabID, msg);
        }
        return true;
      }
      return false;
    } catch (err) {
      if (controller.signal.aborted) {
        this.splitManager.showNotice(tabID, '已取消局部重译，原内容保持不变。', { tone: 'warn' });
        return false;
      }
      const msg = err instanceof Error ? err.message : String(err);
      Zotero.logError(new Error(safeDiagnostic(err)));
      this.splitManager.appendLog(tabID, 'error', `局部重译失败：${msg}`);
      this.splitManager.showNotice(tabID, `局部重译失败（原内容未改动）：${msg}`, {
        tone: 'error',
        actionLabel: '重试',
        onAction: () => void this.retranslateSelectedBlocks(tabID, uniqueIds),
      });
      return false;
    } finally {
      release();
      for (const id of uniqueIds) {
        if (this.blockJobs.get(this.blockKey(tabID, id)) !== controller) continue;
        this.blockJobs.delete(this.blockKey(tabID, id));
        this.splitManager.setBlockBusy(tabID, id, null);
      }
    }
  }

  public async repairFormulaForBlock(tabID: string, target: FormulaRepairTarget): Promise<boolean> {
    const cached = this.currentDocument(tabID);
    if (!cached) return false;
    if (this.activeJobs.has(tabID)) {
      this.splitManager.showNotice(tabID, '整篇翻译正在进行中，请等待完成后再修复公式。', { tone: 'warn' });
      return false;
    }

    const blockId = target.blockId;
    const key = this.blockKey(tabID, blockId);
    if (this.blockJobs.has(key)) {
      this.splitManager.showNotice(tabID, '该段正在处理中，请稍候…', { tone: 'warn' });
      return false;
    }

    const origBlock = cached.doc.blocks.find((b) => b.id === blockId);
    if (!origBlock) return false;

    const cfg = getPluginConfig();
    if (!cfg.llmApiKey && providerRequiresApiKey(cfg.llmProvider, cfg.llmBaseUrl)) {
      this.splitManager.showNotice(tabID, `尚未配置 ${getProviderPreset(cfg.llmProvider).name} 的 API Key。`, {
        tone: 'error',
        actionLabel: '打开设置',
        onAction: () => this.onOpenSettings(),
      });
      return false;
    }

    const reader = this.findReader(tabID);
    if (!reader) return false;
    const release = this.reserve(reader, [blockId]);
    if (!release) return false;
    const controller = createAbortController();
    this.blockJobs.set(key, controller);
    this.splitManager.setBlockBusy(tabID, blockId, 'AI 修复公式中…', () => controller.abort());

    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!pdfItem || controller.signal.aborted) return false;
      const ctx = await getPdfContext(pdfItem);
      const paper = getPaperContext(ctx.parentItem);
      const { resolvedSrcById } = await this.resolveFullSourceForBlocks(
        pdfItem,
        reader,
        cfg,
        cached.doc,
        [blockId]
      );
      const sourceParagraph = resolvedSrcById.get(blockId);
      const translator = this.createTranslator(cfg);
      let workingMarkdown = origBlock.translated;

      if (target.mode === 'single-math' && target.items && target.items.length > 0) {
        const ordered = target.items.slice().sort((a, b) => b.mathIndex - a.mathIndex);
        const sourceSpans = scanMarkdownMathSpans(workingMarkdown);
        if (ordered.some(item => {
          const span = sourceSpans[item.mathIndex];
          const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();
          return !span || span.kind !== item.kind || normalize(span.tex) !== normalize(item.tex);
        })) throw new Error('公式与当前段落源码不匹配，请刷新后重新选择。');
        for (let i = 0; i < ordered.length; i++) {
          const item = ordered[i];
          let fixedTex = '';
          let lastError = '';
          let previousAttempt: { fixed: string; validationError: string } | undefined;

          for (let attempt = 0; attempt < 2; attempt++) {
            if (controller.signal.aborted) throw new Error('Operation aborted');
            const label =
              attempt === 0
                ? ordered.length > 1
                  ? `AI 修复公式 (${i + 1}/${ordered.length})…`
                  : 'AI 修复公式中…'
                : '校验未通过，自动追修公式…';
            this.splitManager.setBlockBusy(tabID, blockId, label, () => controller.abort());

            const res = await translator.repairFormula(
              {
                mode: 'single-math',
                displayMode: item.kind,
                brokenTex: item.tex,
                errorMessage: item.errorMessage,
                paragraphMarkdown: workingMarkdown,
                sourceParagraph,
                paper,
                previousAttempt,
              },
              {
                signal: controller.signal,
                onStatus: (msg) => this.splitManager.setBlockBusy(tabID, blockId, msg, () => controller.abort()),
              }
            );
            fixedTex = sanitizeRepairedTex(res.fixed, item.kind);
            const check = validateKatexFormula(fixedTex, item.kind === 'block');
            if (check.ok) {
              lastError = '';
              break;
            }
            lastError = check.error ?? 'KaTeX 渲染校验失败';
            previousAttempt = { fixed: fixedTex, validationError: lastError };
          }

          if (lastError) {
            this.splitManager.appendLog(tabID, 'warn', `AI 公式修复校验未通过（未改动原文件）：${lastError}`);
            this.splitManager.showNotice(
              tabID,
              `修复后公式仍无法通过 KaTeX 渲染校验，已保留原内容：${lastError}`,
              {
                tone: 'warn',
                actionLabel: '重试',
                onAction: () => void this.repairFormulaForBlock(tabID, target),
              }
            );
            return false;
          }

          const patched = replaceMathSpanInBlock(
            workingMarkdown,
            { mathIndex: item.mathIndex, tex: item.tex, kind: item.kind },
            fixedTex
          );
          if (!patched) {
            throw new Error('无法在当前段落源码中定位到目标公式，未改动原文件。');
          }
          workingMarkdown = patched.markdown;
        }
      } else if (target.mode === 'raw-snippet' && target.rawSnippet) {
        let fixedSnippet = '';
        let lastError = '';
        let previousAttempt: { fixed: string; validationError: string } | undefined;

        for (let attempt = 0; attempt < 2; attempt++) {
          if (controller.signal.aborted) throw new Error('Operation aborted');
          const res = await translator.repairFormula(
            {
              mode: 'raw-snippet',
              brokenTex: target.rawSnippet,
              paragraphMarkdown: workingMarkdown,
              sourceParagraph,
              paper,
              previousAttempt,
            },
            {
              signal: controller.signal,
              onStatus: (msg) => this.splitManager.setBlockBusy(tabID, blockId, msg, () => controller.abort()),
            }
          );
          fixedSnippet = res.fixed.trim();
          const spans = scanMarkdownMathSpans(fixedSnippet);
          let snippetErr = spans.length ? '' : '未找到可验证的公式';
          for (const sp of spans) {
            const check = validateKatexFormula(sp.tex, sp.kind === 'block');
            if (!check.ok) {
              snippetErr = check.error ?? 'KaTeX 渲染校验失败';
              break;
            }
          }
          if (!snippetErr) {
            lastError = '';
            break;
          }
          lastError = snippetErr;
          previousAttempt = { fixed: fixedSnippet, validationError: snippetErr };
        }

        if (lastError) {
          this.splitManager.showNotice(
            tabID,
            `修复后片段中的公式仍存在渲染错误，已保留原内容：${lastError}`,
            {
              tone: 'warn',
              actionLabel: '重试',
              onAction: () => void this.repairFormulaForBlock(tabID, target),
            }
          );
          return false;
        }

        const patched = replaceRawFormulaSnippetInBlock(
          workingMarkdown,
          target.rawSnippet,
          fixedSnippet,
          { before: target.hintBefore, after: target.hintAfter }
        );
        if (!patched) {
          this.recoverEdits(tabID, fixedSnippet, '公式外文字变化或定位不明确。未写入，请检查修复结果。');
          return false;
        }
        workingMarkdown = patched.markdown;
      } else {
        return false;
      }

      if (workingMarkdown === origBlock.translated) {
        this.splitManager.showNotice(tabID, '公式内容无变化。');
        return false;
      }

      try {
        await this.persistEdits(tabID, pdfItem, cached, [{ id: blockId, translated: workingMarkdown }], '修复公式', controller.signal);
      } catch (error) {
        if (controller.signal.aborted) throw error;
        this.recoverEdits(tabID, workingMarkdown, `写回失败，原稿已保留。${String(error)}`);
        return false;
      }
      const msg = '已修复公式并写回 .md';
      this.splitManager.appendLog(tabID, 'info', msg);
      this.splitManager.showNotice(tabID, msg, {
        actionLabel: '撤销',
        onAction: () => void this.undoBlockChange(tabID, blockId),
      });
      return true;
    } catch (err) {
      if (controller.signal.aborted) {
        this.splitManager.showNotice(tabID, '已取消公式修复，原内容保持不变。', { tone: 'warn' });
        return false;
      }
      const msg = err instanceof Error ? err.message : String(err);
      Zotero.logError(new Error(safeDiagnostic(err)));
      this.splitManager.appendLog(tabID, 'error', `AI 修复公式失败：${msg}`);
      this.splitManager.showNotice(tabID, `AI 修复公式失败（原内容未改动）：${msg}`, {
        tone: 'error',
        actionLabel: '重试',
        onAction: () => void this.repairFormulaForBlock(tabID, target),
      });
      return false;
    } finally {
      release();
      if (this.blockJobs.get(key) === controller) {
        this.blockJobs.delete(key);
        this.splitManager.setBlockBusy(tabID, blockId, null);
      }
    }
  }

  public async undoBlockChange(tabID: string, blockId: string): Promise<boolean> {
    const key = this.blockKey(tabID, blockId);
    const snap = this.undoSnapshots.get(key);
    const cached = this.currentDocument(tabID);
    if (!snap || !cached) return false;
    if (this.blockJobs.has(key)) {
      this.splitManager.showNotice(tabID, '该段正在处理中，请稍候…', { tone: 'warn' });
      return false;
    }
    const reader = this.findReader(tabID);
    if (!reader || cached.filePath !== snap.filePath ||
        cached.doc.blocks.find(b => b.id === blockId)?.translated !== snap.applied) return false;
    const release = this.reserve(reader, [blockId]);
    if (!release) return false;
    const controller = createAbortController();
    this.blockJobs.set(key, controller);
    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!pdfItem || this.undoSnapshots.get(key) !== snap) return false;
      await this.persistEdits(tabID, pdfItem, cached, [{ id: blockId, translated: snap.previousTranslated }], '', controller.signal);
      this.undoSnapshots.delete(key);
      this.splitManager.showNotice(tabID, '已撤销修改并恢复原内容');
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.splitManager.showNotice(tabID, `撤销失败：${msg}`, { tone: 'error' });
      return false;
    } finally {
      release();
      if (this.blockJobs.get(key) === controller) this.blockJobs.delete(key);
    }
  }

  private closePanel(tabID: string): void {
    this.resetDocument(tabID);
    this.docsByTab.delete(tabID);
    this.pdfLocator.clearTab(tabID);
    this.splitManager.close(tabID);
  }

  // Key by reader identity. Two windows can show the same attachment independently.
  private readonly contexts = new WeakMap<ZoteroReaderLike, ReaderContext>();
  private windowCounter = 0;

  private readerContext(reader: ZoteroReaderLike): ReaderContext {
    const current = this.contexts.get(reader);
    if (current) return current;
    const existing = this.readers.get(reader.tabID);
    // Legacy ReaderWindow has no tabID. An old ID can also be reused after a move.
    const context: ReaderContext = {
      host: reader,
      tabID: reader.tabID && (!existing || existing.hostTabID === reader.tabID)
        ? reader.tabID : 'zmt-window-' + (++this.windowCounter),
      get itemID() { return reader.itemID; },
      get _iframe() { return reader._iframe; },
      get _iframeWindow() { return reader._iframeWindow; },
      get _internalReader() { return reader._internalReader; },
      navigate: location => reader.navigate(location),
    };
    this.contexts.set(reader, context);
    this.contexts.set(context, context);
    return context;
  }

  private findReader(id: string): ZoteroReaderLike | undefined {
    const entry = this.readers.get(id);
    if (!entry) return id.startsWith('zmt-window-') ? undefined : Zotero.Reader.getByTabID(id);
    const { reader } = entry;
    if (reader.itemID !== entry.itemID) return;
    if (reader.host.tabID && Zotero.Reader.getByTabID(reader.host.tabID) !== reader.host) return;
    return reader;
  }

  private trackReader(raw: ZoteroReaderLike): void {
    const reader = this.readerContext(raw);
    const tabID = reader.tabID;
    const hostTabID = reader.host.tabID;
    const previous = this.readers.get(tabID);
    const owner = reader._iframe?.ownerDocument?.defaultView ?? undefined;
    const same = previous?.reader === reader && previous.itemID === reader.itemID;
    if (same && previous.owner === owner && previous.hostTabID === hostTabID) return;
    if (previous && !same) this.disposeReader(tabID);
    else previous?.detach();
    const unload = () => {
      if (this.readers.get(tabID)?.detach === detach) this.releaseOrMove(tabID);
    };
    const detach = () => owner?.removeEventListener('unload', unload);
    owner?.addEventListener('unload', unload, { once: true });
    this.readers.set(tabID, { reader, hostTabID, itemID: reader.itemID, owner, detach });
    if (same && owner) {
      // swapFrameLoaders retains the inner toolbar, but replaces the outer browser.
      this.selectionDocs.delete(tabID);
      this.attachSelectionListener(reader);
      this.agentWatchers.get(tabID)?.(owner);
      if (this.splitManager.isOpen(tabID)) this.splitManager.open(reader);
    }
  }

  // Source-window unload or close can arrive before the destination select event.
  private releaseOrMove(tabID: string): void {
    const entry = this.readers.get(tabID);
    if (!entry) return;
    const { host } = entry.reader;
    if (host.tabID && host.tabID !== entry.hostTabID && host.itemID === entry.itemID &&
        Zotero.Reader.getByTabID(host.tabID) === host && host._iframe?.ownerDocument?.defaultView) {
      this.trackReader(entry.reader);
      return;
    }
    this.disposeReader(tabID);
  }

  private beginLoad(reader: ZoteroReaderLike): () => boolean {
    reader = this.readerContext(reader);
    this.trackReader(reader);
    const { tabID, itemID } = reader;
    const token = {};
    this.panelLoads.set(tabID, token);
    return () => !this.disposed && reader.itemID === itemID && reader.tabID === tabID && this.panelLoads.get(tabID) === token;
  }

  private disposeReader(tabID: string): void {
    const owner = this.readers.get(tabID);
    this.readers.delete(tabID);
    owner?.detach();
    this.activeJobs.get(tabID)?.abort();
    this.activeJobs.delete(tabID);
    this.closePanel(tabID);
    this.mouseUpCleanups.get(tabID)?.();
    this.mouseUpCleanups.delete(tabID);
    this.selectionDocs.delete(tabID);
    this.toolbarMenuCleanups.get(tabID)?.();
    this.toolbarMenuCleanups.delete(tabID);
  }

  public disposeWindow(window: Window): void {
    for (const [id, entry] of this.readers) {
      if (entry.owner === window) this.releaseOrMove(id);
    }
  }

  public register(): void {
    if (this.toolbarListener) return;
    this.disposed = false;
    this.tabObserver = Zotero.Notifier?.registerObserver({
      notify: (event, type, ids) => {
        if (type !== 'tab') return;
        for (const raw of ids) {
          const id = String(raw);
          if (event === 'close') {
            for (const [key, entry] of this.readers) {
              if (entry.hostTabID === id) this.releaseOrMove(key);
            }
          }
          if (event === 'select') {
            const host = Zotero.Reader.getByTabID(id);
            if (!host) continue;
            const reader = this.readerContext(host);
            this.trackReader(reader);
            this.attachSelectionListener(reader);
          }
        }
      },
    }, ['tab'], 'zmt-reader');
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
              onShowing: (_event: unknown, context: LibraryMenuContext) => {
                context.menuElem?.setAttribute('label', '打开 / 生成 MD 译文（分屏）');
                context.setVisible?.(Boolean(context.items?.length));
              },
              onCommand: async (_event: unknown, context: LibraryMenuContext) => {
                const item = context.items?.[0];
                if (!item) return;
                await this.openForItem(item, context.menuElem?.ownerDocument.defaultView ?? undefined);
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
    this.disposed = true;
    if (this.tabObserver != null) Zotero.Notifier?.unregisterObserver(this.tabObserver);
    this.tabObserver = undefined;
    for (const id of [...this.readers.keys()]) this.disposeReader(id);
    this.panelLoads.clear();
    this.selectionDocs.clear();
    for (const controller of this.activeJobs.values()) {
      controller.abort();
    }
    this.activeJobs.clear();
    for (const controller of this.blockJobs.values()) {
      controller.abort();
    }
    this.blockJobs.clear();
    this.undoSnapshots.clear();
    this.prompts.clear();

    if (this.toolbarListener && Zotero.Reader.unregisterEventListener) {
      Zotero.Reader.unregisterEventListener('renderToolbar', this.toolbarListener);
    }
    if (this.popupListener && Zotero.Reader.unregisterEventListener) {
      Zotero.Reader.unregisterEventListener('renderTextSelectionPopup', this.popupListener);
    }
    this.toolbarListener = undefined;
    this.popupListener = undefined;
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
    for (const cleanup of this.toolbarMenuCleanups.values()) {
      cleanup();
    }
    this.toolbarMenuCleanups.clear();
    for (const cleanup of this.agentWatchers.values()) {
      cleanup();
    }
    this.agentWatchers.clear();
    this.pdfLocator.destroy();
    this.splitManager.destroyAll();
    this.docsByTab.clear();
  }

  private clearAgentWatcher(tabID: string): void {
    const cleanup = this.agentWatchers.get(tabID);
    if (!cleanup) return;
    this.agentWatchers.delete(tabID);
    cleanup();
  }

  private watchAgentOutput(
    reader: ZoteroReaderLike,
    targetPaths: { outputPath: string; sidecarPath: string },
    baselineMtime: number
  ): void {
    reader = this.readerContext(reader);
    this.clearAgentWatcher(reader.tabID);
    let win = reader._iframe?.ownerDocument?.defaultView ?? Zotero.getMainWindow();
    if (!win || typeof win.addEventListener !== 'function') return;

    let alive = true;
    let checking = false;
    const onFocus = async () => {
      if (!alive || checking || !this.splitManager.isOpen(reader.tabID)) return;
      checking = true;
      try {
        const outMtime = targetPaths.outputPath ? await getFileModifiedTime(targetPaths.outputPath) : 0;
        const sideMtime = targetPaths.sidecarPath ? await getFileModifiedTime(targetPaths.sidecarPath) : 0;
        const latest = Math.max(outMtime, sideMtime);
        if (alive && this.splitManager.isOpen(reader.tabID) && latest > 0 && latest > baselineMtime) {
          const loaded = await this.refreshTranslationForReader(reader, { silentIfMissing: true, autoTriggered: true });
          if (alive && loaded) {
            this.clearAgentWatcher(reader.tabID);
          }
        }
      } catch {
        // Ignore transient FS errors while Agent is still writing
      } finally {
        checking = false;
      }
    };

    win.addEventListener('focus', onFocus);
    this.agentWatchers.set(reader.tabID, (newOwner) => {
      try {
        win?.removeEventListener('focus', onFocus);
      } catch {
        // ignore closed window
      }
      win = newOwner;
      alive = !!win;
      win?.addEventListener('focus', onFocus);
    });
  }

  private handleRenderToolbar(event: Record<string, unknown>): void {
    const reader = event.reader ? this.readerContext(event.reader as ZoteroReaderLike) : undefined;
    const doc = event.doc as Document | undefined;
    const append = event.append as ((el: HTMLElement) => void) | undefined;
    if (!reader || !doc || typeof append !== 'function') return;

    this.trackReader(reader);
    this.attachSelectionListener(reader);
    this.toolbarMenuCleanups.get(reader.tabID)?.();

    const svgNS = 'http://www.w3.org/2000/svg';
    const wrap = doc.createElementNS(HTML_NS, 'div') as HTMLElement;
    wrap.className = 'zmt-toolbar-split';
    wrap.style.cssText = 'display:inline-flex;align-items:center;flex-shrink:0;gap:0;margin:0;padding:0;';

    // Left main button: 1-click open/close split panel (keeps existing muscle memory)
    const mainBtn = doc.createElementNS(HTML_NS, 'button') as HTMLButtonElement;
    mainBtn.className = 'toolbar-button zmt-toolbar-btn';
    mainBtn.type = 'button';
    mainBtn.title = '打开/关闭 Markdown 译文分屏';
    mainBtn.setAttribute('aria-label', mainBtn.title);
    mainBtn.style.cssText = 'padding:0;flex-shrink:0;cursor:pointer;border-top-right-radius:0;border-bottom-right-radius:0;';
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
    mainBtn.appendChild(icon);
    mainBtn.addEventListener('click', () => {
      closeMenu();
      void this.toggleForReader(reader);
    });

    // Right caret button: opens dropdown menu for Direct Translate / Copy Prompt for Agent / Refresh / Directory / Settings
    const caretBtn = doc.createElementNS(HTML_NS, 'button') as HTMLButtonElement;
    caretBtn.className = 'toolbar-button zmt-toolbar-caret';
    caretBtn.type = 'button';
    caretBtn.title = '更多译文操作（直接翻译 / 复制提示词给 Agent / 刷新）';
    caretBtn.setAttribute('aria-label', caretBtn.title);
    caretBtn.setAttribute('aria-haspopup', 'menu');
    caretBtn.setAttribute('aria-expanded', 'false');
    caretBtn.style.cssText = 'padding:0;width:16px;min-width:16px;flex-shrink:0;cursor:pointer;margin-left:-1px;border-top-left-radius:0;border-bottom-left-radius:0;';
    const caretIcon = doc.createElementNS(svgNS, 'svg');
    caretIcon.setAttribute('viewBox', '0 0 12 12');
    caretIcon.setAttribute('width', '10');
    caretIcon.setAttribute('height', '10');
    caretIcon.setAttribute('aria-hidden', 'true');
    caretIcon.style.pointerEvents = 'none';
    const caretPath = doc.createElementNS(svgNS, 'path');
    caretPath.setAttribute('fill', 'none');
    caretPath.setAttribute('stroke', 'currentColor');
    caretPath.setAttribute('stroke-width', '1.6');
    caretPath.setAttribute('stroke-linecap', 'round');
    caretPath.setAttribute('stroke-linejoin', 'round');
    caretPath.setAttribute('d', 'M2.5 4.2L6 7.8l3.5-3.6');
    caretIcon.appendChild(caretPath);
    caretBtn.appendChild(caretIcon);

    wrap.append(mainBtn, caretBtn);
    append(wrap);

    let activeMenu: HTMLElement | null = null;
    let dismissCleanup: (() => void) | null = null;

    const closeMenu = () => {
      if (dismissCleanup) {
        dismissCleanup();
        dismissCleanup = null;
      }
      if (activeMenu) {
        try {
          activeMenu.remove();
        } catch {
          // ignore
        }
        activeMenu = null;
      }
      caretBtn.setAttribute('aria-expanded', 'false');
    };

    const detectDark = (): boolean => {
      try {
        const rootAttr = doc.documentElement?.getAttribute('data-theme');
        if (rootAttr === 'dark') return true;
        return Boolean(doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)').matches);
      } catch {
        return false;
      }
    };

    const openMenu = () => {
      closeMenu();
      const dark = detectDark();
      const bg = dark ? '#1e2128' : '#ffffff';
      const fg = dark ? '#e2e8f0' : '#1e293b';
      const muted = dark ? '#94a3b8' : '#64748b';
      const border = dark ? '#2f343f' : '#e2e8f0';
      const hoverBg = dark ? 'rgba(59, 130, 246, 0.2)' : '#eff6ff';
      const hoverFg = dark ? '#60a5fa' : '#2563eb';
      const shadow = dark
        ? '0 10px 28px rgba(0, 0, 0, 0.45), 0 2px 6px rgba(0, 0, 0, 0.3)'
        : '0 10px 28px rgba(15, 23, 42, 0.16), 0 2px 6px rgba(15, 23, 42, 0.08)';

      const menu = doc.createElementNS(HTML_NS, 'div') as HTMLElement;
      menu.setAttribute('role', 'menu');
      menu.className = 'zmt-toolbar-dropdown';
      menu.style.cssText = [
        'position:fixed',
        'z-index:99999',
        'min-width:228px',
        'max-width:280px',
        'padding:4px',
        'border-radius:8px',
        `background:${bg}`,
        `color:${fg}`,
        `border:1px solid ${border}`,
        `box-shadow:${shadow}`,
        'display:flex',
        'flex-direction:column',
        'gap:2px',
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif',
        'user-select:none',
      ].join(';');

      const addItem = (title: string, desc: string, handler: (ev: MouseEvent) => void) => {
        const item = doc.createElementNS(HTML_NS, 'button') as HTMLButtonElement;
        item.type = 'button';
        item.setAttribute('role', 'menuitem');
        item.style.cssText = [
          'appearance:none',
          'border:0',
          'background:transparent',
          `color:${fg}`,
          'border-radius:6px',
          'padding:7px 10px',
          'text-align:left',
          'cursor:pointer',
          'display:flex',
          'flex-direction:column',
          'gap:2px',
          'font-family:inherit',
        ].join(';');
        const t = doc.createElementNS(HTML_NS, 'span') as HTMLElement;
        t.textContent = title;
        t.style.cssText = 'font-size:12.5px;font-weight:600;line-height:1.3;';
        const d = doc.createElementNS(HTML_NS, 'span') as HTMLElement;
        d.textContent = desc;
        d.style.cssText = `font-size:11px;line-height:1.3;color:${muted};`;
        item.append(t, d);
        item.addEventListener('mouseenter', () => {
          item.style.background = hoverBg;
          item.style.color = hoverFg;
        });
        item.addEventListener('mouseleave', () => {
          item.style.background = 'transparent';
          item.style.color = fg;
        });
        item.addEventListener('mousedown', (e) => {
          e.stopPropagation();
        });
        item.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          closeMenu();
          handler(e);
        });
        menu.appendChild(item);
      };

      const addDivider = () => {
        const hr = doc.createElementNS(HTML_NS, 'div') as HTMLElement;
        hr.style.cssText = `height:1px;background:${border};margin:3px 6px;`;
        menu.appendChild(hr);
      };

      const hasLoaded = this.docsByTab.has(reader.tabID);
      addItem(
        hasLoaded ? '直接重译（内置模型）' : '直接翻译（内置模型）',
        '使用设置中的模型翻译并保存（Shift 强制重解析）',
        (ev) => {
          void this.runTranslationForReader(reader, { forceRetranslate: true, refreshParse: ev.shiftKey });
        }
      );
      addItem(
        '复制提示词给 Agent',
        '解析并导出干净源文件，复制指令（Shift 强制重解析）',
        (ev) => {
          void this.prepareAndCopyAgentPrompt(reader, { refreshParse: ev.shiftKey });
        }
      );
      addDivider();
      addItem(
        '加载 / 刷新译文',
        '重新读取并补全外部 Agent 写入的 .zh.md',
        () => {
          void this.refreshTranslationForReader(reader, { silentIfMissing: false });
        }
      );
      addItem(
        '打开条目目录',
        '在文件管理器中定位 PDF 与译文目录',
        () => {
          void this.openItemDirectoryForReader(reader);
        }
      );
      addItem(
        '打开插件设置',
        '配置翻译模型、封面过滤与 Agent 模板',
        () => {
          this.onOpenSettings();
        }
      );

      (doc.body || doc.documentElement).appendChild(menu);
      activeMenu = menu;
      caretBtn.setAttribute('aria-expanded', 'true');

      // Zotero can resize the reader just after a click while the toolbar settles.
      const positionMenu = () => {
        const anchorRect = wrap.getBoundingClientRect();
        const menuRect = menu.getBoundingClientRect();
        const viewW = doc.defaultView?.innerWidth || 1200;
        const viewH = doc.defaultView?.innerHeight || 800;
        const menuW = menuRect.width || 236;
        const menuH = menuRect.height || 260;

        const left = Math.max(8, Math.min(anchorRect.left, viewW - menuW - 8));
        const top =
          anchorRect.bottom + 4 + menuH <= viewH - 8
            ? anchorRect.bottom + 4
            : Math.max(8, anchorRect.top - menuH - 4);
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
      };
      positionMenu();

      const onOutside = (e: Event) => {
        if (!activeMenu) return;
        const target = e.target as Node | null;
        if (target && (activeMenu.contains(target) || wrap.contains(target))) return;
        closeMenu();
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') closeMenu();
      };
      const onBlur = () => closeMenu();

      doc.addEventListener('mousedown', onOutside, true);
      doc.addEventListener('keydown', onKey, true);
      doc.defaultView?.addEventListener('blur', onBlur);
      doc.defaultView?.addEventListener('resize', positionMenu);

      dismissCleanup = () => {
        doc.removeEventListener('mousedown', onOutside, true);
        doc.removeEventListener('keydown', onKey, true);
        doc.defaultView?.removeEventListener('blur', onBlur);
        doc.defaultView?.removeEventListener('resize', positionMenu);
      };
    };

    const onCaretClick = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (activeMenu) closeMenu();
      else openMenu();
    };
    caretBtn.addEventListener('click', onCaretClick);

    this.toolbarMenuCleanups.set(reader.tabID, () => {
      caretBtn.removeEventListener('click', onCaretClick);
      closeMenu();
      wrap.remove();
    });
  }

  private attachSelectionListener(reader: ZoteroReaderLike): void {
    const win = reader._iframe?.contentWindow ?? reader._iframeWindow;
    const doc = win?.document;
    if (doc && this.selectionDocs.get(reader.tabID) === doc) return;
    this.mouseUpCleanups.get(reader.tabID)?.();
    this.mouseUpCleanups.delete(reader.tabID);
    this.selectionDocs.delete(reader.tabID);
    if (!win || !doc) return;
    this.selectionDocs.set(reader.tabID, doc);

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

    const onFrameLoad = () => this.attachSelectionListener(reader);
    const frame = reader._iframe;
    frame?.addEventListener('load', onFrameLoad);
    doc.addEventListener('mouseup', onMouseUp);
    this.mouseUpCleanups.set(reader.tabID, () => {
      if (timer) safeClearTimeout(timer);
      try {
        frame?.removeEventListener('load', onFrameLoad);
        doc.removeEventListener('mouseup', onMouseUp);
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
      const vb = getReaderPageViewBox(reader, pageIndex);
      const pageW = vb ? vb[2] - vb[0] : 612;
      const pageH = vb ? vb[3] - vb[1] : 792;
      const ox = vb ? vb[0] : 0;
      const oy = vb ? vb[1] : 0;
      for (const r of rawRects) {
        if (Array.isArray(r) && r.length === 4) {
          rects.push(
            pdfJsRectToNorm1000(
              [Number(r[0]) - ox, Number(r[1]) - oy, Number(r[2]) - ox, Number(r[3]) - oy],
              pageW,
              pageH
            )
          );
        }
      }
    }
    return { text, pageIndex, rects };
  }

  private handleRenderTextSelectionPopup(event: Record<string, unknown>): void {
    const reader = event.reader ? this.readerContext(event.reader as ZoteroReaderLike) : undefined;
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
    const cached = this.currentDocument(tabID);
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

  public async openForItem(item: ZoteroItemLike, owner?: Window): Promise<void> {
    const pdfItem = await resolvePdfItem(item);
    if (!pdfItem || owner?.closed) return;
    const reader = await Zotero.Reader.open(pdfItem.id, undefined, owner ? { window: owner } : undefined);
    if (reader?.itemID === pdfItem.id) {
      await this.openOrTranslateForReader(reader, false);
    }
  }

  public async toggleForReader(reader: ZoteroReaderLike): Promise<void> {
    reader = this.readerContext(reader);
    try {
      if (this.splitManager.isOpen(reader.tabID)) {
        this.closePanel(reader.tabID);
        return;
      }
      await this.openOrTranslateForReader(reader, false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      Zotero.logError(new Error(safeDiagnostic(err)));
      this.splitManager.open(reader);
      this.splitManager.showError(reader.tabID, '打开译文面板', msg, stack);
    }
  }

  public async openOrTranslateForReader(reader: ZoteroReaderLike, forceRetranslate: boolean): Promise<void> {
    reader = this.readerContext(reader);
    const current = this.beginLoad(reader);
    this.splitManager.open(reader, '正在加载...');
    let ctx: PdfContext | undefined;
    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!current()) return;
      if (!pdfItem) {
        this.splitManager.showError(reader.tabID, '步骤 1：准备', '无法获取当前阅读器对应的文献条目对象。');
        return;
      }

      ctx = await getPdfContext(pdfItem);
      if (!current()) return;
      this.splitManager.open(reader, ctx.displayTitle);

      if (!forceRetranslate) {
        const existing = await syncExternalTranslation(pdfItem, { mode: 'open' });
        if (!current()) return;
        if (existing) {
          const name = this.displayDocument(reader.tabID, ctx, existing.doc, existing.filePath,
            existing.attachment.key, existing.importedFromSidecar);
          const suffix = existing.importedFromSidecar
            ? existing.hydrated
              ? '（已自动补全定位索引并导入附件）'
              : '（已从条目目录导入附件）'
            : existing.hydrated
              ? '（已自动补全定位索引）'
              : '';
          this.splitManager.appendLog(
            reader.tabID,
            'info',
            `已加载译文：${name}（${existing.doc.blocks.length} 段）${suffix}`
          );
          return;
        }
      }

      await this.runTranslationForReader(reader, { forceRetranslate });
    } catch (err) {
      if (!current()) return;
      if (ctx && err instanceof PendingDraft) return this.showPendingDraft(reader, err, ctx);
      const msg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      Zotero.logError(new Error(safeDiagnostic(err)));
      this.splitManager.showError(reader.tabID, '步骤 1：准备', msg, stack, {
        label: '重新加载', run: () => void this.refreshTranslationForReader(reader),
      });
    }
  }

  public async refreshTranslationForReader(
    reader: ZoteroReaderLike,
    options: { silentIfMissing?: boolean; autoTriggered?: boolean } = {}
  ): Promise<boolean> {
    reader = this.readerContext(reader);
    const current = this.beginLoad(reader);
    this.splitManager.open(reader);
    let ctx: PdfContext | undefined;
    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!current() || !pdfItem) return false;
      ctx = await getPdfContext(pdfItem);
      if (!current()) return false;
      const task = this.prompts.get(reader.tabID);
      const synced = await syncExternalTranslation(pdfItem, {
        mode: options.autoTriggered ? 'focus' : 'manual', base: task?.base, taskPath: task?.info.outputPath,
      });
      if (!current()) return false;
      if (!synced) {
        if (!options.silentIfMissing) {
          const target = await resolveAgentOutputTarget(pdfItem);
          if (!current()) return false;
          this.splitManager.showNotice(
            reader.tabID,
            `暂未找到译文文件（${target.mdFileName}），请先完成翻译或检查输出路径。`
          );
        }
        return false;
      }

      const name = this.displayDocument(reader.tabID, ctx, synced.doc, synced.filePath, synced.attachment.key);

      const details: string[] = [];
      if (synced.importedFromSidecar) details.push('已导入为正式附件');
      if (synced.hydrated) details.push('已自动补全段落定位索引');
      if (synced.cleanedStagingCopy) details.push('已清理暂存副本');
      const prefix = options.autoTriggered ? '检测到外部 Agent 已写入译文，已自动加载' : '已刷新加载译文';
      const msg = `${prefix}：${name}（${synced.doc.blocks.length} 段）${details.length ? ' · ' + details.join('，') : ''}`;
      this.splitManager.showNotice(reader.tabID, msg);
      this.splitManager.appendLog(reader.tabID, 'info', msg);
      return true;
    } catch (err) {
      if (!current()) return false;
      if (ctx && err instanceof PendingDraft) {
        this.showPendingDraft(reader, err, ctx);
        return false;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      Zotero.logError(new Error(safeDiagnostic(err)));
      if (options.autoTriggered) {
        this.splitManager.showNotice(reader.tabID, msg, { tone: 'warn' });
      } else this.splitManager.showError(reader.tabID, '加载译文', msg, stack, {
        label: '重新加载', run: () => void this.refreshTranslationForReader(reader),
      });
      return false;
    }
  }

  public async openItemDirectoryForReader(reader: ZoteroReaderLike): Promise<void> {
    reader = this.readerContext(reader);
    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!pdfItem) return;
      const task = this.prompts.get(reader.tabID);
      if (task?.itemID === reader.itemID) {
        await openOrRevealPath(task.info.outputPath, PathUtils.parent(task.info.outputPath));
        return;
      }
      const target = await resolveAgentOutputTarget(pdfItem);
      const ctx = await getPdfContext(pdfItem);
      const ok = await openOrRevealPath(
        target.registeredPath || ctx.pdfPath || undefined,
        target.outputDir || undefined
      );
      if (!ok) {
        this.splitManager.open(reader, ctx.displayTitle);
        this.splitManager.showNotice(reader.tabID, `无法打开目录：${target.outputDir || '(空路径)'}`);
      }
    } catch (err) {
      Zotero.logError(new Error(safeDiagnostic(err)));
    }
  }

  public async prepareAndCopyAgentPrompt(
    reader: ZoteroReaderLike,
    options: { refreshParse?: boolean } = {}
  ): Promise<boolean> {
    reader = this.readerContext(reader);
    this.trackReader(reader);
    this.splitManager.open(reader);

    if (this.activeJobs.has(reader.tabID)) {
      this.splitManager.showNotice(reader.tabID, '当前文献正在处理中，请稍候...');
      return false;
    }

    const release = this.reserve(reader);
    if (!release) return false;
    let currentStageLabel = '步骤 1：准备 Agent 任务';
    const abortController = createAbortController();
    this.activeJobs.set(reader.tabID, abortController);

    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!pdfItem) throw new Error('无法获取当前阅读器对应的文献条目对象。');

      const ctx = await getPdfContext(pdfItem);
      const cfg = getPluginConfig();
      const paper = getPaperContext(ctx.parentItem);
      const parserLabel = cfg.parserProvider === 'pdfjs' ? '内置 PDF.js' : `MinerU (${cfg.mineruModelVersion})`;

      if (abortController.signal.aborted || reader.itemID !== pdfItem.id) return false;
      this.splitManager.open(reader, ctx.displayTitle);
      this.splitManager.startRun(
        reader.tabID,
        `Agent 协作模式 | 解析=${parserLabel} | 目标=${cfg.targetLang}`
      );

      let sourceBlocks: SourceBlock[];
      let parserName: string;

      if (cfg.parserProvider === 'pdfjs') {
        currentStageLabel = '步骤 2：解析 PDF 结构（内置 PDF.js）';
        this.splitManager.setStep(reader.tabID, 'parsing', '正在使用 Zotero 内置 PDF.js 提取段落与坐标...');
        sourceBlocks = await extractBlocksFromReader(reader, {
          signal: abortController.signal,
          onProgress: (ev) => this.splitManager.showProgress(reader.tabID, ev),
        });
        parserName = 'zotero-pdfjs';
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
          `已读取本地 PDF：${fileName}（${formatBytes(pdfBytes.byteLength)}）`
        );
        currentStageLabel = '步骤 2：解析 PDF 结构（MinerU）';
        const parser = createMinerUParser(cfg, true, options.refreshParse);
        sourceBlocks = await parser.parse({
          pdfBytes,
          fileName,
          signal: abortController.signal,
          onProgress: (ev) => this.splitManager.showProgress(reader.tabID, ev),
        });
        parserName = parser.name;
      }

      currentStageLabel = '步骤 3：生成源文件与提示词';
      this.splitManager.setStep(reader.tabID, 'translating', '正在生成干净源文件与配套定位索引...');

      const pkg = buildAgentSourcePackage(sourceBlocks, {
        sourceFile: ctx.pdfPath ? PathUtils.filename(ctx.pdfPath) : ctx.mdFileName,
        parser: parserName,
        paper,
        targetLang: cfg.targetLang,
        filterNonContent: cfg.filterNonContent,
        filterCoverPage: cfg.filterCoverPage,
      });

      if (abortController.signal.aborted) return false;
      this.clearAgentWatcher(reader.tabID);
      this.prompts.delete(reader.tabID);
      this.splitManager.hideAgentPromptReady(reader.tabID);
      if (!pkg.meta.blocks.length) throw new Error('未提取到可翻译段落，请检查 PDF 或切换解析器。');
      const files = await createAgentTask(pdfItem, pkg, ctx.mdFileName);
      const outputPath = files.outputPath;
      const prompt = renderAgentPrompt(
        {
          sourcePath: files.sourcePath,
          outputPath,
          metaPath: files.metaPath,
          targetLang: cfg.targetLang,
          title: ctx.displayTitle || pkg.inferredTitle,
          journal: paper.journal,
          customPrompt: cfg.translationPrompt,
          blockCount: pkg.visibleBlocks,
          skippedCoverPages: pkg.skippedCoverPages,
        },
        cfg.agentPromptTemplate
      ) + (cfg.agentPromptTemplate && cfg.agentPromptTemplate !== DEFAULT_AGENT_PROMPT_TEMPLATE ? '' : `\n\n全部段落写完且确认无缺漏后，最后单独追加一行 ${files.done} 以便 Zotero 自动接收。`);
      if (abortController.signal.aborted) return false;

      if (!this.splitManager.isOpen(reader.tabID)) return false;
      const copied = await writeTextToClipboard(prompt, this.readerWindow(reader.tabID)?.document);
      if (abortController.signal.aborted || !this.splitManager.isOpen(reader.tabID)) return false;
      const skippedCoverSummary =
        pkg.skippedCoverPages.length > 0
          ? `已自动过滤第 ${pkg.skippedCoverPages.map((d) => `${d.page + 1} 页（${d.publisher}）`).join('、')} 封面页`
          : undefined;

      const info = {
        sourcePath: files.sourcePath,
        outputPath,
        blockCount: pkg.visibleBlocks,
        pendingCount: pkg.pendingBlocks,
        skippedCoverSummary,
        copied,
      };
      this.prompts.set(reader.tabID, { itemID: reader.itemID, prompt, info, base: files.base });
      this.splitManager.showAgentPromptReady(reader.tabID, info);
      this.watchAgentOutput(reader, { outputPath, sidecarPath: '' }, 0);

      const doneMsg = copied
        ? `已复制 Agent 翻译提示词（${pkg.visibleBlocks} 块，待译 ${pkg.pendingBlocks} 块），直接粘贴给外部 Agent 即可。`
        : '已生成源文件与提示词，但剪贴板写入失败，请点击卡片「重新复制提示词」。';
      this.splitManager.finishRun(reader.tabID, doneMsg);
      return copied;
    } catch (err) {
      if (this.activeJobs.get(reader.tabID) !== abortController) return false;
      if (abortController.signal.aborted) {
        this.splitManager.cancelRun(reader.tabID, `已在「${currentStageLabel}」取消生成 Agent 提示词`);
        return false;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      Zotero.logError(new Error(safeDiagnostic(err)));
      this.splitManager.showError(reader.tabID, currentStageLabel, msg, stack, {
        label: '重新生成提示词', run: () => void this.prepareAndCopyAgentPrompt(reader, options),
      });
      return false;
    } finally {
      release();
      if (this.activeJobs.get(reader.tabID) === abortController) this.activeJobs.delete(reader.tabID);
    }
  }

  public async runTranslationForReader(
    reader: ZoteroReaderLike,
    options: { forceRetranslate?: boolean; refreshParse?: boolean; interactive?: boolean } = {}
  ): Promise<{ filePath: string; blockCount: number } | null> {
    reader = this.readerContext(reader);
    this.trackReader(reader);
    this.splitManager.open(reader);

    if (this.activeJobs.has(reader.tabID)) {
      this.splitManager.showNotice(reader.tabID, '当前文献正在翻译中，请稍候...');
      return null;
    }

    const release = this.reserve(reader);
    if (!release) return null;
    let currentStageLabel = '步骤 1：准备';
    const abortController = createAbortController();
    this.activeJobs.set(reader.tabID, abortController);

    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!pdfItem) {
        throw new Error('无法获取当前阅读器对应的文献条目对象。');
      }

      const ctx = await getPdfContext(pdfItem);
      const expected = options.forceRetranslate !== false ? await readRevision(pdfItem) : undefined;
      if (abortController.signal.aborted || reader.itemID !== pdfItem.id) return null;
      this.splitManager.open(reader, ctx.displayTitle);

      const cfg = getPluginConfig();
      const parserLabel = cfg.parserProvider === 'pdfjs' ? '内置 PDF.js' : `MinerU (${cfg.mineruModelVersion})`;
      const providerLabel = getProviderPreset(cfg.llmProvider).name;
      this.splitManager.startRun(
        reader.tabID,
        `解析=${parserLabel} | 厂商=${providerLabel} | 模型=${cfg.llmModel} | 思考=${cfg.reasoningEffort} | 超时=${cfg.llmTimeoutSec}s | 目标=${cfg.targetLang}`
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

      if (!cfg.llmBaseUrl || (!cfg.llmApiKey && providerRequiresApiKey(cfg.llmProvider, cfg.llmBaseUrl))) {
        this.splitManager.showError(
          reader.tabID,
          '步骤 1：准备（配置检查）',
          !cfg.llmBaseUrl ? '请在设置中填写完整的模型服务地址。' : `尚未配置 ${providerLabel} 的 API Key。\n请在插件「设置」中填写 API Key（本地服务或自定义免鉴权地址可留空）。`
        );
        return null;
      }

      const paper = getPaperContext(ctx.parentItem);
      const translator = this.createTranslator(cfg);

      let zmtDoc: ZmtDocument;
      const files = pdfFiles(ctx);
      const outcome: Pick<import('@zmt/core').ProgressEvent, 'summary'> = {};
      const progress = (ev: import('@zmt/core').ProgressEvent) => {
        if (ev.summary) outcome.summary = ev.summary;
        if (this.activeJobs.get(reader.tabID) === abortController && !abortController.signal.aborted && reader.itemID === pdfItem.id) {
          this.splitManager.showProgress(reader.tabID, ev, files);
        }
      };

      if (cfg.parserProvider === 'pdfjs') {
        currentStageLabel = '步骤 2：解析 PDF 结构（内置 PDF.js）';
        this.splitManager.setStep(reader.tabID, 'parsing', '正在使用 Zotero 内置 PDF.js 提取段落与坐标...');
        const sourceBlocks = await extractBlocksFromReader(reader, {
          signal: abortController.signal,
          onProgress: progress,
        });
        this.splitManager.appendLog(reader.tabID, 'info', `本地提取完成，共 ${sourceBlocks.length} 个段落块。`);

        currentStageLabel = '步骤 3：调用大模型翻译';
        const translatedBlocks = await translator.translateBlocks(sourceBlocks, {
          paper,
          signal: abortController.signal,
          onProgress: progress,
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
            progress(ev);
          },
        });
      }

      if (outcome.summary?.translated === 0 && outcome.summary.missingIds.length) {
        throw new Error('所有待译段落均未收到有效译文，未写入附件。请检查模型设置后重试。');
      }
      if (!zmtDoc.blocks.some(block => block.translated.trim())) throw new Error('未生成有效译文，原文件已保留。');
      currentStageLabel = '步骤 4：保存附件';
      this.splitManager.setStep(reader.tabID, 'saving', '正在保存译文附件...');
      const saved = await commitDocument(pdfItem.id, () => saveTranslation(pdfItem, zmtDoc.markdown, {
        replaceExisting: options.forceRetranslate !== false,
        fileName: ctx.mdFileName, expected, signal: abortController.signal,
      }));

      if (this.activeJobs.get(reader.tabID) === abortController) await retireAgentTask(pdfItem).catch(() => undefined);
      if (this.activeJobs.get(reader.tabID) !== abortController || reader.itemID !== pdfItem.id) {
        return { filePath: saved.filePath, blockCount: zmtDoc.blocks.length };
      }
      zmtDoc.markdown = saved.markdown;
      const name = this.displayDocument(reader.tabID, ctx, zmtDoc, saved.filePath, saved.attachment.key);
      const stats = outcome.summary;
      const missing = stats?.missingIds ?? [];
      const counts = stats ? `已译 ${stats.translated} 段，按规则保留 ${stats.preserved} 段，待补译 ${missing.length} 段` : `共 ${zmtDoc.blocks.length} 段`;
      this.splitManager.finishRun(reader.tabID,
        `${saved.updated ? '已更新' : '已保存'}附件 ${name}。${counts}`);
      if (missing.length) {
        const jump = (index: number) => {
          if (this.docsByTab.get(reader.tabID)?.doc !== zmtDoc) return;
          this.splitManager.showNotice(reader.tabID, `${counts}。待补译处保留原文。`, {
            tone: 'warn', durationMs: 60000, actionLabel: `定位待补译 ${index + 1}/${missing.length}`,
            onAction: () => {
              if (this.docsByTab.get(reader.tabID)?.doc !== zmtDoc) return;
              this.splitManager.highlightBlock(reader.tabID, missing[index]);
              if (missing.length > 1) jump((index + 1) % missing.length);
            },
          });
        };
        jump(0);
      }
      return { filePath: saved.filePath, blockCount: zmtDoc.blocks.length };
    } catch (err) {
      if (this.activeJobs.get(reader.tabID) !== abortController) return null;
      const previous = this.currentDocument(reader.tabID);
      if (previous) this.splitManager.showDocument(reader.tabID, previous.doc, previous);
      if (abortController.signal.aborted) {
        this.splitManager.cancelRun(reader.tabID, `已在「${currentStageLabel}」中断并取消翻译`);
        return null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      Zotero.logError(new Error(safeDiagnostic(err)));
      this.splitManager.showError(reader.tabID, currentStageLabel, msg, stack, {
        label: '重试全文翻译', run: () => void this.runTranslationForReader(reader, options),
      });
      return null;
    } finally {
      release();
      if (this.activeJobs.get(reader.tabID) === abortController) this.activeJobs.delete(reader.tabID);
    }
  }

  public async notifyImported(
    pdfItem: ZoteroItemLike,
    doc: ZmtDocument,
    filePath: string,
    openSplitView: boolean,
    attachmentKey?: string
  ): Promise<void> {
    const ctx = await getPdfContext(pdfItem);
    await retireAgentTask(pdfItem).catch(() => undefined);
    const matching = (Zotero.Reader._readers ?? []).filter((r) => r.itemID === pdfItem.id);

    if (matching.length === 0 && openSplitView) {
      const opened = await Zotero.Reader.open(pdfItem.id);
      if (opened) matching.push(opened);
    }

    for (const raw of matching) {
      const reader = this.readerContext(raw);
      if (this.disposed) return;
      if (reader.itemID !== pdfItem.id) continue;
      this.trackReader(reader);
      const visible = openSplitView || this.splitManager.isOpen(reader.tabID);
      if (visible) this.splitManager.open(reader, ctx.displayTitle);
      const name = this.displayDocument(reader.tabID, ctx, doc, filePath, attachmentKey, false);
      if (visible) {
        this.splitManager.finishRun(reader.tabID, `已通过本地接口更新译文：${name}（${doc.blocks.length} 段）`);
      }
    }
  }
}
