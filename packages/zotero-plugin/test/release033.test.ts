import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalServer } from '../src/localServer';
import { MarkdownPanelView } from '../src/markdownPanelView';
import { ReaderController } from '../src/readerController';
import { getPluginConfig, PREF_PREFIX, safeDiagnostic } from '../src/prefs';
import { loadAndBind } from '../src/prefsPane';

afterEach(() => vi.unstubAllGlobals());

function setupPrefs() {
  const store: Record<string, unknown> = { llmApiKey: 'FIRST-SECRET', llmProvider: 'openai' };
  vi.stubGlobal('Zotero', {
    Prefs: {
      get: (key: string) => store[key.slice(PREF_PREFIX.length)],
      set: (key: string, value: unknown) => { store[key.slice(PREF_PREFIX.length)] = value; },
    },
  });
  const control = (key: string) => {
    const listeners = new Map<string, () => void>();
    return { tagName: 'input', value: '', getAttribute: () => key, addEventListener: (k: string, cb: () => void) => listeners.set(k, cb),
      emit: (name: string) => listeners.get(name)?.() };
  };
  const url = control('llmBaseUrl'), key = control('llmApiKey'), model = control('llmModel'), provider = control('llmProvider');
  const elements: Record<string, unknown> = {
    'zmt-llm-base-url': url, 'zmt-llm-api-key': key, 'zmt-llm-model': model, 'zmt-llm-provider': provider,
    'zmt-prefs-root': { dataset: {}, querySelectorAll: () => [url,key,model,provider] },
  };
  const init = () => loadAndBind({ getElementById: (name: string) => elements[name] } as Document);
  init();
  return { store, url, key, provider, init };
}

describe('credentials', () => {
  it('keeps drafts separate, restores only matching origins and handles intentionally blank URLs', () => {
    const { store, url, key } = setupPrefs();
    url.value = 'https://api.openai.com/v2'; url.emit('change');
    expect(key.value).toBe('FIRST-SECRET');
    url.value = 'https://other'; url.emit('input'); // input has no persistence side effect
    expect(store.llmBaseUrl).toBe('https://api.openai.com/v2');
    url.value = 'https://api.openai.com:8080/v1'; url.emit('blur');
    expect(key.value).toBe('');
    expect(getPluginConfig().llmApiKey).toBe('');
    url.value = 'https://api.openai.com/v1'; url.emit('change');
    expect(key.value).toBe('FIRST-SECRET');
    url.value = ''; url.emit('blur');
    expect(getPluginConfig().llmBaseUrl).toBe('');
    expect(getPluginConfig().llmApiKey).toBe('');
    expect(safeDiagnostic('FIRST-SECRET')).not.toContain('FIRST-SECRET');
  });
  it('does not use a stale provider closure after reinitialization in the same DOM', () => {
    const { store, provider, init } = setupPrefs();
    Object.assign(store, { llmBaseUrl: 'https://api.deepseek.com', llmProvider: 'deepseek', llmApiKey: 'SECOND-SECRET' });
    init();
    provider.value = 'ollama'; provider.emit('change');
    const profiles = JSON.parse(String(store.llmProviderProfiles));
    expect(profiles.openai.apiKey).toBe('FIRST-SECRET');
    expect(profiles.deepseek.apiKey).toBe('SECOND-SECRET');
    expect(safeDiagnostic('FIRST-SECRET SECOND-SECRET')).not.toContain('SECRET');
  });
});

function setupApi() {
  const endpoints: Record<string, any> = {};
  const pdf = { id: 21, key: 'PDF21', isPDFAttachment: () => true, getFilePathAsync: async () => 'test.pdf' };
  const reader = { tabID: 'a', itemID: 21 };
  const runTranslationForReader = vi.fn(async () => ({ filePath: 'test.zh.md', blockCount: 2 }));
  const read = vi.fn(async () => new Uint8Array([1]));
  const create = vi.fn();
  vi.stubGlobal('Zotero', {
    Server: { Endpoints: endpoints }, Prefs: { get: (name: string) => name.endsWith('parserProvider') ? 'pdfjs' : undefined },
    Reader: { _readers: [reader], getByTabID: (id: string) => id === reader.tabID ? reader : undefined, open: async () => reader },
    Libraries: { userLibraryID: 1 }, Items: { getAsync: async () => pdf },
    Search: class { addCondition() {} async search() { return []; } },
    getMainWindow: () => ({ Zotero_Tabs: { selectedID: reader.tabID }, confirm: () => true }),
    Attachments: { importFromFile: create },
  });
  vi.stubGlobal('IOUtils', { read, exists: async () => true });
  new LocalServer({ runTranslationForReader } as unknown as ReaderController, 'test').register();
  const post = (name: string, data: unknown) => new endpoints['/zmt/' + name]().init({ method: 'POST', data });
  return { post, endpoints, read, create, runTranslationForReader };
}

describe('local API', () => {
  it('refuses non-boolean flags before invoking translation; keeps valid false semantics', async () => {
    const { post, runTranslationForReader } = setupApi();
    for (const name of ['force','replaceExisting','createIfMissing','openSplitView','refreshParse']) {
      expect((await post('translate', { [name]: 'false' }))[0]).toBe(400);
    }
    expect(runTranslationForReader).not.toHaveBeenCalled();
    expect((await post('translate', { force: false }))[0]).toBe(200);
    expect(runTranslationForReader).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ forceRetranslate: false }));
  });
  it('rejects unregistered GET paths, non-PDF POST paths and bad file headers', async () => {
    const { endpoints, post, read } = setupApi();
    const request = new endpoints['/zmt/extract']();
    expect((await request.init({ method: 'GET', query: { parser: 'mineru', pdfPath: 'foreign.pdf' } }))[0]).toBe(404);
    expect((await post('extract', { parser: 'mineru', pdfPath: 'notpdf.txt' }))[0]).toBe(400);
    expect(read).not.toHaveBeenCalled();
    expect((await post('extract', { parser: 'mineru', pdfPath: 'bad.pdf' }))[0]).toBe(400);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('validates import before any attachment creation', async () => {
    const { post, create, read } = setupApi();
    const b = { id: 'b0', page: 1, src: 'Source', type: 'text', translated: '译文' };
    for (const blocks of [[b,b],[{ ...b, page: -1 }],[{ ...b, bbox: [100,0,1,2] }],[{ ...b, translated: '' }], [null]]) {
      expect((await post('import', { pdfPath: 'x.pdf', createIfMissing: true, blocks }))[0]).toBe(400);
    }
    expect(create).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});

describe('reader operations', () => {
  it('recopies the exact prompt without parsing, watching or regenerating and retries only the failed operation', async () => {
    const writeText = vi.fn(async () => undefined);
    const launchFile = vi.fn(() => { throw Error('test'); });
    const reader = { itemID: 1, tabID: 'a' };
    vi.stubGlobal('Zotero', { launchFile, getMainWindow: () => ({ document: { defaultView: { navigator: { clipboard: { writeText } } } } }) });
    const controller = new ReaderController('test','',vi.fn()) as any;
    const panel = controller.splitManager;
    const callbacks = panel.callbacks;
    const retry = vi.spyOn(panel, 'showError');
    const translate = vi.spyOn(controller, 'runTranslationForReader');
    const generate = vi.spyOn(controller, 'prepareAndCopyAgentPrompt');
    controller.docsByTab.set('a', { filePath: 'a.md' });
    controller.prompts.set('a', { itemID: 1, prompt: 'original prompt', info: {} });
    await controller.recopyAgentPrompt(reader);
    expect(writeText).toHaveBeenCalledWith('original prompt');
    expect(generate).not.toHaveBeenCalled();
    callbacks.onOpenFile('a');
    const action = retry.mock.calls[0][4] as { run: () => void };
    action.run();
    expect(launchFile).toHaveBeenCalledTimes(2);
    expect(translate).not.toHaveBeenCalled();
    controller.resetDocument('a');
    await controller.recopyAgentPrompt(reader);
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it('preserves the visible block offset after partial preview and resets on document changes', () => {
    const old = { dataset: { blockId: 'b2' }, getBoundingClientRect: () => ({ top: 80, bottom: 180 }) };
    const view = Object.assign(Object.create(MarkdownPanelView.prototype), {
      displayedPath: 'a.md', contentEl: { scrollTop: 200, getBoundingClientRect: () => ({ top: 100 }), querySelectorAll: () => [old] },
      setMetaBadge: vi.fn(), errorCardEl: {}, openFileBtn: {}, renderBlocks: vi.fn(),
      findBlockArticle: (id: string) => id === 'b2' ? { getBoundingClientRect: () => ({ top: 180 }) } : undefined,
    });
    view.showPartialBlocks([]);
    old.dataset.blockId = 'b5';
    view.showDocument({ blocks: [], meta: {} }, { filePath: 'a.md' });
    expect(view.contentEl.scrollTop).toBe(300);
    view.showDocument({ blocks: [], meta: {} }, { filePath: 'b.md' });
    expect(view.contentEl.scrollTop).toBe(0);
  });
});
