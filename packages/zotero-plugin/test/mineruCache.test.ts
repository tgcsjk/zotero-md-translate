import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParsePdfInput, SourceBlock } from '@zmt/core';
import { clearMinerUCache, parseWithMinerUCache } from '../src/mineruCache';
import { createMinerUParser, MissingMinerUTokenError } from '../src/mineruDownload';
import { getPluginConfig } from '../src/prefs';

const files = new Map<string, string>();
const readUTF8 = vi.fn(async (path: string) => files.get(path)!);
const writeUTF8 = vi.fn(async (path: string, contents: string, options: { tmpPath: string }) => {
  if (!options.tmpPath.startsWith(path + '.')) throw new Error('Missing atomic temp path');
  files.set(path, contents);
});
const request = vi.fn();
const doc: ParsePdfInput = { pdfBytes: new Uint8Array([3, 5, 17]), fileName: 'private.pdf' };
const source: SourceBlock[] = [
  { id: 'b0', type: 'other', page: 0, src: 'Journal', role: 'running' },
  { id: 'b1', type: 'heading', page: 0, src: 'Article', level: 1 },
  { id: 'b2', type: 'text', page: 1, src: 'long text\n'.repeat(350) + 'END', bbox: [25, 100, 900, 800] },
  { id: 'b3', type: 'other', page: 2, src: 'Bibliography entry', role: 'reference' },
];
const cloud = vi.fn(async () => source);
const config = () => ({ ...getPluginConfig(), mineruApiToken: 'mineru-private', llmApiKey: 'model-private' });

beforeEach(() => {
  files.clear();
  vi.clearAllMocks();
  vi.stubGlobal('Zotero', { Prefs: { get: () => undefined }, HTTP: { request } });
  vi.stubGlobal('PathUtils', {
    profileDir: 'profile',
    join: (...parts: string[]) => parts.join('/'),
    filename: (file: string) => file.split('/').at(-1),
  });
  vi.stubGlobal('IOUtils', {
    exists: async (path: string) => files.has(path) || path === 'profile/zmt-mineru-cache',
    readUTF8, writeUTF8, makeDirectory: async () => {},
    getChildren: async (dir: string) => [...files.keys()].filter(k => k.startsWith(dir + '/')),
    remove: async (path: string) => files.delete(path),
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('local MinerU source cache', () => {
  it('reuses full original blocks on a new parser instance without a MinerU token or a cloud call', async () => {
    const cfg = config();
    expect(cfg.cacheMinerU).toBe(true);
    await parseWithMinerUCache(cfg, doc, false, cloud);
    const onProgress = vi.fn();
    const parser = createMinerUParser({
      ...cfg, mineruApiToken: '', llmModel: 'different', translationPrompt: 'other', targetLang: 'Japanese',
      filterNonContent: false, mineruBaseUrl: 'https://mineru.net/api/v4/', mineruDownloadMode: 'auto',
    }, false);
    const hit = await parser.parse({ ...doc, fileName: 'renamed.pdf', onProgress });
    expect(hit).toEqual(source);
    expect(hit).not.toBe(source);
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('已复用') }));
    expect(request).not.toHaveBeenCalled();
    expect(files.size).toBe(1);
    expect(JSON.stringify([...files])).not.toMatch(/mineru-private|model-private|private\.pdf|mineru\.net|translated/);
    expect([...files.keys()][0]).toMatch(/^profile\/zmt-mineru-cache\/mineru-v1-[0-9a-f]{64}\.json$/);
  });

  it('distinguishes different bytes of the same length, parser models and services', async () => {
    const cfg = config();
    await parseWithMinerUCache(cfg, doc, false, cloud);
    await parseWithMinerUCache(cfg, { ...doc, pdfBytes: new Uint8Array([3, 5, 18]) }, false, cloud);
    await parseWithMinerUCache({ ...cfg, mineruModelVersion: 'pipeline' }, doc, false, cloud);
    await parseWithMinerUCache({ ...cfg, mineruBaseUrl: 'https://elsewhere.invalid' }, doc, false, cloud);
    await parseWithMinerUCache(cfg, doc, false, cloud);
    expect(cloud).toHaveBeenCalledTimes(4);
    expect(files.size).toBe(4);
  });

  it('refreshes only on request and keeps a good previous record on failure or cancellation', async () => {
    const cfg = config();
    await parseWithMinerUCache(cfg, doc, false, cloud);
    await expect(parseWithMinerUCache(cfg, doc, true, async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    const ctrl = new AbortController();
    await expect(parseWithMinerUCache(cfg, { ...doc, signal: ctrl.signal }, true, async () => {
      ctrl.abort();
      return [];
    })).rejects.toThrow('aborted');
    expect(await parseWithMinerUCache(cfg, doc, false, cloud)).toEqual(source);
    const revised = [{ ...source[0], src: 'corrected' }];
    await parseWithMinerUCache(cfg, doc, true, async () => revised);
    expect(await parseWithMinerUCache(cfg, doc, false, cloud)).toEqual(revised);
    expect(cloud).toHaveBeenCalledOnce();
    expect(files.size).toBe(1);
  });

  it('recovers from a damaged or incompatible cache and continues when storage is unavailable', async () => {
    const cfg = config();
    await parseWithMinerUCache(cfg, doc, false, cloud);
    const [file, contents] = [...files][0];
    const entry = JSON.parse(contents);
    for (const bad of ['{', JSON.stringify({ ...entry, key: 'wrong' }), JSON.stringify({ ...entry, version: 99 }),
        JSON.stringify({ ...entry, blocks: [] }), JSON.stringify({ ...entry, blocks: [{...source[0], bbox: [1]}] })]) {
      files.set(file, bad);
      expect(await parseWithMinerUCache(cfg, doc, false, cloud)).toEqual(source);
      expect(files.get(file)).toBe(contents);
    }
    expect(cloud).toHaveBeenCalledTimes(6);
    writeUTF8.mockRejectedValueOnce(new Error('disk full'));
    const onProgress = vi.fn();
    expect(await parseWithMinerUCache(cfg, { ...doc, onProgress }, true, cloud)).toEqual(source);
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('无法写入') }));
  });

  it('respects opt-out, checks tokens on a miss and clears only recognized cache files', async () => {
    const cfg = config();
    await expect(createMinerUParser({ ...cfg, mineruApiToken: '' }, false).parse(doc)).rejects.toBeInstanceOf(MissingMinerUTokenError);
    expect(request).not.toHaveBeenCalled();
    await parseWithMinerUCache(cfg, doc, false, cloud);
    await parseWithMinerUCache({ ...cfg, cacheMinerU: false }, doc, false, cloud);
    expect(cloud).toHaveBeenCalledTimes(2);
    expect(readUTF8).not.toHaveBeenCalled();
    expect(writeUTF8).toHaveBeenCalledOnce();
    files.set('profile/zmt-mineru-cache/readme.json', 'other');
    files.set('library/translation.zh.md', 'translation');
    expect(await clearMinerUCache()).toBe(1);
    expect([...files.values()]).toEqual(['other', 'translation']);
  });
});
