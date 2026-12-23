import {
  parseZmtMarkdown,
  replaceBlockInZmtMarkdown,
  serializeZmtMarkdown,
  type PaperContext,
  type TranslatedBlock,
  type ZmtDocument,
} from '@zmt/core';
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

export async function findTranslationAttachment(pdfItem: ZoteroItemLike): Promise<ZoteroItemLike | null> {
  const ctx = await getPdfContext(pdfItem);
  const targetLower = ctx.mdFileName.toLowerCase();

  // Zotero 10 exposes standalone attachment relations as library-scoped item keys.
  const candidates = ctx.parentItem
    ? ctx.parentItem.getAttachments()
    : pdfItem.relatedItems ?? pdfItem.getRelatedItemIDs?.() ?? [];

  let fallback: ZoteroItemLike | null = null;
  for (const id of candidates) {
    const att = typeof id === 'string'
      ? await Zotero.Items.getByLibraryAndKeyAsync(pdfItem.libraryID, id)
      : await Zotero.Items.getAsync(id);
    if (!att || !isMarkdownAttachment(att)) continue;
    const fn = (att.attachmentFilename || '').toLowerCase();
    const title = (att.getField('title') || '').toLowerCase();
    if (fn === targetLower || title === targetLower) {
      return att;
    }
    if (!fallback && (fn.endsWith('.zh.md') || title.endsWith('.zh.md'))) {
      fallback = att;
    }
  }
  return fallback;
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

export async function saveTranslation(
  pdfItem: ZoteroItemLike,
  markdown: string,
  options?: { replaceExisting?: boolean; fileName?: string }
): Promise<{ attachment: ZoteroItemLike; filePath: string; updated: boolean }> {
  const ctx = await getPdfContext(pdfItem);
  const replaceExisting = options?.replaceExisting !== false;
  const fileName = options?.fileName ? options.fileName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') : ctx.mdFileName;
  const finalFileName = /\.md$/i.test(fileName) ? fileName : `${fileName}.zh.md`;

  if (replaceExisting) {
    const existing = await findTranslationAttachment(pdfItem);
    if (existing) {
      const existingPath = await existing.getFilePathAsync();
      if (existingPath) {
        await IOUtils.writeUTF8(existingPath, markdown);
        try {
          await existing.saveTx();
        } catch {
          // Non-fatal if metadata didn't change
        }
        return { attachment: existing, filePath: existingPath, updated: true };
      }
    }
  }

  // Write to a temporary file with the exact target filename before importing into Zotero storage
  const tempRoot = Zotero.getTempDirectory().path;
  const tempDir = PathUtils.join(tempRoot, `zmt-${Date.now()}-${Math.floor(Math.random() * 100000)}`);
  await IOUtils.makeDirectory(tempDir, { ignoreExisting: true, createAncestors: true });
  const tempFile = PathUtils.join(tempDir, finalFileName);
  await IOUtils.writeUTF8(tempFile, markdown);

  try {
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
      try {
        pdfItem.addRelatedItem(attachment);
        attachment.addRelatedItem(pdfItem);
        await pdfItem.saveTx();
        await attachment.saveTx();
      } catch (err) {
        Zotero.logError(err);
      }
    }

    const storedPath = (await attachment.getFilePathAsync()) || tempFile;
    return { attachment, filePath: storedPath, updated: false };
  } finally {
    await IOUtils.remove(tempFile, { ignoreAbsent: true }).catch(() => undefined);
  }
}

export async function patchTranslationBlock(
  pdfItem: ZoteroItemLike,
  filePath: string,
  updatedDoc: ZmtDocument,
  blockId: string,
  updatedBlock: TranslatedBlock
): Promise<{ filePath: string; markdown: string }> {
  if (filePath) {
    try {
      if (await IOUtils.exists(filePath)) {
        const diskMarkdown = await IOUtils.readUTF8(filePath);
        const patched = replaceBlockInZmtMarkdown(diskMarkdown, blockId, updatedBlock);
        if (patched !== null) {
          const tmpPath = `${filePath}.${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
          await IOUtils.writeUTF8(filePath, patched, { tmpPath });
          try {
            const existing = await findTranslationAttachment(pdfItem);
            if (existing) await existing.saveTx();
          } catch {
            // Non-fatal if attachment metadata didn't change
          }
          return { filePath, markdown: patched };
        }
      }
    } catch {
      // Fall through to full saveTranslation below
    }
  }

  const { version: _v, coordSpace: _c, blocks: _b, ...metaWithoutBlocks } = updatedDoc.meta;
  const serialized = serializeZmtMarkdown(metaWithoutBlocks, updatedDoc.blocks);
  const saved = await saveTranslation(pdfItem, serialized, { replaceExisting: true });
  return { filePath: saved.filePath, markdown: serialized };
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
