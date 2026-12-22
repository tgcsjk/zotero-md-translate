import {
  hydrateAgentMarkdown,
  type AgentSourcePackage,
  type ZmtDocument,
  type ZmtDocumentMeta,
} from '@zmt/core';
import {
  findTranslationAttachment,
  getPdfContext,
  normalizeFsPath,
  saveTranslation,
} from './attachmentStore';
import type { ZoteroItemLike } from './zoteroTypes';

const TASK_DIR_NAME = 'zmt-agent-tasks';
const HAS_META_COMMENT_RE = /<!--\s*zt-meta:v1\s*\r?\n[\s\S]*?\r?\n?\s*-->\s*$/;

function sanitizeTaskKey(key: string): string {
  return (key || 'unknown').replace(/[^A-Za-z0-9._-]+/g, '_');
}

function getTaskDir(pdfItemKey: string): string {
  const profile = PathUtils.profileDir || Services.dirsvc.get('ProfD', Components.interfaces.nsIFile).path;
  return PathUtils.join(profile, TASK_DIR_NAME, sanitizeTaskKey(pdfItemKey));
}

export async function writeAgentTaskFiles(
  pdfItemKey: string,
  pkg: AgentSourcePackage
): Promise<{ taskDir: string; sourcePath: string; metaPath: string }> {
  const taskDir = getTaskDir(pdfItemKey);
  await IOUtils.makeDirectory(taskDir, { ignoreExisting: true, createAncestors: true });
  const sourcePath = PathUtils.join(taskDir, 'source.md');
  const metaPath = PathUtils.join(taskDir, 'meta.json');
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await IOUtils.writeUTF8(sourcePath, pkg.sourceMarkdown, { tmpPath: `${sourcePath}.${stamp}.tmp` });
  await IOUtils.writeUTF8(metaPath, JSON.stringify(pkg.meta, null, 2), { tmpPath: `${metaPath}.${stamp}.tmp` });
  return { taskDir, sourcePath, metaPath };
}

export async function readAgentTaskMeta(pdfItemKey: string): Promise<ZmtDocumentMeta | null> {
  try {
    const metaPath = PathUtils.join(getTaskDir(pdfItemKey), 'meta.json');
    if (!(await IOUtils.exists(metaPath))) return null;
    const raw = await IOUtils.readUTF8(metaPath);
    const parsed = JSON.parse(raw) as ZmtDocumentMeta;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.blocks)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export async function getFileModifiedTime(filePath: string): Promise<number> {
  if (!filePath) return 0;
  try {
    if (!(await IOUtils.exists(filePath))) return 0;
    if (typeof IOUtils.stat === 'function') {
      const info = await IOUtils.stat(filePath);
      return typeof info?.lastModified === 'number' ? info.lastModified : 1;
    }
    return 1;
  } catch {
    return 0;
  }
}

export function isInsideZoteroStorage(filePath: string): boolean {
  if (!filePath) return false;
  const norm = normalizeFsPath(filePath);
  const dataDir = typeof Zotero !== 'undefined' ? Zotero.DataDirectory?.dir : undefined;
  if (dataDir) {
    const storageRoot = normalizeFsPath(PathUtils.join(dataDir, 'storage')).replace(/\\+$/, '') + '\\';
    if (norm.startsWith(storageRoot)) return true;
  }
  return /\\storage\\[a-z0-9]{8}\\[^\\]+$/i.test(norm);
}

export interface AgentOutputTarget {
  outputPath: string;
  outputDir: string;
  sidecarPath: string;
  registeredAttachment: ZoteroItemLike | null;
  registeredPath: string;
  mdFileName: string;
}

export async function resolveAgentOutputTarget(pdfItem: ZoteroItemLike): Promise<AgentOutputTarget> {
  const ctx = await getPdfContext(pdfItem);
  const registeredAttachment = await findTranslationAttachment(pdfItem);
  const registeredPath = registeredAttachment ? (await registeredAttachment.getFilePathAsync()) || '' : '';
  const pdfDir = ctx.pdfPath ? PathUtils.parent(ctx.pdfPath) : '';
  const sidecarPath = pdfDir ? PathUtils.join(pdfDir, ctx.mdFileName) : '';

  if (registeredPath) {
    return {
      outputPath: registeredPath,
      outputDir: PathUtils.parent(registeredPath),
      sidecarPath,
      registeredAttachment,
      registeredPath,
      mdFileName: ctx.mdFileName,
    };
  }

  return {
    outputPath: sidecarPath,
    outputDir: pdfDir,
    sidecarPath,
    registeredAttachment: null,
    registeredPath: '',
    mdFileName: ctx.mdFileName,
  };
}

export interface SyncExternalTranslationResult {
  attachment: ZoteroItemLike;
  filePath: string;
  doc: ZmtDocument;
  hydrated: boolean;
  importedFromSidecar: boolean;
  cleanedStagingCopy: boolean;
}

/**
 * Checks both the registered Zotero `.zh.md` attachment and the PDF-adjacent
 * sidecar `<pdfDir>/<baseName>.zh.md` (picking whichever is newer), hydrates
 * missing `zt-meta:v1` from `zmt-agent-tasks/<pdfItemKey>/meta.json`, saves the
 * result as a proper Zotero `.zh.md` attachment, and removes the staging copy
 * only when it lived inside `Zotero/storage/<PDF_KEY>/`.
 */
export async function syncExternalTranslation(
  pdfItem: ZoteroItemLike
): Promise<SyncExternalTranslationResult | null> {
  const target = await resolveAgentOutputTarget(pdfItem);
  const regMtime = target.registeredPath ? await getFileModifiedTime(target.registeredPath) : 0;
  const sidecarDiffers =
    Boolean(target.sidecarPath) &&
    (!target.registeredPath || normalizeFsPath(target.sidecarPath) !== normalizeFsPath(target.registeredPath));
  const sidecarMtime = sidecarDiffers ? await getFileModifiedTime(target.sidecarPath) : 0;

  if (regMtime <= 0 && sidecarMtime <= 0) {
    return null;
  }

  // Case 1: PDF-adjacent sidecar exists and is newer than (or replaces absent) registered attachment
  if (sidecarMtime > 0 && (regMtime <= 0 || sidecarMtime > regMtime)) {
    const rawText = await IOUtils.readUTF8(target.sidecarPath);
    if (!rawText.trim()) return null;

    const meta = HAS_META_COMMENT_RE.test(rawText) ? null : await readAgentTaskMeta(pdfItem.key);
    const hydratedRes = hydrateAgentMarkdown(rawText, meta);

    const saved = await saveTranslation(pdfItem, hydratedRes.markdown, {
      replaceExisting: true,
      fileName: target.mdFileName,
    });

    let cleanedStagingCopy = false;
    const savedDiffers = normalizeFsPath(saved.filePath) !== normalizeFsPath(target.sidecarPath);
    if (savedDiffers && isInsideZoteroStorage(target.sidecarPath)) {
      try {
        await IOUtils.remove(target.sidecarPath, { ignoreAbsent: true });
        cleanedStagingCopy = true;
      } catch {
        // Non-fatal: formal attachment is already safely saved
      }
    }

    return {
      attachment: saved.attachment,
      filePath: saved.filePath,
      doc: hydratedRes.doc,
      hydrated: hydratedRes.hydrated,
      importedFromSidecar: true,
      cleanedStagingCopy,
    };
  }

  // Case 2: Registered attachment is the latest (or only) file; hydrate in place if Agent overwrote it without meta
  if (target.registeredAttachment && target.registeredPath) {
    const rawText = await IOUtils.readUTF8(target.registeredPath);
    if (!rawText.trim()) return null;
    const meta = HAS_META_COMMENT_RE.test(rawText) ? null : await readAgentTaskMeta(pdfItem.key);
    const hydratedRes = hydrateAgentMarkdown(rawText, meta);
    if (hydratedRes.hydrated) {
      await IOUtils.writeUTF8(target.registeredPath, hydratedRes.markdown);
      try {
        await target.registeredAttachment.saveTx();
      } catch {
        // Non-fatal
      }
    }
    return {
      attachment: target.registeredAttachment,
      filePath: target.registeredPath,
      doc: hydratedRes.doc,
      hydrated: hydratedRes.hydrated,
      importedFromSidecar: false,
      cleanedStagingCopy: false,
    };
  }

  return null;
}

export async function openOrRevealPath(filePath?: string, dirPath?: string): Promise<boolean> {
  if (filePath && typeof Zotero?.File?.pathToFile === 'function') {
    try {
      const f = Zotero.File.pathToFile(filePath);
      if (f?.exists()) {
        if (typeof f.reveal === 'function') {
          f.reveal();
          return true;
        }
      }
    } catch {
      // fall through to opening directory
    }
  }
  const targetDir = dirPath || (filePath ? PathUtils.parent(filePath) : '');
  if (!targetDir) return false;
  try {
    if (await IOUtils.exists(targetDir)) {
      Zotero.launchFile(targetDir);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}
