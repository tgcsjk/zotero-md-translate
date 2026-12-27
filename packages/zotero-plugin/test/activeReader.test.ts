import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalServer } from '../src/localServer';
import { extractBlocksFromReader } from '../src/pdfjsExtractor';
import type { ReaderController } from '../src/readerController';
import type { ZoteroServerEndpointConstructor } from '../src/zoteroTypes';

vi.mock('../src/pdfjsExtractor', () => ({ extractBlocksFromReader: vi.fn(async () => []) }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function fixture() {
  const endpoints: Record<string, ZoteroServerEndpointConstructor> = {};
  const winA = { Zotero_Tabs: { selectedID: 'a' } };
  const winB = { Zotero_Tabs: { selectedID: 'b' } };
  const reader = (tabID: string | undefined, itemID: number, win: object) => ({
    tabID, itemID, _isTabClosed: false,
    _iframe: { isConnected: true, ownerDocument: { defaultView: win } },
  });
  const a = reader('a', 1, winA), b = reader('b', 2, winB);
  const readers = [a, b];
  const pdf = (id: number) => ({
    id, key: 'PDF' + id, libraryID: 1,
    isPDFAttachment: vi.fn(() => true),
    getFilePathAsync: vi.fn(async () => id + '.pdf'),
    getDisplayTitle: () => 'Paper ' + id,
  });
  const items = [pdf(1), pdf(2)];
  const focus = { activeWindow: winB as object | null };
  const recent = vi.fn((_type: string | null) => winA as object | null);
  const read = vi.fn(async () => new TextEncoder().encode('%PDF-'));
  const open = vi.fn(async () => b);
  const run = vi.fn(async () => ({ filePath: 'paper.zh.md', blockCount: 1 }));
  const prefs: Record<string, unknown> = { parserProvider: 'pdfjs' };
  vi.stubGlobal('Services', { focus, wm: { getMostRecentWindow: recent } });
  vi.stubGlobal('IOUtils', { read, exists: async () => true });
  vi.stubGlobal('PathUtils', { filename: (name: string) => name });
  vi.stubGlobal('Zotero', {
    Server: { Endpoints: endpoints },
    Prefs: { get: (key: string) => prefs[key.split('.').pop()!] },
    Reader: { _readers: readers, getByTabID: (id: string) => readers.find(r => r.tabID === id), open },
    getMainWindow: () => winA,
    getMainWindows: () => [winA, winB],
    Items: {
      getAsync: async (id: number) => items.find(i => i.id === id),
      getByLibraryAndKeyAsync: async (_lib: number, key: string) => items.find(i => i.key === key),
    },
    Libraries: { userLibraryID: 1 },
    Search: class { addCondition() {} async search() { return [1, 2]; } },
  });
  new LocalServer({ runTranslationForReader: run } as unknown as ReaderController, 'test').register();
  const post = (name: string, data = {}) => new endpoints['/zmt/' + name]().init({ method: 'POST', data });
  const status = async () => JSON.parse((await new endpoints['/zmt/status']().init({ method: 'GET' }))[2]);
  return { a, b, winA, winB, focus, recent, readers, reader, items, prefs, read, run, open, post, status, endpoints };
}

describe('local API reader and attachment selection', () => {
  it('uses the focused reader-only main window even if Zotero returns another library window', async () => {
    const f = fixture();
    vi.stubGlobal('Zotero_Tabs', f.winA.Zotero_Tabs);
    expect((await f.status()).activePaper).toMatchObject({ tabID: 'b', pdfItemKey: 'PDF2' });
    expect((await f.post('extract'))[0]).toBe(200);
    expect(extractBlocksFromReader).toHaveBeenCalledWith(f.b);
    expect((await f.post('translate', { force: true }))[0]).toBe(200);
    expect(f.run).toHaveBeenCalledWith(f.b, expect.objectContaining({ forceRetranslate: true, interactive: false }));
    expect(f.open).not.toHaveBeenCalled();
  });

  it('uses the most recent standalone reader on 7–10 when the CLI owns focus', async () => {
    const f = fixture();
    const detached = {};
    const instance = f.reader(undefined, 2, detached);
    Object.assign(detached, { reader: instance });
    f.readers.push(instance);
    f.focus.activeWindow = null;
    f.recent.mockReturnValue(detached);
    expect((await f.status()).activePaper.pdfItemKey).toBe('PDF2');
    expect(f.recent).toHaveBeenCalledWith(null);
    await f.post('extract');
    await f.post('translate');
    expect(extractBlocksFromReader).toHaveBeenCalledWith(instance);
    expect(f.run).toHaveBeenCalledWith(instance, expect.anything());
    expect(f.open).not.toHaveBeenCalled();
  });

  it('retains the exact active view when two main windows show the same attachment', async () => {
    const f = fixture();
    f.a.itemID = f.b.itemID;
    await f.post('extract', { itemKey: 'PDF2' });
    await f.post('translate');
    expect(extractBlocksFromReader).toHaveBeenCalledWith(f.b);
    expect(f.run).toHaveBeenCalledWith(f.b, expect.anything());
    expect(f.open).not.toHaveBeenCalled();
  });

  it.each(['library', 'note', 'reader-unloaded'])('does not infer a PDF for a %s tab', async selectedID => {
    const f = fixture();
    f.winB.Zotero_Tabs.selectedID = selectedID;
    expect((await f.status()).activePaper).toBeNull();
    for (const route of ['extract', 'translate']) {
      const [code, , body] = await f.post(route, { parser: 'mineru' });
      expect(code).toBe(400);
      expect(JSON.parse(body).error).toContain('itemKey');
    }
    expect(f.read).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
  });

  it('rejects non-PDF items, stale owners, closed tabs and ambiguous windows', async () => {
    const f = fixture();
    f.items[1].isPDFAttachment.mockReturnValue(false);
    expect((await f.status()).activePaper).toBeNull();
    expect((await f.post('extract'))[0]).toBe(400);
    f.items[1].isPDFAttachment.mockReturnValue(true);
    f.winB.Zotero_Tabs.selectedID = 'a';
    expect((await f.post('translate'))[0]).toBe(400);
    f.winB.Zotero_Tabs.selectedID = 'b';
    f.b._isTabClosed = true;
    expect((await f.status()).activePaper).toBeNull();
    f.focus.activeWindow = null;
    f.recent.mockReturnValue(null);
    expect((await f.post('translate'))[0]).toBe(400);
    vi.stubGlobal('Services', {});
    expect((await f.status()).activePaper).toBeNull();
    expect(f.run).not.toHaveBeenCalled();
    expect(extractBlocksFromReader).not.toHaveBeenCalled();
  });

  it('preserves explicit target priority, never substituting the selected PDF for an invalid key', async () => {
    const f = fixture();
    expect((await f.post('translate', { itemKey: 'PDF1', pdfPath: '2.pdf' }))[0]).toBe(200);
    expect(f.run).toHaveBeenCalledWith(f.a, expect.anything());
    expect((await f.post('extract', { pdfPath: '1.pdf' }))[0]).toBe(200);
    expect(extractBlocksFromReader).toHaveBeenCalledWith(f.a);
    expect((await f.post('translate', { itemKey: 'MISSING', pdfPath: '2.pdf' }))[0]).toBe(404);
    const get = new f.endpoints['/zmt/extract']();
    expect((await get.init({ method: 'GET', query: { itemKey: '  ' } }))[0]).toBe(400);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(extractBlocksFromReader).toHaveBeenCalledTimes(1);
    expect(f.open).not.toHaveBeenCalled();
  });

  it('opens an explicit PDF in the selected window and verifies the returned attachment', async () => {
    const f = fixture();
    f.readers.shift();
    expect((await f.post('translate', { itemKey: 'PDF1' }))[0]).toBe(500);
    expect(f.run).not.toHaveBeenCalled();
    f.open.mockResolvedValue(f.a);
    expect((await f.post('translate', { itemKey: 'PDF1' }))[0]).toBe(200);
    expect(f.open).toHaveBeenCalledWith(1, undefined, { window: f.winB });
    expect(f.run).toHaveBeenCalledWith(f.a, expect.anything());
  });

  it.each(['extract', 'translate'])('refuses %s if the selection changes while resolving the PDF', async route => {
    const f = fixture();
    f.prefs.parserProvider = 'mineru';
    f.items[1].getFilePathAsync.mockImplementation(async () => {
      f.focus.activeWindow = f.winA;
      return '2.pdf';
    });
    expect((await f.post(route))[0]).toBe(400);
    expect(f.read).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
  });
});
