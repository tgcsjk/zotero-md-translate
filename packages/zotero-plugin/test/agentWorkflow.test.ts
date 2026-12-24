import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAgentSourcePackage, type SourceBlock } from '@zmt/core';
import { claimDocument, commitDocument, findTranslationAttachment, patchTranslationBlocks, saveTranslation } from '../src/attachmentStore';
import { parseZmtMarkdown, serializeZmtMarkdown } from '@zmt/core';
import {
  createAgentTask,
  isInsideZoteroStorage,
  readAgentTaskMeta,
  resolveAgentOutputTarget,
  syncExternalTranslation,
  writeAgentTaskFiles,
} from '../src/agentWorkflow';
import type { ZoteroItemLike } from '../src/zoteroTypes';

function makeMockFs() {
  const files = new Map<string, { content: string; lastModified: number }>();
  const dirs = new Set<string>();
  return {
    files,
    dirs,
    io: {
      makeDirectory: vi.fn(async (p: string) => {
        dirs.add(p);
      }),
      writeUTF8: vi.fn(async (p: string, data: string) => {
        files.set(p, { content: data, lastModified: Date.now() });
        return data.length;
      }),
      readUTF8: vi.fn(async (p: string) => {
        const entry = files.get(p);
        if (!entry) throw new Error(`ENOENT: ${p}`);
        return entry.content;
      }),
      exists: vi.fn(async (p: string) => files.has(p) || dirs.has(p)),
      stat: vi.fn(async (p: string) => {
        const entry = files.get(p);
        if (!entry) throw new Error(`ENOENT: ${p}`);
        return { lastModified: entry.lastModified, size: entry.content.length };
      }),
      remove: vi.fn(async (p: string) => {
        files.delete(p);
      }),
    },
    pathUtils: {
      profileDir: 'C:\\ZoteroProfile',
      join: (...parts: string[]) => parts.join('\\').replace(/\\+/g, '\\'),
      filename: (p: string) => p.split(/[\\/]/).pop() || '',
      parent: (p: string) => {
        const idx = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
        return idx >= 0 ? p.slice(0, idx) : '';
      },
    },
  };
}

describe('agentWorkflow', () => {
  let fsMock: ReturnType<typeof makeMockFs>;
  let items: Map<number, ZoteroItemLike>;
  let nextAttId = 100;

  beforeEach(() => {
    fsMock = makeMockFs();
    items = new Map();
    nextAttId = 100;

    vi.stubGlobal('IOUtils', fsMock.io);
    vi.stubGlobal('PathUtils', fsMock.pathUtils);
    vi.stubGlobal('Zotero', {
      DataDirectory: { dir: 'C:\\ZoteroData' },
      getTempDirectory: () => ({ path: 'C:\\Temp' }),
      logError: vi.fn(),
      Items: {
        getAsync: vi.fn(async (id: number) => items.get(id) ?? false),
        getByLibraryAndKeyAsync: vi.fn(async (_lib: number, key: string) => {
          for (const it of items.values()) if (it.key === key) return it;
          return false;
        }),
      },
      Attachments: {
        importFromFile: vi.fn(async (opts: { file: string; parentItemID?: number; title?: string; contentType?: string }) => {
          const content = fsMock.files.get(opts.file)?.content ?? '';
          const id = nextAttId++;
          const key = `MDKEY${id}`.slice(0, 8);
          const storedPath = `C:\\ZoteroData\\storage\\${key}\\${opts.title || 'paper.zh.md'}`;
          fsMock.files.set(storedPath, { content, lastModified: Date.now() + 10 });
          const att: ZoteroItemLike = {
            id,
            key,
            libraryID: 1,
            parentID: opts.parentItemID,
            itemType: 'attachment',
            attachmentContentType: opts.contentType,
            attachmentFilename: opts.title,
            isAttachment: () => true,
            isRegularItem: () => false,
            isPDFAttachment: () => false,
            getField: () => opts.title || '',
            getDisplayTitle: () => opts.title || '',
            getFilePath: () => storedPath,
            getFilePathAsync: async () => storedPath,
            getAttachments: () => [],
            getCollections: () => [],
            addToCollection: () => {},
            addRelatedItem: () => true,
            getBestAttachment: () => false,
            saveTx: async () => id,
          };
          items.set(id, att);
          if (opts.parentItemID) {
            const p = items.get(opts.parentItemID) as ZoteroItemLike & { _atts: number[] };
            p?._atts.push(id);
          }
          return att;
        }),
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeParentAndPdf(pdfPath: string, pdfKey = 'PDF12345') {
    const atts = [2];
    const parent = {
      id: 1,
      key: 'PAR12345',
      libraryID: 1,
      itemType: 'journalArticle',
      _atts: atts,
      isAttachment: () => false,
      isRegularItem: () => true,
      isPDFAttachment: () => false,
      getField: (f: string) => (f === 'title' ? 'Sample Paper' : ''),
      getDisplayTitle: () => 'Sample Paper',
      getFilePath: () => false as const,
      getFilePathAsync: async () => false as const,
      getAttachments: () => atts,
      getCollections: () => [],
      addToCollection: () => {},
      addRelatedItem: () => true,
      getBestAttachment: () => false as const,
      saveTx: async () => 1,
    } as unknown as ZoteroItemLike;

    const pdf: ZoteroItemLike = {
      id: 2,
      key: pdfKey,
      libraryID: 1,
      parentID: 1,
      itemType: 'attachment',
      attachmentContentType: 'application/pdf',
      attachmentFilename: 'sample.pdf',
      isAttachment: () => true,
      isRegularItem: () => false,
      isPDFAttachment: () => true,
      getField: () => 'sample.pdf',
      getDisplayTitle: () => 'sample.pdf',
      getFilePath: () => pdfPath,
      getFilePathAsync: async () => pdfPath,
      getAttachments: () => [],
      getCollections: () => [],
      addToCollection: () => {},
      addRelatedItem: () => true,
      getBestAttachment: () => false,
      saveTx: async () => 2,
    };
    items.set(1, parent);
    items.set(2, pdf);
    return { parent, pdf };
  }

  it('writes/reads task files, hydrates storage sidecar, imports formal attachment, and cleans staging copy', async () => {
    const pdfPath = 'C:\\ZoteroData\\storage\\PDF12345\\sample.pdf';
    const { pdf } = makeParentAndPdf(pdfPath, 'PDF12345');

    const blocks: SourceBlock[] = [
      { id: 'b0', page: 1, type: 'heading', level: 1, bbox: [100, 100, 900, 150], src: 'Title' },
      { id: 'b1', page: 1, type: 'text', bbox: [100, 200, 900, 300], src: 'Hello world.' },
    ];
    const pkg = buildAgentSourcePackage(blocks, { parser: 'mineru-cloud-v4', filterCoverPage: false });
    const written = await writeAgentTaskFiles(pdf.key, pkg);
    expect(written.sourcePath).toContain('zmt-agent-tasks\\PDF12345\\source.md');
    const meta = await readAgentTaskMeta(pdf.key);
    expect(meta?.blocks[0]).toMatchObject({ id: 'b0', page: 1, bbox: [100, 100, 900, 150] });

    // No registered attachment yet -> target points to PDF directory
    const target = await resolveAgentOutputTarget(pdf);
    expect(target.outputPath).toBe('C:\\ZoteroData\\storage\\PDF12345\\sample.zh.md');
    expect(isInsideZoteroStorage(target.outputPath)).toBe(true);

    // Simulate external Agent writing bare anchored markdown (without zt-meta:v1)
    fsMock.files.set(target.outputPath, {
      content: '<!-- zt:b0 -->\n# 标题\n\n<!-- zt:b1 -->\n你好世界。',
      lastModified: 2000,
    });

    const synced = await syncExternalTranslation(pdf);
    expect(synced).not.toBeNull();
    expect(synced!.importedFromSidecar).toBe(true);
    expect(synced!.hydrated).toBe(true);
    expect(synced!.cleanedStagingCopy).toBe(true);
    // Staging copy inside Zotero/storage/<PDF_KEY>/ was cleaned up!
    expect(fsMock.files.has(target.outputPath)).toBe(false);
    // Formal attachment has full hydrated metadata and zero-offset physical page 1!
    expect(synced!.doc.blocks[0]).toMatchObject({ id: 'b0', page: 1, bbox: [100, 100, 900, 150], translated: '# 标题' });
  });

  it('never deletes external sidecar files for linked PDFs outside Zotero storage', async () => {
    const linkedPdf = 'D:\\Papers\\sample.pdf';
    const { pdf } = makeParentAndPdf(linkedPdf, 'LINK1234');
    const target = await resolveAgentOutputTarget(pdf);
    expect(target.outputPath).toBe('D:\\Papers\\sample.zh.md');
    expect(isInsideZoteroStorage(target.outputPath)).toBe(false);

    fsMock.files.set(target.outputPath, {
      content: '<!-- zt:b0 -->\n# 外部链接译文',
      lastModified: 3000,
    });

    const synced = await syncExternalTranslation(pdf);
    expect(synced).not.toBeNull();
    expect(synced!.importedFromSidecar).toBe(true);
    expect(synced!.cleanedStagingCopy).toBe(false);
    // Linked directory file MUST remain untouched
    expect(fsMock.files.has(target.outputPath)).toBe(true);
  });

  const blocks = [
    { id: 'b0', page: 0, type: 'text' as const, src: 'Source', translated: '原译' },
    { id: 'b1', page: 1, type: 'text' as const, src: 'Body', translated: '另一段' },
  ];
  const markdown = serializeZmtMarkdown({}, blocks);
  const setupPdf = () => makeParentAndPdf('C:\\ZoteroData\\storage\\PDF12345\\sample.pdf').pdf;

  it('separates main text and supplements and rejects ambiguous same-name legacy files', async () => {
    const pdf = setupPdf();
    const stored = await saveTranslation(pdf, markdown);
    const other = { ...pdf, id: 5, key: 'SUPP0001', attachmentFilename: 'supp.pdf', getFilePathAsync: async () => 'supp.pdf' };
    items.set(5, other);
    items.get(1)!.getAttachments().push(5);
    expect(await findTranslationAttachment(other)).toBeNull();
    expect(await findTranslationAttachment(pdf)).toBe(stored.attachment);
    other.attachmentFilename = 'sample.pdf';
    other.getFilePathAsync = async () => 'sample.pdf';
    await expect(findTranslationAttachment(pdf)).rejects.toThrow(/归属/);
    stored.attachment.relatedItems = [pdf.key];
    expect(await findTranslationAttachment(pdf)).toBe(stored.attachment);
    expect(await findTranslationAttachment(other)).toBeNull();
  });

  it('reserves before awaits, serializes commits and releases failed writes', async () => {
    const unlock = claimDocument(4, ['one'])!;
    expect(claimDocument(4, ['one'])).toBeNull();
    expect(claimDocument(4)).toBeNull();
    const other = claimDocument(4, ['two'])!;
    other(); unlock();
    const release = claimDocument(4)!;
    expect(claimDocument(4, ['two'])).toBeNull();
    release();
    const order: number[] = [];
    const first = commitDocument(4, async () => { await Promise.resolve(); order.push(1); throw Error('failed'); });
    const second = commitDocument(4, async () => { order.push(2); });
    await Promise.allSettled([first, second]);
    expect(order).toEqual([1,2]);
  });

  it('merges adjacent edits and stops on conflicting or cancelled batches, with no full rewrite fallback', async () => {
    const pdf = setupPdf();
    const { filePath } = await saveTranslation(pdf, markdown);
    const file = fsMock.files.get(filePath)!;
    const base = parseZmtMarkdown(markdown);
    base.blocks[1].src = 'Body';
    file.content = markdown.replace('另一段', '外部编辑') + '\n个人笔记';
    const edit = { id: 'b0', translated: '新译' };
    const abort = new AbortController();
    fsMock.io.writeUTF8.mockClear();
    await expect(patchTranslationBlocks(pdf, filePath, base, [edit, { id: 'b1', translated: '可能丢失' }], abort.signal)).rejects.toThrow(/编辑/);
    expect(fsMock.io.writeUTF8).not.toHaveBeenCalled();
    const next = await patchTranslationBlocks(pdf, filePath, base, [edit], abort.signal);
    expect(next.blocks[1].translated).toBe('外部编辑');
    expect(next.markdown).toContain('个人笔记');
    expect(fsMock.io.writeUTF8).toHaveBeenCalledTimes(1);
    expect(fsMock.io.writeUTF8).toHaveBeenCalledWith(filePath, next.markdown, expect.objectContaining({ tmpPath: expect.stringContaining(filePath) }));
    abort.abort();
    await expect(patchTranslationBlocks(pdf, filePath, next, [edit], abort.signal)).rejects.toThrow(/aborted/);
    fsMock.io.writeUTF8.mockRejectedValueOnce(new Error('disk full'));
    await expect(patchTranslationBlocks(pdf, filePath, next, [edit], new AbortController().signal)).rejects.toThrow('disk full');
    expect(fsMock.io.writeUTF8).toHaveBeenCalledTimes(2);
  });

  it('keeps official files untouched until an isolated, complete Agent task arrives', async () => {
    const pdf = setupPdf();
    const saved = await saveTranslation(pdf, markdown);
    const pkg = buildAgentSourcePackage(blocks, { parser: 'pdfjs', filterCoverPage: false });
    const task = await createAgentTask(pdf, pkg, 'sample.zh.md');
    const focus = { mode: 'focus' as const, base: task.base, taskPath: task.outputPath };
    expect(task.outputPath).not.toBe(saved.filePath);
    for (const text of ['', '<!-- zt:b0 -->\n首段','<!-- zt:b0 -->\n首段\n<!-- zt:b1 -->\n只写了半句']) {
      await fsMock.io.writeUTF8(task.outputPath, text);
      await expect(syncExternalTranslation(pdf, focus)).rejects.toThrow();
      expect(fsMock.files.get(saved.filePath)!.content).toBe(markdown);
    }
    const completed = '<!-- zt:b0 -->\n首段\n<!-- zt:b1 -->\n整段。\n' + task.done;
    await fsMock.io.writeUTF8(task.outputPath, completed);
    const result = await syncExternalTranslation(pdf, focus);
    expect(result?.doc.blocks[1].translated).toBe('整段。');
    expect(result?.doc.markdown).not.toContain('zmt-complete:');
    expect(fsMock.files.get(task.outputPath)!.content).toBe(completed);
    expect(result?.filePath).toBe(saved.filePath);
    expect((await syncExternalTranslation(pdf, { mode: 'open' }))?.doc.markdown).toBe(result?.doc.markdown);
  });

  it('does not overwrite a file with missing anchors or unreadable text, even when a cached copy exists', async () => {
    const pdf = setupPdf();
    const { filePath } = await saveTranslation(pdf, markdown);
    fsMock.io.writeUTF8.mockClear();
    const plain = '用户手写段落';
    fsMock.files.get(filePath)!.content = plain;
    const edits = [{ id: 'b0', translated: '修正' }];
    await expect(patchTranslationBlocks(pdf, filePath, parseZmtMarkdown(plain), edits, new AbortController().signal)).rejects.toThrow(/锚点/);
    fsMock.io.readUTF8.mockRejectedValueOnce(new Error('read failed'));
    await expect(patchTranslationBlocks(pdf, filePath, parseZmtMarkdown(markdown), edits, new AbortController().signal)).rejects.toThrow(/read failed/);
    expect(fsMock.io.writeUTF8).not.toHaveBeenCalled();
    expect(fsMock.files.get(filePath)?.content).toBe(plain);
  });

  it('reuses a complete source even when the stored index is truncated', async () => {
    const pdf = setupPdf();
    const long = 'a'.repeat(4701);
    const md = serializeZmtMarkdown({}, [{ ...blocks[0], src: long },blocks[1]]);
    const { filePath } = await saveTranslation(pdf, md);
    const base = parseZmtMarkdown(md);
    expect(base.blocks[0].src).toHaveLength(3600);
    base.blocks[0].src = long;
    const doc = await patchTranslationBlocks(pdf, filePath, base, [{ id:'b1',translated:'改动' }], new AbortController().signal);
    expect(doc.blocks[0].src).toBe(long);
  });

  it('supports existing Agent templates with explicit, manual acceptance', async () => {
    const pdf = setupPdf();
    const task = await createAgentTask(pdf, buildAgentSourcePackage(blocks, { parser: 'pdfjs' }), 'sample.zh.md');
    await fsMock.io.writeUTF8(task.outputPath, '<!-- zt:b0 -->\nA\n<!-- zt:b1 -->\nB');
    await expect(syncExternalTranslation(pdf, { mode: 'open' })).rejects.toMatchObject({ path: task.outputPath });
    const confirm = vi.fn(() => true);
    Object.assign(Zotero, { getMainWindow: () => ({ confirm }) });
    const loaded = await syncExternalTranslation(pdf, { mode: 'manual' });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(loaded?.doc.blocks.map(b => b.translated)).toEqual(['A','B']);
  });

  it('keeps personal notes across a complete replacement and refuses divergent notes', async () => {
    const pdf = setupPdf();
    const notes = '\r\n\r\n我的科研笔记';
    const { filePath } = await saveTranslation(pdf, markdown + notes);
    const replaced = await saveTranslation(pdf, markdown.replace('原译', '新译'));
    expect(replaced.markdown).toBe(markdown.replace('原译','新译') + notes);
    await expect(saveTranslation(pdf, markdown + '\n另一份笔记')).rejects.toThrow(/笔记/);
    expect(fsMock.files.get(filePath)!.content).toBe(replaced.markdown);
  });

  it('rejects superseded tasks and same-time external changes', async () => {
    const pdf = setupPdf();
    const { filePath } = await saveTranslation(pdf, markdown);
    const pkg = buildAgentSourcePackage(blocks, { parser: 'pdfjs' });
    const older = await createAgentTask(pdf, pkg, 'sample.zh.md');
    const current = await createAgentTask(pdf, pkg, 'sample.zh.md');
    await expect(syncExternalTranslation(pdf, { mode: 'focus', taskPath: older.outputPath })).rejects.toThrow(/更新/);
    await fsMock.io.writeUTF8(current.outputPath, '<!-- zt:b0 -->\n首段\n<!-- zt:b1 -->\n整段。\n' + current.done);
    fsMock.files.get(filePath)!.content += '未保存的新笔记';
    await expect(syncExternalTranslation(pdf, { mode: 'focus', base: current.base })).rejects.toThrow(/修改/);
    expect(fsMock.files.get(filePath)!.content).toContain('未保存的新笔记');
    expect(isInsideZoteroStorage('D:\\papers\\storage\\ABCD1234\\user.zh.md')).toBe(false);
  });
});
