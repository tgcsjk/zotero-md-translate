import {
  inspectMarkdown,
  parseZmtMarkdown,
  serializeZmtMarkdown,
  type MetaWithoutBlocks,
  type TranslatedBlock,
  type ZmtDocument,
} from '@zmt/core';
import {
  claimDocument,
  commitDocument,
  readRevision,
  findTranslationAttachment,
  getPdfContext,
  normalizeFsPath,
  resolvePdfItem,
  saveTranslation,
} from './attachmentStore';
import { extractBlocksFromReader } from './pdfjsExtractor';
import { createMinerUParser, MissingMinerUTokenError } from './mineruDownload';
import { getPluginConfig, safeDiagnostic } from './prefs';
import type { ReaderController } from './readerController';
import { safeParseQueryString, toLocalUint8Array } from './runtimeCompat';
import type { ZoteroItemLike, ZoteroReaderLike, ZoteroServerEndpointConstructor, ZoteroServerRequest } from './zoteroTypes';

function registerEndpoint(
  path: string,
  proto: {
    supportedMethods: string[];
    supportedDataTypes?: string[];
    permitBookmarklet?: boolean;
    init(request: ZoteroServerRequest): Promise<[number, string, string]>;
  }
): void {
  const ctor = function () {} as unknown as ZoteroServerEndpointConstructor;
  ctor.prototype = proto;
  Zotero.Server.Endpoints[path] = ctor;
}

const ENDPOINT_PATHS = [
  '/zmt/status',
  '/zmt/items',
  '/zmt/extract',
  '/zmt/translate',
  '/zmt/import',
] as const;

function jsonResponse(status: number, body: unknown): [number, string, string] {
  return [status, 'application/json; charset=utf-8', JSON.stringify(body)];
}

function getHeader(request: ZoteroServerRequest, name: string): string {
  const lower = name.toLowerCase();
  const headers = request.headers;
  if (!headers) return '';
  if (typeof (headers as { get?: (n: string) => string | null }).get === 'function') {
    return (headers as { get(n: string): string | null }).get(name) || '';
  }
  const map = headers as Record<string, string>;
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === lower) return String(v ?? '');
  }
  return '';
}

function checkAuth(request: ZoteroServerRequest): [number, string, string] | null {
  const cfg = getPluginConfig();
  if (!cfg.enableLocalApi) {
    return jsonResponse(403, { error: 'ZMT local HTTP API is disabled in plugin preferences.' });
  }
  if (!cfg.localApiToken) return null;
  const auth = getHeader(request, 'authorization');
  const tokenHeader = getHeader(request, 'x-zmt-token');
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  if (bearer === cfg.localApiToken || tokenHeader === cfg.localApiToken) {
    return null;
  }
  return jsonResponse(401, { error: 'Unauthorized: invalid or missing local API token.' });
}

function parseQuery(request: ZoteroServerRequest): Record<string, string> {
  const out: Record<string, string> = {};
  if (request.query && typeof request.query === 'object') {
    for (const [k, v] of Object.entries(request.query)) {
      out[k] = String(v ?? '');
    }
  }
  if (request.searchParams) {
    request.searchParams.forEach((v, k) => {
      out[k] = v;
    });
  }
  if (typeof request.data === 'string' && !request.data.trim().startsWith('{')) {
    Object.assign(out, safeParseQueryString(request.data));
  }
  return out;
}

class InvalidRequest extends Error {}

function parseJsonBody(request: ZoteroServerRequest): Record<string, unknown> {
  if (request.data === undefined || request.data === '') return {};
  const body = typeof request.data === 'string' ? JSON.parse(request.data) : request.data;
  if (!body || Array.isArray(body) || typeof body !== 'object') throw new InvalidRequest('Expected a JSON object.');
  const data = body as Record<string, unknown>;
  for (const key of ['force', 'refreshParse', 'replaceExisting', 'openSplitView', 'createIfMissing']) {
    if (key in data && typeof data[key] !== 'boolean') throw new InvalidRequest(key + ' must be boolean.');
  }
  for (const key of ['itemKey', 'pdfPath', 'fileName', 'parser']) {
    if (key in data && (typeof data[key] !== 'string' || !data[key].trim())) throw new InvalidRequest('Invalid ' + key);
  }
  return data;
}

function validateBlocks(blocks: TranslatedBlock[]) {
  const ids = new Set<string>();
  for (const b of blocks) {
    const box = b?.bbox;
    if (!b || typeof b.id !== 'string' || !/^[\w.-]+$/.test(b.id) || ids.has(b.id) ||
        !Number.isSafeInteger(b.page) || b.page < 0 || typeof b.src !== 'string' ||
        typeof b.translated !== 'string' || !b.translated.trim() ||
        !['text','heading','equation','table','list','code','footnote','figure_caption','other'].includes(b.type) ||
        (b.level !== undefined && (!Number.isInteger(b.level) || b.level < 1 || b.level > 6)) ||
        (box !== undefined && (!Array.isArray(box) || box.length !== 4 ||
          box.some(v => !Number.isFinite(v) || v < 0 || v > 1000) || box[0] > box[2] || box[1] > box[3]))) {
      throw new InvalidRequest('Invalid block content, duplicate ID, page or coordinates.');
    }
    ids.add(b.id);
  }
  if (!ids.size) throw new InvalidRequest('Empty translation.');
}

function authorizedPath(path: string): boolean {
  return !!getPluginConfig().localApiToken ||
    !!Zotero.getMainWindow()?.confirm(`本地工具请求读取库外 PDF，可能导入 Zotero 或提交给云解析服务。是否允许？\n${path}`);
}

async function checkPdf(path: string, external = false) {
  if (!/\.pdf$/i.test(path) || !await IOUtils.exists(path)) throw new InvalidRequest('Expected a readable PDF.');
  const stat = await IOUtils.stat?.(path);
  if ((stat?.type && stat.type !== 'regular') || (external && stat?.size && stat.size > 512 * 1024 * 1024)) {
    throw new InvalidRequest('Expected a regular PDF up to 512 MiB.');
  }
  const head = await IOUtils.read(path, { maxBytes: 1024 });
  if (!String.fromCharCode(...head.slice(0, 1024)).includes('%PDF-')) throw new InvalidRequest('Invalid PDF header.');
}

async function findPdfItemByPath(pdfPath: string): Promise<ZoteroItemLike | null> {
  const targetNorm = normalizeFsPath(pdfPath);
  const s = new Zotero.Search();
  s.libraryID = Zotero.Libraries.userLibraryID;
  s.addCondition('itemType', 'is', 'attachment');
  s.addCondition('contentType', 'is', 'application/pdf');
  const ids = await s.search();

  for (const id of ids) {
    const item = await Zotero.Items.getAsync(id);
    if (!item) continue;
    const fp = await item.getFilePathAsync();
    if (fp && normalizeFsPath(fp) === targetNorm) {
      return item;
    }
  }
  return null;
}

async function resolveTargetPdf(params: {
  itemKey?: string;
  pdfPath?: string;
  createIfMissing?: boolean;
  title?: string;
}): Promise<{ pdfItem: ZoteroItemLike; created: boolean } | null> {
  if (params.itemKey) {
    const item = await Zotero.Items.getByLibraryAndKeyAsync(Zotero.Libraries.userLibraryID, params.itemKey);
    if (!item) return null;
    const pdf = await resolvePdfItem(item);
    if (pdf) return { pdfItem: pdf, created: false };
    return null;
  }

  if (params.pdfPath) {
    const existing = await findPdfItemByPath(params.pdfPath);
    if (existing) return { pdfItem: existing, created: false };

    if (params.createIfMissing && (await IOUtils.exists(params.pdfPath))) {
      if (!authorizedPath(params.pdfPath)) throw new InvalidRequest('PDF access not authorized.');
      await checkPdf(params.pdfPath, true);
      const imported = await Zotero.Attachments.importFromFile({
        file: params.pdfPath,
        libraryID: Zotero.Libraries.userLibraryID,
        title: params.title || PathUtils.filename(params.pdfPath),
        contentType: 'application/pdf',
      });
      return { pdfItem: imported, created: true };
    }
  }

  return null;
}

type ReaderWindow = Window & {
  Zotero_Tabs?: Pick<typeof Zotero_Tabs, 'selectedID'>;
  reader?: ZoteroReaderLike;
};

function recentWindow(): ReaderWindow | undefined {
  // An external CLI usually has focus itself. Include the old standalone
  // reader windows, and don't let getMainWindow() prefer a library in 11.
  const services = typeof Services !== 'undefined' ? Services : undefined;
  if (services?.focus?.activeWindow) return services.focus.activeWindow;
  if (services?.wm) return services.wm.getMostRecentWindow(null) ?? undefined;
  const windows = Zotero.getMainWindows?.();
  if (windows) return windows.length === 1 ? windows[0] : undefined;
  return Zotero.getMainWindow?.();
}

function isLiveReader(reader: ZoteroReaderLike & { _isTabClosed?: boolean }): boolean {
  return !reader._isTabClosed && reader._iframe?.isConnected !== false &&
    !reader._iframe?.ownerDocument?.defaultView?.closed;
}

function getActiveReader(): ZoteroReaderLike | undefined {
  try {
    const win = recentWindow();
    if (!win || win.closed) return;
    const tabs = win.Zotero_Tabs;
    // 7–10 attach a detached reader directly to reader.xhtml. A library,
    // note or unloaded tab must never silently select a background PDF.
    const id = tabs?.selectedID;
    const reader = tabs ? (id ? Zotero.Reader.getByTabID(id) : undefined) : win.reader;
    if (!reader || !isLiveReader(reader) || (tabs ? reader.tabID !== id : reader.tabID)) return;
    const owner = reader._iframe?.ownerDocument?.defaultView;
    if (owner && owner !== win) return;
    return reader;
  } catch {
    // A window or browser being destroyed may already be a dead wrapper.
    return;
  }
}

interface ActivePdf {
  reader: ZoteroReaderLike;
  pdfItem: ZoteroItemLike;
}

function stillSelected({ reader, pdfItem }: ActivePdf): boolean {
  return getActiveReader() === reader && reader.itemID === pdfItem.id;
}

async function activePdf(): Promise<ActivePdf | undefined> {
  const reader = getActiveReader();
  if (!reader) return;
  const pdfItem = await Zotero.Items.getAsync(reader.itemID);
  if (!pdfItem || !pdfItem.isPDFAttachment()) return;
  const active = { reader, pdfItem };
  return stillSelected(active) ? active : undefined;
}

const NO_ACTIVE_PDF = 'Select a PDF in Zotero or specify its itemKey or pdfPath.';

function checkSelection(active: ActivePdf | undefined): void {
  if (active && !stillSelected(active)) throw new InvalidRequest(NO_ACTIVE_PDF);
}

function matchingReader(itemID: number): ZoteroReaderLike | undefined {
  const active = getActiveReader();
  if (active?.itemID === itemID) return active;
  return Zotero.Reader._readers?.find(r => r.itemID === itemID && isLiveReader(r));
}

export class LocalServer {
  private readonly controller: ReaderController;
  private readonly version: string;

  constructor(controller: ReaderController, version: string) {
    this.controller = controller;
    this.version = version;
  }

  public register(): void {
    const self = this;

    // GET /zmt/status
    registerEndpoint('/zmt/status', {
      supportedMethods: ['GET'],
      permitBookmarklet: false,
      async init(request: ZoteroServerRequest) {
        const authErr = checkAuth(request);
        if (authErr) return authErr;

        const active = await activePdf();
        let activePaper: Record<string, unknown> | null = null;
        if (active) {
          const { reader, pdfItem } = active;
          const ctx = await getPdfContext(pdfItem);
          const mdAtt = await findTranslationAttachment(pdfItem).catch(() => null);
          const translationPath = mdAtt ? (await mdAtt.getFilePathAsync()) || null : null;
          if (stillSelected(active)) {
            activePaper = {
              tabID: reader.tabID,
              pdfItemKey: pdfItem.key,
              parentItemKey: ctx.parentItem?.key ?? null,
              title: ctx.displayTitle,
              pdfPath: ctx.pdfPath,
              hasTranslation: Boolean(mdAtt),
              translationFileName: mdAtt?.attachmentFilename || ctx.mdFileName,
              translationPath,
            };
          }
        }

        const cfg = getPluginConfig();
        return jsonResponse(200, {
          ok: true,
          plugin: 'zotero-md-translate',
          version: self.version,
          parserProvider: cfg.parserProvider,
          hasMinerUToken: Boolean(cfg.mineruApiToken),
          hasLlmKey: Boolean(cfg.llmApiKey),
          llmProvider: cfg.llmProvider,
          llmModel: cfg.llmModel,
          reasoningEffort: cfg.reasoningEffort,
          llmTimeoutSec: cfg.llmTimeoutSec,
          activePaper,
        });
      },
    });

    // GET /zmt/items?q=...&limit=20
    registerEndpoint('/zmt/items', {
      supportedMethods: ['GET'],
      permitBookmarklet: false,
      async init(request: ZoteroServerRequest) {
        const authErr = checkAuth(request);
        if (authErr) return authErr;

        const query = parseQuery(request);
        const q = (query.q || '').trim();
        const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));

        const s = new Zotero.Search();
        s.libraryID = Zotero.Libraries.userLibraryID;
        if (q) {
          s.addCondition('quicksearch-titleCreatorYear', 'contains', q);
        }
        s.addCondition('itemType', 'isNot', 'annotation');
        s.addCondition('itemType', 'isNot', 'note');
        const ids = await s.search();

        const results: Array<Record<string, unknown>> = [];
        for (const id of ids) {
          if (results.length >= limit) break;
          const item = await Zotero.Items.getAsync(id);
          if (!item) continue;
          const pdf = await resolvePdfItem(item);
          if (!pdf) continue;
          // Avoid listing child PDF attachment separately when parent already returned
          if (item.isAttachment() && item.parentID) continue;
          const ctx = await getPdfContext(pdf);
          const mdAtt = await findTranslationAttachment(pdf).catch(() => null);
          results.push({
            itemKey: item.key,
            pdfItemKey: pdf.key,
            title: ctx.displayTitle,
            year: item.getField('year') || item.getField('date') || '',
            doi: item.getField('DOI') || '',
            pdfPath: ctx.pdfPath,
            hasTranslation: Boolean(mdAtt),
            translationFileName: mdAtt?.attachmentFilename || null,
          });
        }

        return jsonResponse(200, { ok: true, count: results.length, items: results });
      },
    });

    // GET/POST /zmt/extract
    registerEndpoint('/zmt/extract', {
      supportedMethods: ['GET', 'POST'],
      supportedDataTypes: ['application/json'],
      permitBookmarklet: false,
      async init(request: ZoteroServerRequest) {
        const authErr = checkAuth(request);
        if (authErr) return authErr;

        try {
          const body = request.method === 'POST' ? parseJsonBody(request) : parseQuery(request);
          const itemKey = typeof body.itemKey === 'string' ? body.itemKey.trim() : '';
          const pdfPath = typeof body.pdfPath === 'string' ? body.pdfPath.trim() : '';
          const parserChoice = typeof body.parser === 'string' ? body.parser.toLowerCase() : getPluginConfig().parserProvider;

          if (('itemKey' in body && !itemKey) || ('pdfPath' in body && !pdfPath)) {
            throw new InvalidRequest('Invalid itemKey or pdfPath.');
          }
          let active: ActivePdf | undefined;
          let pdfItem: ZoteroItemLike | null = null;
          if (!['pdfjs', 'mineru'].includes(parserChoice)) throw new InvalidRequest('Invalid parser.');
          let resolvedPath = '';

          if (itemKey || pdfPath) {
            const target = await resolveTargetPdf({ itemKey, pdfPath });
            if (target) {
              pdfItem = target.pdfItem;
              resolvedPath = (await target.pdfItem.getFilePathAsync()) || '';
            } else if (!itemKey && pdfPath && request.method === 'POST' && parserChoice === 'mineru' && authorizedPath(pdfPath)) {
              resolvedPath = pdfPath;
            }
          } else {
            active = await activePdf();
            if (!active) throw new InvalidRequest(NO_ACTIVE_PDF);
            pdfItem = active.pdfItem;
            resolvedPath = (await pdfItem.getFilePathAsync()) || '';
          }

          checkSelection(active);
          if (parserChoice === 'pdfjs') {
            const matching = active?.reader ?? (pdfItem && matchingReader(pdfItem.id));
            if (!matching) {
              return jsonResponse(404, { error: 'PDF must be open in a Zotero reader tab for pdfjs extraction.' });
            }
            const blocks = await extractBlocksFromReader(matching);
            return jsonResponse(200, {
              ok: true,
              parser: 'zotero-pdfjs',
              pdfPath: resolvedPath,
              blockCount: blocks.length,
              blocks,
            });
          }

          const cfg = getPluginConfig();
          if (!resolvedPath || !(await IOUtils.exists(resolvedPath))) {
            return jsonResponse(404, { error: 'Local PDF file not found.' });
          }
          await checkPdf(resolvedPath, !pdfItem);
          checkSelection(active);
          const rawPdf = await IOUtils.read(resolvedPath);
          checkSelection(active);
          const pdfBytes = toLocalUint8Array(rawPdf);
          if (!pdfBytes || pdfBytes.byteLength === 0) {
            return jsonResponse(400, { error: 'PDF file is empty (0 bytes).' });
          }
          const parser = createMinerUParser(cfg, false, String(body.refreshParse) === 'true');
          const blocks = await parser.parse({ pdfBytes, fileName: PathUtils.filename(resolvedPath) });
          return jsonResponse(200, {
            ok: true,
            parser: parser.name,
            pdfPath: resolvedPath,
            blockCount: blocks.length,
            blocks,
          });
        } catch (err) {
          if (err instanceof MissingMinerUTokenError) return jsonResponse(400, { error: err.message });
          return jsonResponse(err instanceof InvalidRequest || err instanceof SyntaxError ? 400 : 500, { error: safeDiagnostic(err) });
        }
      },
    });

    // POST /zmt/translate
    registerEndpoint('/zmt/translate', {
      supportedMethods: ['POST'],
      supportedDataTypes: ['application/json'],
      permitBookmarklet: false,
      async init(request: ZoteroServerRequest) {
        const authErr = checkAuth(request);
        if (authErr) return authErr;

        try {
          const body = parseJsonBody(request);
          const itemKey = typeof body.itemKey === 'string' ? body.itemKey.trim() : '';
          const pdfPath = typeof body.pdfPath === 'string' ? body.pdfPath.trim() : '';
          const force = body.force === true;

          let active: ActivePdf | undefined;
          let pdfItem: ZoteroItemLike | null = null;
          if (itemKey || pdfPath) {
            const target = await resolveTargetPdf({
              itemKey,
              pdfPath,
              createIfMissing: Boolean(body.createIfMissing),
            });
            pdfItem = target?.pdfItem ?? null;
          } else {
            active = await activePdf();
            if (!active) throw new InvalidRequest(NO_ACTIVE_PDF);
            pdfItem = active.pdfItem;
          }

          if (!pdfItem) {
            return jsonResponse(404, { error: 'Target PDF item not found in Zotero.' });
          }

          if (!pdfItem.isPDFAttachment()) throw new InvalidRequest('Expected a PDF attachment.');
          const file = await pdfItem.getFilePathAsync();
          checkSelection(active);
          if (file && getPluginConfig().parserProvider === 'mineru') await checkPdf(file);
          checkSelection(active);
          let reader = active?.reader ?? matchingReader(pdfItem.id);
          if (!reader) {
            const win = recentWindow();
            reader = await Zotero.Reader.open(pdfItem.id, undefined, win?.Zotero_Tabs ? { window: win } : undefined);
          }
          if (!reader || reader.itemID !== pdfItem.id || !isLiveReader(reader)) {
            return jsonResponse(500, { error: 'Failed to open Zotero reader for target PDF.' });
          }

          const res = await self.controller.runTranslationForReader(reader, {
            forceRetranslate: force, refreshParse: body.refreshParse === true, interactive: false,
          });
          if (!res) {
            return jsonResponse(500, { error: 'Translation did not complete; check plugin panel or Zotero error log.' });
          }

          return jsonResponse(200, {
            ok: true,
            pdfItemKey: pdfItem.key,
            filePath: res.filePath,
            blockCount: res.blockCount,
          });
        } catch (err) {
          return jsonResponse(err instanceof InvalidRequest || err instanceof SyntaxError ? 400 : 500, { error: safeDiagnostic(err) });
        }
      },
    });

    // POST /zmt/import
    registerEndpoint('/zmt/import', {
      supportedMethods: ['POST'],
      supportedDataTypes: ['application/json'],
      permitBookmarklet: false,
      async init(request: ZoteroServerRequest) {
        const authErr = checkAuth(request);
        if (authErr) return authErr;

        try {
          const body = parseJsonBody(request);
          let markdown: string;
          let zmtDoc: ZmtDocument;

          if (typeof body.markdown === 'string' && body.markdown.trim()) {
            markdown = body.markdown;
            if (inspectMarkdown(markdown).unsafe) throw new InvalidRequest('Ambiguous Markdown structure.');
            zmtDoc = parseZmtMarkdown(markdown);
            validateBlocks(zmtDoc.blocks);
          } else if (Array.isArray(body.blocks) && body.blocks.length > 0) {
            const blocks = body.blocks as TranslatedBlock[];
            validateBlocks(blocks);
            if (blocks.some(b => {
              const scan = inspectMarkdown(b.translated);
              return scan.unsafe || scan.hasMeta || scan.anchors.length;
            })) throw new InvalidRequest('Reserved block markup.');
            const metaInput = (body.meta && typeof body.meta === 'object'
              ? body.meta
              : {}) as MetaWithoutBlocks;
            markdown = serializeZmtMarkdown(
              {
                title: typeof body.title === 'string' ? body.title : metaInput.title,
                parser: metaInput.parser ?? 'external-agent',
                model: metaInput.model,
                targetLang: metaInput.targetLang ?? '简体中文',
                sourceFile: metaInput.sourceFile,
              },
              blocks
            );
            zmtDoc = parseZmtMarkdown(markdown);
          } else {
            return jsonResponse(400, {
              error: 'Request must include non-empty "markdown" string or "blocks" array.',
            });
          }

          const target = await resolveTargetPdf({
            itemKey: typeof body.itemKey === 'string' ? body.itemKey.trim() : undefined,
            pdfPath: typeof body.pdfPath === 'string' ? body.pdfPath.trim() : undefined,
            createIfMissing: body.createIfMissing === true,
            title: typeof body.title === 'string' ? body.title.trim() : undefined,
          });
          if (!target) return jsonResponse(404, { error: 'Target PDF item not found.' });
          const release = claimDocument(target.pdfItem.id);
          if (!release) return jsonResponse(409, { error: 'Document busy. Retry after the current operation.' });
          let saved;
          try {
            const replaceExisting = body.replaceExisting !== false;
            const expected = replaceExisting ? await readRevision(target.pdfItem) : undefined;
            saved = await commitDocument(target.pdfItem.id, () => saveTranslation(target.pdfItem, markdown, {
              replaceExisting, expected, fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
            }));
            zmtDoc.markdown = saved.markdown;
            await self.controller.notifyImported(target.pdfItem, zmtDoc, saved.filePath, body.openSplitView !== false, saved.attachment.key);
          } finally { release(); }

          return jsonResponse(200, {
            ok: true,
            pdfItemKey: target.pdfItem.key,
            createdPdfItem: target.created,
            attachmentKey: saved.attachment.key,
            filePath: saved.filePath,
            updated: saved.updated,
            blockCount: zmtDoc.blocks.length,
          });
        } catch (err) {
          return jsonResponse(err instanceof InvalidRequest || err instanceof SyntaxError ? 400 : 500, { error: safeDiagnostic(err) });
        }
      },
    });
  }

  public unregister(): void {
    for (const path of ENDPOINT_PATHS) {
      try {
        delete Zotero.Server.Endpoints[path];
      } catch {
        // ignore
      }
    }
  }
}
