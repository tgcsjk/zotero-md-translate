import {
  inspectMarkdown,
  parseZmtMarkdown,
  replaceBlockInZmtMarkdown,
  truncateSourceText,
  type PaperContext,
  type TranslatedBlock,
  type ZmtDocument,
} from '@zmt/core';
import { getPref, setPref, safeDiagnostic } from './prefs';
import type { ZoteroItemLike } from './zoteroTypes';

export interface PdfContext {
  pdfItem: ZoteroItemLike;
  parentItem: ZoteroItemLike | null;
  pdfPath: string;
  baseName: string;
  mdFileName: string;
  displayTitle: string;
}

/** Use only bibliographic text. Standalone PDFs can use their first parsed heading. */
export function getPaperContext(parent: ZoteroItemLike | null): PaperContext {
  if (!parent) return {};
  const read = (name: string) => {
    try {
      return parent.getField(name)?.trim() || undefined;
    } catch {
      return undefined;
    }
  };
  return {
    title: read('title'),
    journal: read('publicationTitle') || read('journalAbbreviation') || read('proceedingsTitle') || read('bookTitle'),
  };
}

function sanitizeBaseName(name: string): string {
  const withoutExt = name.replace(/\.pdf$/i, '');
  const cleaned = withoutExt.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  return cleaned || 'paper';
}

export function normalizeFsPath(p: string): string {
  return p.replace(/\//g, '\\').toLowerCase();
}

export async function getPdfContext(pdfItem: ZoteroItemLike): Promise<PdfContext> {
  let parentItem: ZoteroItemLike | null = null;
  if (pdfItem.parentID) {
    const p = await Zotero.Items.getAsync(pdfItem.parentID);
    if (p) parentItem = p;
  } else if (pdfItem.parentItem) {
    parentItem = pdfItem.parentItem;
  }

  const pdfPath = (await pdfItem.getFilePathAsync()) || '';
  const rawName = pdfPath
    ? PathUtils.filename(pdfPath)
    : pdfItem.attachmentFilename || pdfItem.getDisplayTitle() || `item-${pdfItem.key}`;
  const baseName = sanitizeBaseName(rawName);
  const mdFileName = `${baseName}.zh.md`;
  const displayTitle = parentItem?.getDisplayTitle() || pdfItem.getDisplayTitle() || baseName;

  return {
    pdfItem,
    parentItem,
    pdfPath,
    baseName,
    mdFileName,
    displayTitle,
  };
}

function isMarkdownAttachment(item: ZoteroItemLike): boolean {
  if (!item.isAttachment()) return false;
  const ct = (item.attachmentContentType || '').toLowerCase();
  const title = (item.getField('title') || '').toLowerCase();
  const fn = (item.attachmentFilename || '').toLowerCase();
  return ct === 'text/markdown' || title.endsWith('.zh.md') || fn.endsWith('.zh.md') || fn.endsWith('.md');
}

function bindingKey(pdf: ZoteroItemLike) {
  return `translation.${pdf.libraryID}.${pdf.key}`;
}

export async function findTranslationAttachment(pdfItem: ZoteroItemLike, choose = false): Promise<ZoteroItemLike | null> {
  const ctx = await getPdfContext(pdfItem);
  const targetLower = ctx.mdFileName.toLowerCase();

  // Zotero 10 exposes standalone attachment relations as library-scoped item keys.
  const candidates = ctx.parentItem
    ? ctx.parentItem.getAttachments()
    : pdfItem.relatedItems ?? pdfItem.getRelatedItemIDs?.() ?? [];

  const pdfs = [pdfItem];
  const markdown: ZoteroItemLike[] = [];
  for (const id of candidates) {
    const att = typeof id === 'string'
      ? await Zotero.Items.getByLibraryAndKeyAsync(pdfItem.libraryID, id)
      : await Zotero.Items.getAsync(id);
    if (!att || (att.libraryID != null && att.libraryID !== pdfItem.libraryID)) continue;
    if (att.isPDFAttachment?.()) {
      if (ctx.parentItem && att.id !== pdfItem.id) pdfs.push(att);
    } else if (isMarkdownAttachment(att)) markdown.push(att);
  }
  const related = (pdf: ZoteroItemLike, md: ZoteroItemLike) =>
    pdf.relatedItems?.includes(md.key) || md.relatedItems?.includes(pdf.key) ||
    pdf.getRelatedItemIDs?.().includes(md.id) || md.getRelatedItemIDs?.().includes(pdf.id);
  const names = (a: ZoteroItemLike) => [a.attachmentFilename, a.getField('title')].map(v => v?.toLowerCase() ?? '');
  const linked = markdown.filter(a => related(pdfItem, a) && names(a).some(n => n.endsWith('.zh.md')));
  const others = pdfs.slice(1);
  const possible = markdown.filter(a => !others.some(p => related(p, a) || (!!a.key && getPref<string>(bindingKey(p), '') === a.key)));
  const exact = possible.filter(a => names(a).includes(targetLower));
  const duplicateName = others.some(p => sanitizeBaseName(p.attachmentFilename || p.getDisplayTitle()).toLowerCase() === ctx.baseName.toLowerCase());
  const fallback = possible.filter(a => names(a).some(n => n.endsWith('.zh.md')));
  const binding = getPref<string>(bindingKey(pdfItem), '');
  const bound = binding && possible.find(a => a.key === binding);
  if (bound && (!linked.length || linked.includes(bound))) return bound;
  if (linked.length === 1 && possible.includes(linked[0])) return linked[0];
  if (!linked.length && exact.length === 1 && !duplicateName) return exact[0];
  if (!linked.length && !exact.length && !others.length && fallback.length === 1) return fallback[0];
  const unassigned = fallback.filter(a => !others.some(p =>
    names(a).includes(sanitizeBaseName(p.attachmentFilename || p.getDisplayTitle()).toLowerCase() + '.zh.md')));
  if (linked.length || exact.length || unassigned.length) {
    if (choose) {
      const choices = linked.length ? linked.filter(a => possible.includes(a)) : exact.length ? exact : unassigned;
      if (choices.length) {
        const entries = choices.map((a, i) => `${i + 1}. ${a.attachmentFilename || a.getDisplayTitle()} (${a.key})`);
        const picked = Zotero.getMainWindow()?.prompt(`请选择 ${ctx.baseName}.pdf 对应的译文编号。取消则不更改。\n${entries.join('\n')}`);
        const selected = choices[Number(picked) - 1];
        if (selected) {
          setPref(bindingKey(pdfItem), selected.key);
          return selected;
        }
      }
    }
    throw new Error('译文归属不明确。请点击「加载 / 刷新译文」选择对应附件，或在 Zotero 中关联后再打开。');
  }
  return null;
}

export async function loadTranslation(
  pdfItem: ZoteroItemLike
): Promise<{ attachment: ZoteroItemLike; filePath: string; doc: ZmtDocument } | null> {
  const attachment = await findTranslationAttachment(pdfItem);
  if (!attachment) return null;

  const filePath = await attachment.getFilePathAsync();
  if (!filePath) return null;

  const exists = await IOUtils.exists(filePath);
  if (!exists) return null;

  const markdown = await IOUtils.readUTF8(filePath);
  const doc = parseZmtMarkdown(markdown);
  return { attachment, filePath, doc };
}

// A synchronous lease covers the async gap between checking a job and fetching its PDF.
// Zotero item IDs are database-wide, including across libraries and reader windows.
const reservations = new Map<number, Set<string>>();
export function claimDocument(itemID: number, ids: string[] = ['*']): (() => void) | null {
  const busy = reservations.get(itemID) ?? new Set<string>();
  if (busy.has('*') || (ids.includes('*') && busy.size) || ids.some(id => busy.has(id))) return null;
  ids.forEach(id => busy.add(id));
  reservations.set(itemID, busy);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    ids.forEach(id => busy.delete(id));
    if (!busy.size) reservations.delete(itemID);
  };
}

const queues = new Map<number, Promise<unknown>>();
export async function commitDocument<T>(id: number, write: () => Promise<T>): Promise<T> {
  const next = (queues.get(id) ?? Promise.resolve()).catch(() => undefined).then(write);
  queues.set(id, next);
  try { return await next; }
  finally { if (queues.get(id) === next) queues.delete(id); }
}

export type Revision = { path: string; text: string };
export async function readRevision(pdf: ZoteroItemLike): Promise<Revision> {
  const att = await findTranslationAttachment(pdf);
  if (!att) return { path: '', text: '' };
  const path = await att.getFilePathAsync();
  if (!path) throw new Error('译文附件暂不可读，请先同步附件。');
  return { path, text: await IOUtils.readUTF8(path) };
}

export async function writeAtomic(path: string, text: string, expected: string, signal?: AbortSignal) {
  if (await IOUtils.readUTF8(path) !== expected) throw new Error('文件已在外部更新，请刷新后重试。');
  if (signal?.aborted) throw new Error('Operation aborted');
  await IOUtils.writeUTF8(path, text, { tmpPath: `${path}.${Date.now()}-${Math.random().toString(36).slice(2)}.tmp` });
}

/** Notes after the old index are not part of a freshly generated translation. */
function preserveTrailingNotes(previous: string, next: string): string {
  const old = inspectMarkdown(previous);
  if (old.hasMeta && old.unsafe) throw new Error('旧译文的定位索引不完整，请先检查原文件。');
  if (!old.metaMatch) return next;
  const notes = previous.slice(old.metaMatch.index + old.metaMatch[0].length);
  if (!notes.trim()) return next;
  const incoming = inspectMarkdown(next);
  if (!incoming.metaMatch || incoming.unsafe) throw new Error('新稿缺少可靠索引，无法安全保留原文末笔记。');
  const end = incoming.metaMatch.index + incoming.metaMatch[0].length;
  const suffix = next.slice(end);
  if (!suffix.trim()) return next.slice(0, end) + notes;
  if (suffix.includes(notes.trim())) return next;
  throw new Error('新旧译文都有不同的文末笔记，请先合并笔记。');
}

export async function saveTranslation(
  pdfItem: ZoteroItemLike,
  markdown: string,
  options?: { replaceExisting?: boolean; fileName?: string; expected?: Revision; signal?: AbortSignal }
): Promise<{ attachment: ZoteroItemLike; filePath: string; updated: boolean; markdown: string }> {
  const ctx = await getPdfContext(pdfItem);
  const replaceExisting = options?.replaceExisting !== false;
  const fileName = options?.fileName ? options.fileName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') : ctx.mdFileName;
  const finalFileName = /\.md$/i.test(fileName) ? fileName : `${fileName}.zh.md`;

  if (options?.signal?.aborted) throw new Error('Operation aborted');
  if (replaceExisting) {
    const existing = await findTranslationAttachment(pdfItem);
    if (existing) {
      const existingPath = await existing.getFilePathAsync();
      if (!existingPath) throw new Error('无法读取已有译文路径。');
      if (options?.expected && options.expected.path !== existingPath) throw new Error('附件已变化，请重新加载。');
      const expected = options?.expected?.text ?? await IOUtils.readUTF8(existingPath);
      markdown = preserveTrailingNotes(expected, markdown);
      await writeAtomic(existingPath, markdown, expected, options?.signal);
      try {
        await existing.saveTx();
      } catch {
        // Non-fatal if metadata didn't change
      }
      return { attachment: existing, filePath: existingPath, updated: true, markdown };
    }
  }
  if (replaceExisting && options?.expected?.path) throw new Error('原附件已移除，请重新加载。');
  // Write to a temporary file with the exact target filename before importing into Zotero storage
  const tempRoot = Zotero.getTempDirectory().path;
  const tempDir = PathUtils.join(tempRoot, `zmt-${Date.now()}-${Math.floor(Math.random() * 100000)}`);
  await IOUtils.makeDirectory(tempDir, { ignoreExisting: true, createAncestors: true });
  const tempFile = PathUtils.join(tempDir, finalFileName);
  try {
    await IOUtils.writeUTF8(tempFile, markdown);
    if (options?.signal?.aborted) throw new Error('Operation aborted');
    let attachment: ZoteroItemLike;
    if (ctx.parentItem) {
      attachment = await Zotero.Attachments.importFromFile({
        file: tempFile,
        parentItemID: ctx.parentItem.id,
        title: finalFileName,
        contentType: 'text/markdown',
      });
    } else {
      attachment = await Zotero.Attachments.importFromFile({
        file: tempFile,
        libraryID: pdfItem.libraryID,
        collections: pdfItem.getCollections(),
        title: finalFileName,
        contentType: 'text/markdown',
      });
    }
    try {
      pdfItem.addRelatedItem(attachment);
      attachment.addRelatedItem(pdfItem);
      await pdfItem.saveTx();
      await attachment.saveTx();
    } catch (err) {
      Zotero.logError(new Error(safeDiagnostic(err)));
    }

    const storedPath = await attachment.getFilePathAsync();
    if (!storedPath) throw new Error('无法确认新附件的保存路径。');
    if (Zotero.Prefs) setPref(bindingKey(pdfItem), attachment.key);
    return { attachment, filePath: storedPath, updated: false, markdown };
  } finally {
    await IOUtils.remove(tempFile, { ignoreAbsent: true }).catch(() => undefined);
    // Never recursively remove directories that may contain other files.
    try { if ((await IOUtils.getChildren(tempDir)).length === 0) await IOUtils.remove(tempDir); } catch { /* best effort */ }
  }
}

export interface BlockEdit { id: string; translated: string }

export async function patchTranslationBlocks(
  pdfItem: ZoteroItemLike, filePath: string, base: ZmtDocument, edits: BlockEdit[], signal: AbortSignal
): Promise<ZmtDocument> {
  if (!filePath || !edits.length) throw new Error('没有可安全写回的目标。');
  const att = await findTranslationAttachment(pdfItem);
  if (!att || await att.getFilePathAsync() !== filePath) throw new Error('附件已变化，请重新加载。');
  const disk = await IOUtils.readUTF8(filePath);
  const old = inspectMarkdown(base.markdown);
  const current = inspectMarkdown(disk);
  if (old.unsafe || current.unsafe || old.metaMatch?.[0] !== current.metaMatch?.[0] ||
      old.anchors.length !== current.anchors.length || old.anchors.some((a, i) => a[1] !== current.anchors[i][1])) {
    throw new Error('定位索引或段落结构已变化，已停止写回。请刷新译文。');
  }
  const expected = parseZmtMarkdown(base.markdown);
  const actual = parseZmtMarkdown(disk);
  let text = disk;
  for (const edit of edits) {
    const block = actual.blocks.find(b => b.id === edit.id);
    if (!block || expected.blocks.find(b => b.id === edit.id)?.translated !== block.translated) {
      throw new Error('目标段落已被编辑，请刷新后重试。');
    }
    const patched = replaceBlockInZmtMarkdown(text, edit.id, { ...block, translated: edit.translated });
    if (!patched) throw new Error('缺少唯一可靠的锚点，已停止写回。');
    text = patched;
  }
  const next = parseZmtMarkdown(text);
  const sources = new Map(base.blocks.map(b => [b.id, b]));
  for (const b of next.blocks) {
    const prev = sources.get(b.id);
    if (prev && b.src && prev.page === b.page && truncateSourceText(prev.src) === b.src) b.src = prev.src;
  }
  await writeAtomic(filePath, text, disk, signal);
  try { await att.saveTx(); } catch { /* File already committed. */ }
  return next;
}

export async function resolvePdfItem(item: ZoteroItemLike): Promise<ZoteroItemLike | null> {
  if (item.isPDFAttachment()) return item;
  if (item.isAttachment()) {
    const ct = (item.attachmentContentType || '').toLowerCase();
    const fn = (item.attachmentFilename || '').toLowerCase();
    if (ct === 'application/pdf' || fn.endsWith('.pdf')) return item;
    return null;
  }
  if (item.isRegularItem()) {
    const best = await item.getBestAttachment();
    if (best && best.isPDFAttachment()) return best;
    for (const id of item.getAttachments()) {
      const att = await Zotero.Items.getAsync(id);
      if (att && att.isPDFAttachment()) return att;
    }
  }
  return null;
}
