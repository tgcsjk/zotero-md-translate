import {
  assembleZmtFromTranslatedBlocks,
  buildAgentSourcePackage,
  getProviderPreset,
  matchSelectionToBlock,
  normalizeMinerUBaseUrl,
  OpenAITranslator,
  pdfJsRectToNorm1000,
  planTranslation,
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
  getFileModifiedTime,
  openOrRevealPath,
  resolveAgentOutputTarget,
  syncExternalTranslation,
  writeAgentTaskFiles,
} from './agentWorkflow';
import {
  getPaperContext,
  getPdfContext,
  patchTranslationBlock,
  resolvePdfItem,
  saveTranslation,
} from './attachmentStore';
import { writeTextToClipboard } from './clipboard';
import { validateKatexFormula, type FormulaRepairTarget } from './markdownPanelView';
import { readCachedMinerUBlocks } from './mineruCache';
import { createMinerUParser } from './mineruDownload';
import { extractBlocksFromReader } from './pdfjsExtractor';
import { getReaderPageViewBox, PdfLocator } from './pdfLocator';
import { getPluginConfig, setPref, type PluginConfig } from './prefs';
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
  private readonly onOpenSettings: () => void;
  private readonly splitManager: SplitPanelManager;
  private readonly pdfLocator = new PdfLocator();
  private readonly docsByTab = new Map<string, { doc: ZmtDocument; filePath: string; title: string }>();
  private readonly activeJobs = new Map<string, CompatAbortController>();
  private readonly blockJobs = new Map<string, CompatAbortController>();
  private readonly undoSnapshots = new Map<string, { previousTranslated: string; label: string }>();
  private readonly writeQueues = new Map<string, Promise<void>>();
  private readonly mouseUpCleanups = new Map<string, () => void>();
  private readonly toolbarMenuCleanups = new Map<string, () => void>();
  private readonly agentWatchers = new Map<string, () => void>();
  private readonly menuIDs: string[] = [];

  private toolbarListener?: (event: Record<string, unknown>) => void;
  private popupListener?: (event: Record<string, unknown>) => void;

  constructor(pluginID: string, rootURI: string, onOpenSettings: () => void) {
    this.pluginID = pluginID;
    this.onOpenSettings = onOpenSettings;
    this.splitManager = new SplitPanelManager(rootURI, {
      onRetranslate: (tabID, refreshParse) => {
        const reader = Zotero.Reader.getByTabID(tabID);
        if (reader) void this.runTranslationForReader(reader, { forceRetranslate: true, refreshParse });
      },
      onStartTranslate: (tabID) => {
        const reader = Zotero.Reader.getByTabID(tabID);
        if (reader) void this.runTranslationForReader(reader, { forceRetranslate: false });
      },
      onCopyAgentPrompt: (tabID, refreshParse) => {
        const reader = Zotero.Reader.getByTabID(tabID);
        if (reader) void this.prepareAndCopyAgentPrompt(reader, { refreshParse });
      },
      onRefreshTranslation: (tabID) => {
        const reader = Zotero.Reader.getByTabID(tabID);
        if (reader) void this.refreshTranslationForReader(reader, { silentIfMissing: false });
      },
      onOpenDirectory: (tabID) => {
        const reader = Zotero.Reader.getByTabID(tabID);
        if (reader) void this.openItemDirectoryForReader(reader);
      },
      onCancel: (tabID) => {
        const controller = this.activeJobs.get(tabID);
        if (controller) {
          controller.abort();
          this.splitManager.appendLog(tabID, 'warn', '正在中断当前任务...');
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
        this.clearAgentWatcher(tabID);
        this.clearTabBlockState(tabID);
        this.pdfLocator.clearTab(tabID);
        this.splitManager.close(tabID);
      },
      onToggleFollow: (_tabID, enabled) => {
        setPref('autoFollowSelection', enabled);
        for (const id of this.splitManager.getOpenTabIDs()) {
          this.splitManager.setFollowState(id, enabled);
        }
      },
      onJumpToBlock: (tabID, target) => {
        const reader = Zotero.Reader.getByTabID(tabID);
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
    this.writeQueues.delete(tabID);
  }

  private createTranslator(cfg: PluginConfig): OpenAITranslator {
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

  private enqueueTabWrite(tabID: string, task: () => Promise<void>): Promise<void> {
    const prev = this.writeQueues.get(tabID) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    this.writeQueues.set(tabID, next);
    return next;
  }

  private async resolveFullSourceForBlocks(
    pdfItem: ZoteroItemLike,
    reader: ZoteroReaderLike | undefined,
    cfg: PluginConfig,
    doc: ZmtDocument,
    blockIds: string[]
  ): Promise<{ resolvedSrcById: Map<string, string>; fallbackPolishIds: Set<string> }> {
    const resolvedSrcById = new Map<string, string>();
    const fallbackPolishIds = new Set<string>();
    const needsLookup: TranslatedBlock[] = [];

    for (const id of blockIds) {
      const b = doc.blocks.find((x) => x.id === id);
      if (!b) continue;
      const src = (b.src ?? '').trim();
      const maybeTruncated = src.length >= 1550 && !/[.!?。！？$)\]”’"']\s*$/.test(src);
      if (src && !maybeTruncated) {
        resolvedSrcById.set(id, src);
      } else {
        needsLookup.push(b);
      }
    }

    if (needsLookup.length === 0) {
      return { resolvedSrcById, fallbackPolishIds };
    }

    // Tier 2: Read-only lookup from local MinerU cache (zero cloud upload!)
    try {
      const ctx = await getPdfContext(pdfItem);
      if (ctx.pdfPath && (await IOUtils.exists(ctx.pdfPath))) {
        const pdfBytes = toLocalUint8Array(await IOUtils.read(ctx.pdfPath));
        const cachedRaw = pdfBytes && pdfBytes.byteLength > 0
          ? await readCachedMinerUBlocks(cfg, pdfBytes)
          : null;
        if (cachedRaw && cachedRaw.length > 0) {
          const planned = planTranslation(cachedRaw, {
            filterNonContent: cfg.filterNonContent,
            filterCoverPage: cfg.filterCoverPage,
          }).visible;
          const byId = new Map(planned.map((sb) => [sb.id, sb]));
          const fakeMeta = {
            version: 1 as const,
            coordSpace: 'norm1000' as const,
            createdAt: '',
            blocks: planned.map((sb) => ({
              id: sb.id,
              page: sb.page,
              type: sb.type,
              bbox: sb.bbox,
              src: sb.src,
            })),
          };
          for (const b of needsLookup) {
            const direct = byId.get(b.id);
            if (direct && direct.src.trim().length > (b.src ?? '').trim().length) {
              resolvedSrcById.set(b.id, direct.src.trim());
              continue;
            }
            if (direct?.src.trim()) {
              resolvedSrcById.set(b.id, direct.src.trim());
              continue;
            }
            if (b.bbox || (b.src ?? '').trim()) {
              const hit = matchSelectionToBlock(fakeMeta, {
                pageIndex: b.page,
                text: (b.src ?? '').trim(),
                rects: b.bbox ? [b.bbox] : undefined,
              });
              const matched = hit ? byId.get(hit.blockId) : undefined;
              if (matched?.src.trim()) {
                resolvedSrcById.set(b.id, matched.src.trim());
              }
            }
          }
        }
      }
    } catch {
      // Cache lookup is best-effort only
    }

    // Tier 3: PDF.js page-local fallback if still missing original text completely
    const stillMissing = needsLookup.filter(
      (b) => !resolvedSrcById.has(b.id) && !(b.src ?? '').trim()
    );
    if (stillMissing.length > 0 && reader) {
      try {
        const pdfBlocks = await extractBlocksFromReader(reader);
        const fakeMeta = {
          version: 1 as const,
          coordSpace: 'norm1000' as const,
          createdAt: '',
          blocks: pdfBlocks.map((sb) => ({
            id: sb.id,
            page: sb.page,
            type: sb.type,
            bbox: sb.bbox,
            src: sb.src,
          })),
        };
        const byId = new Map(pdfBlocks.map((sb) => [sb.id, sb]));
        for (const b of stillMissing) {
          if (!b.bbox) continue;
          const hit = matchSelectionToBlock(fakeMeta, {
            pageIndex: b.page,
            text: '',
            rects: [b.bbox],
          });
          const matched = hit && hit.iouScore >= 0.45 ? byId.get(hit.blockId) : undefined;
          if (matched?.src.trim()) {
            resolvedSrcById.set(b.id, matched.src.trim());
          }
        }
      } catch {
        // Fallback silently to polish mode below
      }
    }

    // Keep existing (possibly truncated) src if present, else mark polish mode
    for (const b of needsLookup) {
      if (resolvedSrcById.has(b.id)) continue;
      const existingSrc = (b.src ?? '').trim();
      if (existingSrc) {
        resolvedSrcById.set(b.id, existingSrc);
      } else {
        fallbackPolishIds.add(b.id);
      }
    }

    return { resolvedSrcById, fallbackPolishIds };
  }

  private async persistBlockUpdate(
    tabID: string,
    pdfItem: ZoteroItemLike,
    blockId: string,
    newTranslated: string,
    previousTranslated: string,
    label: string
  ): Promise<TranslatedBlock | null> {
    let updatedBlock: TranslatedBlock | null = null;
    await this.enqueueTabWrite(tabID, async () => {
      const cached = this.docsByTab.get(tabID);
      if (!cached) return;
      const idx = cached.doc.blocks.findIndex((b) => b.id === blockId);
      if (idx < 0) return;
      const nextBlock: TranslatedBlock = { ...cached.doc.blocks[idx], translated: newTranslated };
      const nextBlocks = cached.doc.blocks.slice();
      nextBlocks[idx] = nextBlock;
      const nextDoc: ZmtDocument = { ...cached.doc, blocks: nextBlocks };
      const saved = await patchTranslationBlock(pdfItem, cached.filePath, nextDoc, blockId, nextBlock);
      nextDoc.markdown = saved.markdown;
      this.docsByTab.set(tabID, {
        ...cached,
        doc: nextDoc,
        filePath: saved.filePath,
      });
      this.undoSnapshots.set(this.blockKey(tabID, blockId), {
        previousTranslated,
        label,
      });
      updatedBlock = nextBlock;
    });
    return updatedBlock;
  }

  public async retranslateSelectedBlocks(tabID: string, rawBlockIds: string[]): Promise<boolean> {
    const cached = this.docsByTab.get(tabID);
    if (!cached) return false;
    if (this.activeJobs.has(tabID)) {
      this.splitManager.showNotice(tabID, '整篇翻译正在进行中，请等待完成后再局部重译。', { tone: 'warn' });
      return false;
    }

    const uniqueIds = Array.from(new Set(rawBlockIds)).filter((id) =>
      cached.doc.blocks.some((b) => b.id === id)
    );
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

    const reader = Zotero.Reader.getByTabID(tabID);
    const pdfItem = reader ? await Zotero.Items.getAsync(reader.itemID) : null;
    if (!pdfItem) {
      this.splitManager.showNotice(tabID, '未找到当前阅读器对应的 PDF 条目，无法写回译文。', { tone: 'error' });
      return false;
    }

    const controller = createAbortController();
    const busyLabel = uniqueIds.length === 1 ? '正在重译该段…' : `正在重译所选 ${uniqueIds.length} 段…`;
    for (const id of uniqueIds) {
      this.blockJobs.set(this.blockKey(tabID, id), controller);
      this.splitManager.setBlockBusy(tabID, id, busyLabel, () => controller.abort());
    }

    try {
      const ctx = await getPdfContext(pdfItem);
      const paper = getPaperContext(ctx.parentItem);
      const { resolvedSrcById, fallbackPolishIds } = await this.resolveFullSourceForBlocks(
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

      const usePolish = fallbackPolishIds.size === uniqueIds.length;
      const targetSourceBlocks: SourceBlock[] = targetIndices.map((idx) => {
        const b = allBlocks[idx];
        const resolvedSrc = resolvedSrcById.get(b.id);
        return {
          id: b.id,
          page: b.page,
          type: b.type,
          bbox: b.bbox,
          level: b.level,
          role: b.role,
          src: usePolish ? b.translated : (resolvedSrc ?? (b.src || b.translated)),
        };
      });

      const translator = this.createTranslator(cfg);
      const mapped = await translator.retranslateBlocks(targetSourceBlocks, {
        paper,
        beforeContext,
        afterContext,
        openingReference,
        polishMode: usePolish,
        signal: controller.signal,
        onStatus: (msg) => {
          for (const id of uniqueIds) {
            this.splitManager.setBlockBusy(tabID, id, msg, () => controller.abort());
          }
        },
      });
      if (controller.signal.aborted) throw new Error('Operation aborted');

      let updatedCount = 0;
      for (const idx of targetIndices) {
        const orig = allBlocks[idx];
        const nextText = mapped[orig.id]?.trim();
        if (!nextText) continue;
        const updated = await this.persistBlockUpdate(
          tabID,
          pdfItem,
          orig.id,
          nextText,
          orig.translated,
          '重译'
        );
        if (updated) {
          this.splitManager.updateBlock(tabID, updated, { flash: true });
          updatedCount++;
        }
      }

      if (updatedCount > 0) {
        const polishHint = usePolish ? '（未找到原文，已按上下文润色）' : '';
        const msg =
          updatedCount === 1
            ? `已重新翻译该段并写回 .md${polishHint}`
            : `已重新翻译 ${updatedCount} 段并写回 .md${polishHint}`;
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
      Zotero.logError(err);
      this.splitManager.appendLog(tabID, 'error', `局部重译失败：${msg}`);
      this.splitManager.showNotice(tabID, `局部重译失败（原内容未改动）：${msg}`, {
        tone: 'error',
        actionLabel: '重试',
        onAction: () => void this.retranslateSelectedBlocks(tabID, uniqueIds),
      });
      return false;
    } finally {
      for (const id of uniqueIds) {
        this.blockJobs.delete(this.blockKey(tabID, id));
        this.splitManager.setBlockBusy(tabID, id, null);
      }
    }
  }

  public async repairFormulaForBlock(tabID: string, target: FormulaRepairTarget): Promise<boolean> {
    const cached = this.docsByTab.get(tabID);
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

    const reader = Zotero.Reader.getByTabID(tabID);
    const pdfItem = reader ? await Zotero.Items.getAsync(reader.itemID) : null;
    if (!pdfItem) {
      this.splitManager.showNotice(tabID, '未找到当前阅读器对应的 PDF 条目，无法写回修复结果。', { tone: 'error' });
      return false;
    }

    const controller = createAbortController();
    this.blockJobs.set(key, controller);
    this.splitManager.setBlockBusy(tabID, blockId, 'AI 修复公式中…', () => controller.abort());

    try {
      const ctx = await getPdfContext(pdfItem);
      const paper = getPaperContext(ctx.parentItem);
      const { resolvedSrcById } = await this.resolveFullSourceForBlocks(
        pdfItem,
        reader,
        cfg,
        cached.doc,
        [blockId]
      );
      const sourceParagraph = resolvedSrcById.get(blockId) ?? (origBlock.src || undefined);
      const translator = this.createTranslator(cfg);
      let workingMarkdown = origBlock.translated;

      if (target.mode === 'single-math' && target.items && target.items.length > 0) {
        const ordered = target.items.slice().sort((a, b) => b.mathIndex - a.mathIndex);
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
          let snippetErr = '';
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
          throw new Error('模型改动了公式外的正文或未能定位原始片段，为保护原文已放弃写入。');
        }
        workingMarkdown = patched.markdown;
      } else {
        return false;
      }

      if (workingMarkdown === origBlock.translated) {
        this.splitManager.showNotice(tabID, '公式内容无变化。');
        return false;
      }

      const updated = await this.persistBlockUpdate(
        tabID,
        pdfItem,
        blockId,
        workingMarkdown,
        origBlock.translated,
        '修复公式'
      );
      if (!updated) return false;

      this.splitManager.updateBlock(tabID, updated, { flash: true });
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
      Zotero.logError(err);
      this.splitManager.appendLog(tabID, 'error', `AI 修复公式失败：${msg}`);
      this.splitManager.showNotice(tabID, `AI 修复公式失败（原内容未改动）：${msg}`, {
        tone: 'error',
        actionLabel: '重试',
        onAction: () => void this.repairFormulaForBlock(tabID, target),
      });
      return false;
    } finally {
      this.blockJobs.delete(key);
      this.splitManager.setBlockBusy(tabID, blockId, null);
    }
  }

  public async undoBlockChange(tabID: string, blockId: string): Promise<boolean> {
    const key = this.blockKey(tabID, blockId);
    const snap = this.undoSnapshots.get(key);
    const cached = this.docsByTab.get(tabID);
    if (!snap || !cached) return false;
    if (this.blockJobs.has(key)) {
      this.splitManager.showNotice(tabID, '该段正在处理中，请稍候…', { tone: 'warn' });
      return false;
    }
    const reader = Zotero.Reader.getByTabID(tabID);
    const pdfItem = reader ? await Zotero.Items.getAsync(reader.itemID) : null;
    if (!pdfItem) return false;

    try {
      let restoredBlock: TranslatedBlock | null = null;
      await this.enqueueTabWrite(tabID, async () => {
        const current = this.docsByTab.get(tabID);
        if (!current) return;
        const idx = current.doc.blocks.findIndex((b) => b.id === blockId);
        if (idx < 0) return;
        const nextBlock: TranslatedBlock = { ...current.doc.blocks[idx], translated: snap.previousTranslated };
        const nextBlocks = current.doc.blocks.slice();
        nextBlocks[idx] = nextBlock;
        const nextDoc: ZmtDocument = { ...current.doc, blocks: nextBlocks };
        const saved = await patchTranslationBlock(pdfItem, current.filePath, nextDoc, blockId, nextBlock);
        nextDoc.markdown = saved.markdown;
        this.docsByTab.set(tabID, {
          ...current,
          doc: nextDoc,
          filePath: saved.filePath,
        });
        restoredBlock = nextBlock;
      });
      this.undoSnapshots.delete(key);
      if (restoredBlock) {
        this.splitManager.updateBlock(tabID, restoredBlock, { flash: true });
        this.splitManager.showNotice(tabID, '已撤销修改并恢复原内容');
        this.splitManager.appendLog(tabID, 'info', `已撤销段落 ${blockId} 的「${snap.label}」修改`);
        return true;
      }
      return false;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.splitManager.showNotice(tabID, `撤销失败：${msg}`, { tone: 'error' });
      return false;
    }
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
    for (const controller of this.blockJobs.values()) {
      controller.abort();
    }
    this.blockJobs.clear();
    this.undoSnapshots.clear();
    this.writeQueues.clear();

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
    this.clearAgentWatcher(reader.tabID);
    const win = Zotero.getMainWindow();
    if (!win || typeof win.addEventListener !== 'function') return;

    let checking = false;
    const onFocus = async () => {
      if (checking || !this.splitManager.isOpen(reader.tabID)) return;
      checking = true;
      try {
        const outMtime = targetPaths.outputPath ? await getFileModifiedTime(targetPaths.outputPath) : 0;
        const sideMtime = targetPaths.sidecarPath ? await getFileModifiedTime(targetPaths.sidecarPath) : 0;
        const latest = Math.max(outMtime, sideMtime);
        if (latest > 0 && latest > baselineMtime) {
          const loaded = await this.refreshTranslationForReader(reader, { silentIfMissing: true, autoTriggered: true });
          if (loaded) {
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
    this.agentWatchers.set(reader.tabID, () => {
      try {
        win.removeEventListener('focus', onFocus);
      } catch {
        // ignore closed window
      }
    });
  }

  private handleRenderToolbar(event: Record<string, unknown>): void {
    const reader = event.reader as ZoteroReaderLike | undefined;
    const doc = event.doc as Document | undefined;
    const append = event.append as ((el: HTMLElement) => void) | undefined;
    if (!reader || !doc || typeof append !== 'function') return;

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
      doc.defaultView?.addEventListener('resize', onBlur);

      dismissCleanup = () => {
        doc.removeEventListener('mousedown', onOutside, true);
        doc.removeEventListener('keydown', onKey, true);
        doc.defaultView?.removeEventListener('blur', onBlur);
        doc.defaultView?.removeEventListener('resize', onBlur);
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
        const existing = await syncExternalTranslation(pdfItem);
        if (existing) {
          this.docsByTab.set(reader.tabID, {
            doc: existing.doc,
            filePath: existing.filePath,
            title: ctx.displayTitle,
          });
          this.splitManager.hideAgentPromptReady(reader.tabID);
          this.splitManager.showDocument(reader.tabID, existing.doc, {
            title: ctx.displayTitle,
            filePath: existing.filePath,
          });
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
            `已加载译文：${ctx.mdFileName}（${existing.doc.blocks.length} 段）${suffix}`
          );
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

  public async refreshTranslationForReader(
    reader: ZoteroReaderLike,
    options: { silentIfMissing?: boolean; autoTriggered?: boolean } = {}
  ): Promise<boolean> {
    this.splitManager.open(reader);
    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!pdfItem) return false;
      const ctx = await getPdfContext(pdfItem);
      const synced = await syncExternalTranslation(pdfItem);
      if (!synced) {
        if (!options.silentIfMissing) {
          const target = await resolveAgentOutputTarget(pdfItem);
          this.splitManager.showNotice(
            reader.tabID,
            `暂未找到译文文件（${target.mdFileName}），请先完成翻译或检查输出路径。`
          );
        }
        return false;
      }

      this.docsByTab.set(reader.tabID, {
        doc: synced.doc,
        filePath: synced.filePath,
        title: ctx.displayTitle,
      });
      this.splitManager.hideAgentPromptReady(reader.tabID);
      this.splitManager.showDocument(reader.tabID, synced.doc, {
        title: ctx.displayTitle,
        filePath: synced.filePath,
      });

      const details: string[] = [];
      if (synced.importedFromSidecar) details.push('已导入为正式附件');
      if (synced.hydrated) details.push('已自动补全段落定位索引');
      if (synced.cleanedStagingCopy) details.push('已清理暂存副本');
      const prefix = options.autoTriggered ? '检测到外部 Agent 已写入译文，已自动加载' : '已刷新加载译文';
      const msg = `${prefix}：${ctx.mdFileName}（${synced.doc.blocks.length} 段）${details.length ? ' · ' + details.join('，') : ''}`;
      this.splitManager.showNotice(reader.tabID, msg);
      this.splitManager.appendLog(reader.tabID, 'info', msg);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      Zotero.logError(err);
      this.splitManager.showError(reader.tabID, '加载译文', msg, stack);
      return false;
    }
  }

  public async openItemDirectoryForReader(reader: ZoteroReaderLike): Promise<void> {
    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!pdfItem) return;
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
      Zotero.logError(err);
    }
  }

  public async prepareAndCopyAgentPrompt(
    reader: ZoteroReaderLike,
    options: { refreshParse?: boolean } = {}
  ): Promise<boolean> {
    this.splitManager.open(reader);

    if (this.activeJobs.has(reader.tabID)) {
      this.splitManager.showNotice(reader.tabID, '当前文献正在处理中，请稍候...');
      return false;
    }

    let currentStageLabel = '步骤 1：准备 Agent 任务';
    const abortController = createAbortController();
    this.activeJobs.set(reader.tabID, abortController);

    try {
      const pdfItem = await Zotero.Items.getAsync(reader.itemID);
      if (!pdfItem) throw new Error('无法获取当前阅读器对应的文献条目对象。');

      const ctx = await getPdfContext(pdfItem);
      const cfg = getPluginConfig();
      const target = await resolveAgentOutputTarget(pdfItem);
      const paper = getPaperContext(ctx.parentItem);
      const parserLabel = cfg.parserProvider === 'pdfjs' ? '内置 PDF.js' : `MinerU (${cfg.mineruModelVersion})`;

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

      const files = await writeAgentTaskFiles(pdfItem.key, pkg);
      const outputPath = target.outputPath || PathUtils.join(files.taskDir, ctx.mdFileName);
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
      );

      const baselineMtime = Math.max(
        await getFileModifiedTime(outputPath),
        target.sidecarPath ? await getFileModifiedTime(target.sidecarPath) : 0
      );

      const copied = await writeTextToClipboard(prompt, Zotero.getMainWindow()?.document);
      const skippedCoverSummary =
        pkg.skippedCoverPages.length > 0
          ? `已自动过滤第 ${pkg.skippedCoverPages.map((d) => `${d.page + 1} 页（${d.publisher}）`).join('、')} 封面页`
          : undefined;

      this.splitManager.showAgentPromptReady(reader.tabID, {
        sourcePath: files.sourcePath,
        outputPath,
        blockCount: pkg.visibleBlocks,
        pendingCount: pkg.pendingBlocks,
        skippedCoverSummary,
      });

      this.watchAgentOutput(
        reader,
        { outputPath, sidecarPath: target.sidecarPath },
        baselineMtime
      );

      const doneMsg = copied
        ? `已复制 Agent 翻译提示词（${pkg.visibleBlocks} 块，待译 ${pkg.pendingBlocks} 块），直接粘贴给外部 Agent 即可。`
        : '已生成源文件与提示词，但剪贴板写入失败，请点击卡片「重新复制提示词」。';
      this.splitManager.finishRun(reader.tabID, doneMsg);
      return copied;
    } catch (err) {
      if (abortController.signal.aborted) {
        this.splitManager.cancelRun(reader.tabID, `已在「${currentStageLabel}」取消生成 Agent 提示词`);
        return false;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      Zotero.logError(err);
      this.splitManager.showError(reader.tabID, currentStageLabel, msg, stack);
      return false;
    } finally {
      this.activeJobs.delete(reader.tabID);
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

      if (!cfg.llmApiKey && providerRequiresApiKey(cfg.llmProvider, cfg.llmBaseUrl)) {
        this.splitManager.showError(
          reader.tabID,
          '步骤 1：准备（配置检查）',
          `尚未配置 ${providerLabel} 的 API Key。\n请在插件「设置」中填写 API Key（本地服务或自定义免鉴权地址可留空）。`
        );
        return null;
      }

      const paper = getPaperContext(ctx.parentItem);
      const translator = this.createTranslator(cfg);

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
