import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseZmtMarkdown } from '@zmt/core';
import { MarkdownPanelView } from '../src/markdownPanelView';
import { ReaderController } from '../src/readerController';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Exercise real attachment selection, manual loading, and badge rendering. Only
// the host services, layout and actual body rendering are replaced.
function fixture() {
  const files = new Map<string, string>();
  const children: number[] = [];
  const items = new Map<number, any>([[1, {
    getAttachments: () => children, getDisplayTitle: () => 'Same paper title',
  }]]);
  const attach = (key: string, name: string, relatedItems: string[] = [], standalone = false) => {
    const id = items.size + 1;
    const item = {
      id, key, libraryID: 1, parentID: standalone ? undefined : 1,
      attachmentFilename: name, relatedItems, path: 'C:\\private\\' + key + '\\' + name,
      getFilePathAsync: vi.fn(async (): Promise<string> => item.path),
      getField: () => name, getDisplayTitle: () => name,
      isAttachment: () => true, isPDFAttachment: () => name.endsWith('.pdf'),
    };
    items.set(id, item);
    if (!standalone) children.push(id);
    if (!item.isPDFAttachment()) files.set(item.path, 'Body for ' + key);
    return item;
  };
  const prefs = new Map<string, string>();
  const prompt = vi.fn(() => '2');
  const readers: any[] = [];
  const reader = (itemID: number, tabID?: string) => {
    const result = { itemID, tabID, navigate: vi.fn() };
    readers.push(result);
    return result as any;
  };
  vi.stubGlobal('PathUtils', {
    profileDir: 'C:\\profile',
    join: (...paths: string[]) => paths.join('\\'),
    parent: (p: string) => p.slice(0, p.lastIndexOf('\\')),
    filename: (p: string) => p.split(/[\\/]/).pop(),
  });
  vi.stubGlobal('IOUtils', {
    exists: async (path: string) => files.has(path),
    stat: async () => ({ lastModified: 10 }),
    readUTF8: async (path: string) => files.get(path),
  });
  vi.stubGlobal('Zotero', {
    Items: {
      getAsync: async (id: number) => items.get(id),
      getByLibraryAndKeyAsync: async (_: number, key: string) => [...items.values()].find(it => it.key === key),
    },
    Reader: { _readers: readers, getByTabID: (id: string) => readers.find(r => r.tabID === id) },
    Prefs: { get: (key: string) => prefs.get(key), set: (key: string, value: string) => prefs.set(key, value) },
    getMainWindow: () => ({ prompt }), logError: vi.fn(),
  });
  const ctl: any = new ReaderController('test', '', vi.fn());
  const panel = ctl.splitManager;
  const open = panel.open.bind(panel);
  panel.open = (r: any, title?: string) => {
    if (!panel.sessions.has(r.tabID)) {
      const view = Object.assign(Object.create(MarkdownPanelView.prototype), {
        titleEl: {}, badgeEl: { setAttribute: vi.fn() }, openFileBtn: {}, errorCardEl: {},
        contentEl: { querySelectorAll: () => [] }, contextMenuEl: { hidden: true },
        renderBlocks: vi.fn(), showError: vi.fn(), showNotice: vi.fn(), appendLog: vi.fn(),
        hideAgentPromptReady: vi.fn(), finishRun: vi.fn(),
      });
      panel.sessions.set(r.tabID, { view, panelHost: { isConnected: true } });
    }
    open(r, title);
  };
  panel.close = (id: string) => panel.sessions.delete(id);
  const view = (r: any) => panel.sessions.get(ctl.readerContext(r).tabID).view;
  return { ctl, attach, reader, view, files, prompt, prefs };
}

describe('panel document ownership', () => {
  it('distinguishes main and supplemental files in separate windows and keeps labels out of body text', async () => {
    const { ctl, attach, reader, view } = fixture();
    const main = reader(attach('MAIN', 'main.pdf').id);
    const supp = reader(attach('SUPP', 'supp.pdf').id);
    attach('MD1', 'main.zh.md');
    attach('MD2', 'supp.zh.md');
    await Promise.all([ctl.openOrTranslateForReader(main, false), ctl.refreshTranslationForReader(supp)]);
    expect(view(main).titleEl.textContent).toBe(view(supp).titleEl.textContent);
    expect(view(main).badgeEl.textContent).toContain('正式译文');
    expect(view(main).badgeEl.title).toMatch(/main\.pdf.*MAIN[\s\S]*main\.zh\.md.*MD1/);
    expect(view(supp).badgeEl.title).toMatch(/supp\.pdf.*SUPP[\s\S]*supp\.zh\.md.*MD2/);
    expect(view(supp).badgeEl.title).not.toMatch(/private|main|Body/);
    expect(view(supp).renderBlocks.mock.calls[0][0][0].translated).toBe('Body for MD2');
  });

  it('still asks before binding duplicate names and shows both keys after a manual selection and rename', async () => {
    const { ctl, attach, reader, view, prompt, files } = fixture();
    const a = reader(attach('PDF1', 'paper.pdf').id, 'a');
    const b = reader(attach('PDF2', 'paper.pdf').id, 'b');
    attach('MD1', 'paper.zh.md');
    const chosen = attach('MD2', 'paper.zh.md');
    await ctl.openOrTranslateForReader(a, false);
    expect(view(a).showError.mock.calls[0][1]).toContain('归属');
    expect(prompt).not.toHaveBeenCalled();
    expect(await ctl.refreshTranslationForReader(a)).toBe(true);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(view(a).badgeEl.title).toMatch(/PDF1[\s\S]*MD2/);
    prompt.mockReturnValue('1');
    expect(await ctl.refreshTranslationForReader(b)).toBe(true);
    expect(view(b).badgeEl.title).toMatch(/PDF2[\s\S]*MD1/);
    chosen.path = 'C:\\private\\MD2\\new.zh.md';
    // The on-disk name can differ from the attachment title and proposed output name.
    files.set(chosen.path, 'Renamed document');
    expect(await ctl.refreshTranslationForReader(a)).toBe(true);
    expect(view(a).badgeEl.title).toContain('new.zh.md');
    expect(view(a).showNotice.mock.calls.at(-1)[0]).toContain('new.zh.md');
    expect(view(b).badgeEl.title).not.toContain('new.zh.md');
  });

  it('uses actual filenames for a standalone PDF and retains the last visible document on failed refresh', async () => {
    const { ctl, attach, reader, view, files } = fixture();
    const tab = reader(attach('PDF', 'renamed.pdf', ['MD'], true).id, 'tab');
    const md = attach('MD', 'old.zh.md', [], true);
    expect(await ctl.refreshTranslationForReader(tab)).toBe(true);
    const panel = view(tab);
    expect(panel.badgeEl.title).toMatch(/renamed\.pdf[\s\S]*old\.zh\.md/);
    expect(panel.showNotice.mock.calls[0][0]).toContain('old.zh.md');
    const before = panel.badgeEl.title;
    files.set(md.path, '');
    expect(await ctl.refreshTranslationForReader(tab)).toBe(false);
    expect(panel.badgeEl.title).toBe(before);
    expect(panel.renderBlocks).toHaveBeenCalledTimes(1);
    expect(panel.openFileBtn.disabled).toBe(false);
  });

  it('shows a read-only candidate without exposing staging directories and switches to the imported attachment', async () => {
    const { ctl, attach, reader, view, files } = fixture();
    const pdf = attach('PDF', 'draft.pdf');
    const tab = reader(pdf.id, 't');
    files.set('C:\\private\\PDF\\draft.zh.md', 'Candidate');
    await ctl.openOrTranslateForReader(tab, false);
    const panel = view(tab);
    expect(panel.badgeEl.textContent).toMatch(/候选稿.*只读/);
    expect(panel.badgeEl.title).toMatch(/draft\.pdf[\s\S]*draft\.zh\.md/);
    expect(panel.badgeEl.title).not.toContain('private');
    expect(panel.openFileBtn.disabled).toBe(true);
    expect(await ctl.retranslateSelectedBlocks('t', ['b0'])).toBe(false);
    await ctl.notifyImported(pdf, parseZmtMarkdown('Ready'), 'C:\\private\\final.zh.md', true, 'FINALKEY');
    expect(panel.badgeEl.textContent).toContain('正式译文');
    expect(panel.badgeEl.title).toMatch(/final\.zh\.md.*FINALKEY/);
    expect(panel.badgeEl.title).not.toContain('draft.zh.md');
    panel.renderBlocks.mockImplementationOnce(() => { throw new Error('layout unavailable'); });
    expect(() => panel.showPartialBlocks(parseZmtMarkdown('Broken').blocks)).toThrow();
    expect(panel.badgeEl.title).toContain('final.zh.md');
    expect(panel.openFileBtn.disabled).toBe(false);
    panel.showPartialBlocks(parseZmtMarkdown('Preview').blocks);
    expect(panel.badgeEl.textContent).toContain('只读');
    expect(panel.badgeEl.title).not.toContain('final.zh.md');
    expect(panel.openFileBtn.disabled).toBe(true);
  });

  it('drops stale callbacks when the reader is reused for a different PDF, including on failed load', async () => {
    const { ctl, attach, reader, view } = fixture();
    const first = attach('PDF1', 'one.pdf');
    const next = attach('PDF2', 'two.pdf');
    attach('MD1', 'one.zh.md');
    attach('MD2', 'two.zh.md');
    const tab = reader(first.id, 'tab');
    expect(await ctl.refreshTranslationForReader(tab)).toBe(true);
    let resume!: (p: string) => void;
    first.getFilePathAsync.mockReturnValueOnce(new Promise<string>(resolve => { resume = resolve; }));
    const late = ctl.refreshTranslationForReader(tab);
    await Promise.resolve();
    tab.itemID = next.id;
    expect(ctl.currentDocument('tab')).toBeUndefined();
    next.getFilePathAsync.mockRejectedValueOnce(new Error('temporarily unavailable'));
    expect(await ctl.refreshTranslationForReader(tab)).toBe(false);
    expect(ctl.docsByTab.has('tab')).toBe(false);
    expect(view(tab).renderBlocks).not.toHaveBeenCalled();
    expect(await ctl.refreshTranslationForReader(tab)).toBe(true);
    resume(first.path);
    expect(await late).toBe(false);
    expect(view(tab).badgeEl.title).toContain('two.zh.md');
    expect(view(tab).renderBlocks).toHaveBeenCalledTimes(1);
  });

  it('invalidates an in-flight refresh when a new local import becomes visible', async () => {
    const { ctl, attach, reader, view } = fixture();
    const pdf = attach('SOURCE', 'pdf.pdf');
    const tab = reader(pdf.id, 'tab');
    attach('PREVIOUS', 'pdf.zh.md');
    let resume!: (path: string) => void;
    pdf.getFilePathAsync.mockReturnValueOnce(new Promise<string>(resolve => { resume = resolve; }));
    const refresh = ctl.refreshTranslationForReader(tab);
    await Promise.resolve();
    await ctl.notifyImported(pdf, parseZmtMarkdown('New document'), '/private/new.zh.md', true, 'IMPORTED');
    resume(pdf.path);
    expect(await refresh).toBe(false);
    expect(view(tab).badgeEl.title).toMatch(/new\.zh\.md.*IMPORTED/);
    expect(view(tab).badgeEl.title).not.toMatch(/private|PREVIOUS/);
    expect(view(tab).renderBlocks).toHaveBeenCalledTimes(1);
  });

  it('mirrors a refresh only between windows of the same PDF, even for linked files sharing a path', async () => {
    const { ctl, attach, reader, view, files } = fixture();
    const pdf = attach('MAIN', 'paper.pdf', ['MD1'], true);
    const a = reader(pdf.id, 'tab');
    const twin = reader(pdf.id);
    const different = reader(attach('SUPP', 'supp.pdf', ['MD2'], true).id);
    const md = attach('MD1', 'paper.zh.md', [], true);
    attach('MD2', 'supp.zh.md', [], true).path = md.path;
    for (const r of [a, twin, different]) await ctl.openOrTranslateForReader(r, false);
    files.set(md.path, 'Updated');
    expect(await ctl.refreshTranslationForReader(a)).toBe(true);
    expect(view(twin).renderBlocks.mock.calls.at(-1)[0][0].translated).toBe('Updated');
    expect(view(twin).badgeEl.title).toContain('MAIN');
    expect(view(different).badgeEl.title).toMatch(/SUPP[\s\S]*MD2/);
    expect(view(different).renderBlocks).toHaveBeenCalledTimes(1);
  });

  it('does not copy directories, embedded line breaks or configured secrets into tooltips or logs', async () => {
    const { ctl, attach, reader, view, prefs } = fixture();
    prefs.set('extensions.zotero.zmt.localApiToken', 'CONFIGUREDSECRET');
    const tab = reader(attach('PDF', 'paper.pdf', ['MD'], true).id, 'tab');
    attach('MD', 'doc-\nCONFIGUREDSECRET.zh.md', [], true);
    expect(await ctl.refreshTranslationForReader(tab)).toBe(true);
    const panel = view(tab);
    expect(panel.badgeEl.title).toContain('doc-[redacted].zh.md');
    expect(panel.badgeEl.title).not.toMatch(/private|CONFIGUREDSECRET/);
    expect(panel.appendLog.mock.calls[0][1]).not.toMatch(/private|CONFIGUREDSECRET|\n/);
  });
});
