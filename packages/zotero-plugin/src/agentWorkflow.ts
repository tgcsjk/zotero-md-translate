import {
  inspectMarkdown,
  parseZmtMarkdown,
  parseAnchorSectionList,
  escapeForHtmlComment,
  type AgentSourcePackage,
  type ZmtDocument,
  type ZmtDocumentMeta,
} from '@zmt/core';
import {
  claimDocument,
  commitDocument,
  readRevision,
  writeAtomic,
  type Revision,
  findTranslationAttachment,
  getPdfContext,
  normalizeFsPath,
  saveTranslation,
} from './attachmentStore';
import { safeSleep } from './runtimeCompat';
import type { ZoteroItemLike } from './zoteroTypes';

const TASK_DIR_NAME = 'zmt-agent-tasks';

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
    return norm.startsWith(storageRoot) && !norm.split('\\').includes('..');
  }
  return false;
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

type SyncMode = 'open' | 'manual' | 'focus';
type Pending = { token: string; name: string; basePath: string; mtime: number; received?: boolean };
const scope = (pdf: ZoteroItemLike) => `${pdf.libraryID}-${pdf.key}`;
const pointer = (pdf: ZoteroItemLike) => PathUtils.join(getTaskDir(scope(pdf)), 'active.json');
const marker = (token: string) => `<!-- zmt-complete:${token} -->`;

async function storePending(pdf: ZoteroItemLike, state: Pending) {
  const path = pointer(pdf);
  await IOUtils.makeDirectory(getTaskDir(scope(pdf)), { ignoreExisting: true, createAncestors: true });
  await IOUtils.writeUTF8(path, JSON.stringify(state), { tmpPath: path + '.tmp' });
}

async function pendingTask(pdf: ZoteroItemLike): Promise<Pending | undefined> {
  const path = pointer(pdf);
  if (!(await IOUtils.exists(path))) return;
  const task = JSON.parse(await IOUtils.readUTF8(path)) as Pending;
  if (task.received) return;
  if (!/^[a-z0-9-]+$/.test(task.token) || !/^[^\\/:*?"<>|]+\.zh\.md$/i.test(task.name)) {
    throw new Error('任务记录无效，请重新生成提示词。');
  }
  return task;
}

export async function retireAgentTask(pdf: ZoteroItemLike) {
  const current = await pendingTask(pdf);
  if (current) await storePending(pdf, { ...current, received: true });
}

export async function createAgentTask(pdf: ZoteroItemLike, pkg: AgentSourcePackage, name: string) {
  const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const base = await readRevision(pdf);
  const files = await writeAgentTaskFiles(scope(pdf) + '-' + token, pkg);
  await storePending(pdf, { token, name, basePath: base.path, mtime: await getFileModifiedTime(base.path) });
  return { ...files, outputPath: PathUtils.join(files.taskDir, name), done: marker(token), base };
}

export class PendingDraft extends Error {
  constructor(message: string, readonly path: string, readonly text: string) { super(message); }
}

function verifyBody(text: string, meta: ZmtDocumentMeta | null) {
  const scan = inspectMarkdown(text);
  if (!text.trim() || scan.unsafe) throw new Error('译文为空、结构不完整或存在重复标记，已保留原件。');
  const sections = parseAnchorSectionList(text);
  if (meta && sections.length) {
    if (scan.hasMeta) {
      const index = parseZmtMarkdown(text).meta;
      if (index.blocks.length !== meta.blocks.length || index.blocks.some((b, i) => b.id !== meta.blocks[i].id ||
          b.page !== meta.blocks[i].page || b.src !== meta.blocks[i].src)) {
        throw new Error('候选稿与任务的定位索引不一致，请核对稿件来源。');
      }
    }
    const filled = new Set(sections.filter(s => s.content).map(s => s.id));
    const missing = meta.blocks.filter(b => !filled.has(b.id));
    if (missing.length || sections.length !== meta.blocks.length ||
        sections.some((s, i) => s.id !== meta.blocks[i].id)) {
      throw new Error(`候选稿尚缺 ${missing.length} 段或顺序发生变化，未替换正式译文。请核对后重新加载。`);
    }
  }
  return sections.length > 0;
}

function withIndex(raw: string, meta: ZmtDocumentMeta | null) {
  // Append the index without reserializing hand-edited text, flags or notes.
  if (!meta || inspectMarkdown(raw).hasMeta || !parseAnchorSectionList(raw).length) return raw;
  return raw + '\n\n<!-- zt-meta:v1\n' + escapeForHtmlComment(JSON.stringify(meta)) + '\n-->\n';
}

export async function syncExternalTranslation(
  pdf: ZoteroItemLike, options: { mode?: SyncMode; base?: Revision; taskPath?: string } = {}
): Promise<SyncExternalTranslationResult | null> {
  const release = claimDocument(pdf.id);
  if (!release) throw new Error('此附件正在处理，请在任务结束后刷新。');
  try {
    return await commitDocument(pdf.id, () => syncLocked(pdf, options.mode ?? 'manual', options.base, options.taskPath));
  } finally { release(); }
}

async function syncLocked(pdf: ZoteroItemLike, mode: SyncMode, base?: Revision, taskPath?: string): Promise<SyncExternalTranslationResult | null> {
  if (mode === 'manual') await findTranslationAttachment(pdf, true);
  const target = await resolveAgentOutputTarget(pdf);
  const active = await pendingTask(pdf);
  const taskKey = active ? scope(pdf) + '-' + active.token : pdf.key;
  const candidate = active ? PathUtils.join(getTaskDir(taskKey), active.name) : '';
  if (taskPath && taskPath !== candidate) throw new Error('任务已更新，请使用最新任务。');
  const registered = await readRevision(pdf);
  const path = registered.path;
  const regMtime = await getFileModifiedTime(path);
  const side = target.sidecarPath;
  const sideTime = side && normalizeFsPath(side) !== normalizeFsPath(path) ? await getFileModifiedTime(side) : 0;
  const source = active ? candidate : side;
  const sourceTime = active ? await getFileModifiedTime(source) : sideTime;
  const incoming = sourceTime > 0 && (active || sourceTime > regMtime);
  const manual = mode === 'manual';
  if (active && manual && path && (!sourceTime || active.basePath !== path || active.mtime !== regMtime ||
      (base && base.text !== registered.text))) {
    if (!Zotero.getMainWindow()?.confirm(`候选稿未就绪或正式文件已变化。停止等待并重新加载正式译文？候选稿保留在 ${candidate}`)) return null;
    await retireAgentTask(pdf);
    return { attachment: target.registeredAttachment!, filePath: path, doc: parseZmtMarkdown(registered.text),
      hydrated: false, importedFromSidecar: false, cleanedStagingCopy: false };
  }

  if (incoming && (mode !== 'open' || !path)) {
    const raw = await IOUtils.readUTF8(source);
    const meta = await readAgentTaskMeta(taskKey);
    if (!active && meta?.sourceFile && meta.sourceFile !== PathUtils.filename((await getPdfContext(pdf)).pdfPath)) {
      throw new Error('旧任务索引与当前 PDF 不一致，请重新生成任务。');
    }
    if (active && !meta) throw new Error('找不到任务索引，已保留候选稿。请重新生成任务。');
    const done = active && raw.trimEnd().endsWith('\n' + marker(active.token));
    const text = done ? raw.slice(0, raw.lastIndexOf(marker(active.token))) : raw;
    let anchored: boolean;
    try { anchored = verifyBody(text, meta); }
    catch (err) {
      if (!path && text.trim() && !inspectMarkdown(text).unsafe) {
        throw new PendingDraft(String(err), source, text);
      }
      throw err;
    }
    const changed = active && (active.basePath !== path || active.mtime !== regMtime ||
      (base && (base.path !== path || base.text !== registered.text)));
    if (changed) throw new Error('正式译文在生成任务后已修改，已保留两份文件。请打开输出目录核对。');
    if (!manual && (!done || !anchored || (path && !base))) {
      throw new PendingDraft('检测到候选稿，请确认写完后点击加载译文。', source, text);
    }
    if (manual && (path || !anchored || (active && !done))) {
      const message = `准备导入 ${source}。${anchored ? '' : '没有段落锚点，无法验证完整性。'}${path ? '将替换已有译文。' : ''}请确认稿件已写完。`;
      if (!Zotero.getMainWindow()?.confirm(message)) throw new Error('已取消接收，候选稿和正式译文均已保留。');
    }
    const markdown = withIndex(text, meta);
    if (mode === 'focus') await safeSleep(350);
    if (await IOUtils.readUTF8(source) !== raw || await getFileModifiedTime(source) !== sourceTime) {
      throw new Error('候选稿仍在写入，请稍后刷新。');
    }
    const saved = await saveTranslation(pdf, markdown, {
      replaceExisting: true, expected: registered, fileName: target.mdFileName,
    });
    let cleanedStagingCopy = false;
    try {
      if (active) {
        if (await IOUtils.readUTF8(source) === raw && await getFileModifiedTime(source) === sourceTime) {
          await storePending(pdf, { ...active, received: true });
        }
      } else if (manual && anchored && meta && isInsideZoteroStorage(side) &&
          PathUtils.filename(PathUtils.parent(side)) === pdf.key &&
          normalizeFsPath(side) !== normalizeFsPath(saved.filePath) &&
          await getFileModifiedTime(side) === sourceTime && await IOUtils.readUTF8(side) === raw) {
        await IOUtils.remove(side, { ignoreAbsent: true });
        cleanedStagingCopy = true;
      }
    } catch { /* The attachment has already been committed. Keep uncertain drafts. */ }
    return { ...saved, doc: parseZmtMarkdown(saved.markdown), hydrated: markdown !== text,
      importedFromSidecar: true, cleanedStagingCopy };
  }
  if (active && (mode !== 'open' || !path)) throw new PendingDraft('正在等待 Agent 写入候选稿，请稍后加载。', candidate, '');
  if (!path || !target.registeredAttachment) {
    if (target.registeredPath || (side && await IOUtils.exists(side))) throw new Error('已有译文暂不可读取，请稍后刷新。');
    return null;
  }
  if (!registered.text.trim()) throw new Error('译文文件为空或正在写入，请稍后刷新。');
  let markdown = registered.text;
  if (manual && !active && !inspectMarkdown(markdown).hasMeta) {
    const meta = await readAgentTaskMeta(pdf.key);
    const sameFile = !meta?.sourceFile || meta.sourceFile === PathUtils.filename((await getPdfContext(pdf)).pdfPath);
    if (meta && sameFile && verifyBody(markdown, meta)) {
      markdown = withIndex(markdown, meta);
      await writeAtomic(path, markdown, registered.text);
      try { await target.registeredAttachment.saveTx(); } catch { /* index committed */ }
    }
  }
  return { attachment: target.registeredAttachment, filePath: path, doc: parseZmtMarkdown(markdown),
    hydrated: markdown !== registered.text, importedFromSidecar: false, cleanedStagingCopy: false };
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
