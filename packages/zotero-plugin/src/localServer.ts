import {
  parseZmtMarkdown,
  serializeZmtMarkdown,
  type MetaWithoutBlocks,
  type TranslatedBlock,
  type ZmtDocument,
} from '@zmt/core';
import {
  findTranslationAttachment,
  getPdfContext,
  normalizeFsPath,
  resolvePdfItem,
  saveTranslation,
} from './attachmentStore';
import { extractBlocksFromReader } from './pdfjsExtractor';
import { createMinerUParser, MissingMinerUTokenError } from './mineruDownload';
import { getPluginConfig } from './prefs';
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

function parseJsonBody(request: ZoteroServerRequest): Record<string, unknown> {
  if (!request.data) return {};
  if (typeof request.data === 'string') {
    const trimmed = request.data.trim();
    if (!trimmed) return {};
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  if (typeof request.data === 'object' && !Array.isArray(request.data)) {
    return request.data as Record<string, unknown>;
  }
  return {};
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

function getActiveReader(): ZoteroReaderLike | undefined {
  const activeTabID = typeof Zotero_Tabs !== 'undefined' ? Zotero_Tabs.selectedID : '';
  if (activeTabID) {
    const r = Zotero.Reader.getByTabID(activeTabID);
    if (r) return r;
  }
  return Zotero.Reader._readers?.[0];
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

        const reader = getActiveReader();
        let activePaper: Record<string, unknown> | null = null;
        if (reader) {
          const pdfItem = await Zotero.Items.getAsync(reader.itemID);
          if (pdfItem) {
            const ctx = await getPdfContext(pdfItem);
            const mdAtt = await findTranslationAttachment(pdfItem);
            activePaper = {
              tabID: reader.tabID,
              pdfItemKey: pdfItem.key,
              parentItemKey: ctx.parentItem?.key ?? null,
              title: ctx.displayTitle,
              pdfPath: ctx.pdfPath,
              hasTranslation: Boolean(mdAtt),
              translationFileName: mdAtt?.attachmentFilename || ctx.mdFileName,
              translationPath: mdAtt ? (await mdAtt.getFilePathAsync()) || null : null,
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
          const mdAtt = await findTranslationAttachment(pdf);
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

          let pdfItem: ZoteroItemLike | null = null;
          let resolvedPath = pdfPath;

          if (itemKey || pdfPath) {
            const target = await resolveTargetPdf({ itemKey, pdfPath });
            if (target) {
              pdfItem = target.pdfItem;
              resolvedPath = (await target.pdfItem.getFilePathAsync()) || resolvedPath;
            }
          } else {
            const active = getActiveReader();
            if (active) {
              pdfItem = (await Zotero.Items.getAsync(active.itemID)) || null;
              if (pdfItem) resolvedPath = (await pdfItem.getFilePathAsync()) || resolvedPath;
            }
          }

          if (parserChoice === 'pdfjs') {
            const readers = Zotero.Reader._readers ?? [];
            const matching = readers.find((r) => r.itemID === pdfItem?.id);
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
          const rawPdf = await IOUtils.read(resolvedPath);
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
          return jsonResponse(500, { error: err instanceof Error ? err.message : String(err) });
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
          const force = Boolean(body.force);

          let pdfItem: ZoteroItemLike | null = null;
          if (itemKey || pdfPath) {
            const target = await resolveTargetPdf({
              itemKey,
              pdfPath,
              createIfMissing: Boolean(body.createIfMissing),
            });
            pdfItem = target?.pdfItem ?? null;
          } else {
            const active = getActiveReader();
            if (active) pdfItem = (await Zotero.Items.getAsync(active.itemID)) || null;
          }

          if (!pdfItem) {
            return jsonResponse(404, { error: 'Target PDF item not found in Zotero.' });
          }

          const reader = await Zotero.Reader.open(pdfItem.id);
          if (!reader) {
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
          return jsonResponse(500, { error: err instanceof Error ? err.message : String(err) });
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
          const target = await resolveTargetPdf({
            itemKey: typeof body.itemKey === 'string' ? body.itemKey.trim() : undefined,
            pdfPath: typeof body.pdfPath === 'string' ? body.pdfPath.trim() : undefined,
            createIfMissing: Boolean(body.createIfMissing),
            title: typeof body.title === 'string' ? body.title.trim() : undefined,
          });

          if (!target) {
            return jsonResponse(404, {
              error: 'Target PDF item not found. Pass a valid itemKey, pdfPath, or set createIfMissing: true.',
            });
          }

          let markdown: string;
          let zmtDoc: ZmtDocument;

          if (typeof body.markdown === 'string' && body.markdown.trim()) {
            markdown = body.markdown;
            zmtDoc = parseZmtMarkdown(markdown);
          } else if (Array.isArray(body.blocks) && body.blocks.length > 0) {
            const blocks = body.blocks as TranslatedBlock[];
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

          const saved = await saveTranslation(target.pdfItem, markdown, {
            replaceExisting: body.replaceExisting !== false,
            fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
          });

          const openSplitView = body.openSplitView !== false;
          await self.controller.notifyImported(target.pdfItem, zmtDoc, saved.filePath, openSplitView);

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
          return jsonResponse(500, { error: err instanceof Error ? err.message : String(err) });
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
