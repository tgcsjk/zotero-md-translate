import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAgentSourcePackage, type SourceBlock } from '@zmt/core';
import {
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
});
