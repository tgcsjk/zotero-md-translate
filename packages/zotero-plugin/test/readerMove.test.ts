import { afterEach, expect, it, vi } from 'vitest';
import { ReaderController } from '../src/readerController';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture() {
  const source = new EventTarget();
  const target = new EventTarget();
  const pdfDoc = new EventTarget();
  const frame = (window: EventTarget) => Object.assign(new EventTarget(), {
    ownerDocument: { defaultView: window },
    contentWindow: { document: pdfDoc },
  });
  const reader = { tabID: 'a', itemID: 2, _iframe: frame(source), navigate: vi.fn() };
  const readers = [reader];
  const open = vi.fn(async () => reader);
  const registerMenu = vi.fn((_config: any) => 'registered');
  let observer: { notify(event: string, type: string, ids: string[]): void };
  vi.stubGlobal('Zotero', {
    Notifier: { registerObserver: (value: typeof observer) => { observer = value; } },
    MenuManager: { registerMenu },
    Reader: {
      open, registerEventListener: vi.fn(),
      getByTabID: (id: string) => readers.find(r => r.tabID === id),
    },
  });
  const ctl: any = new ReaderController('test', '', vi.fn());
  ctl.register();
  const notify = (event: string, id: string) => observer.notify(event, 'tab', [id]);
  notify('select', 'a');
  const context = ctl.readerContext(reader);
  const cancelled = vi.fn();
  const blockCancelled = vi.fn();
  const removeToolbar = vi.fn();
  const panel = ctl.splitManager;
  panel.isOpen = vi.fn(() => true);
  panel.open = vi.fn();
  panel.close = vi.fn();
  ctl.activeJobs.set('a', { abort: cancelled });
  ctl.blockJobs.set('a:b1', { abort: blockCancelled });
  ctl.undoSnapshots.set('a:b2', { previousTranslated: 'before' });
  ctl.docsByTab.set('a', { itemID: 2 });
  ctl.toolbarMenuCleanups.set('a', removeToolbar);
  return { ctl, source, target, frame, reader, readers, context, notify, open, registerMenu,
    cancelled, blockCancelled, removeToolbar, panel };
}

it.each(['select', 'close', 'unload'])('keeps a live reader through a move when %s arrives first', first => {
  const { ctl, source, target, frame, reader, context, notify, panel,
    cancelled, blockCancelled, removeToolbar } = fixture();
  const stillCurrent = ctl.beginLoad(reader);
  const removeSource = vi.spyOn(source, 'removeEventListener');
  const addTarget = vi.spyOn(target, 'addEventListener');
  const dropFrame = vi.spyOn(reader._iframe, 'removeEventListener');
  ctl.watchAgentOutput(reader, { outputPath: 'candidate', sidecarPath: '' }, 0);

  // 11 swaps the outer browser and tab, but retains the Reader and inner document.
  reader.tabID = 'b';
  reader._iframe = frame(target);
  if (first === 'unload') source.dispatchEvent(new Event('unload'));
  if (first === 'close') notify('close', 'a');
  notify('select', 'b');
  notify('close', 'a');
  ctl.disposeWindow(source);

  expect(ctl.readerContext(reader)).toBe(context);
  expect(ctl.findReader('a')).toBe(context);
  expect(ctl.readers.get('a')).toMatchObject({ hostTabID: 'b', owner: target });
  expect(stillCurrent()).toBe(true);
  expect(ctl.currentDocument('a')?.itemID).toBe(2);
  expect(ctl.undoSnapshots.has('a:b2')).toBe(true);
  expect(panel.open).toHaveBeenCalledExactlyOnceWith(context);
  expect(panel.close).not.toHaveBeenCalled();
  expect(cancelled).not.toHaveBeenCalled();
  expect(blockCancelled).not.toHaveBeenCalled();
  expect(removeToolbar).not.toHaveBeenCalled();
  expect(dropFrame).toHaveBeenCalledWith('load', expect.any(Function));
  const focus = addTarget.mock.calls.filter(([kind]) => kind === 'focus');
  expect(focus).toHaveLength(1);
  expect(removeSource).toHaveBeenCalledWith('focus', focus[0][1]);

  const removeTarget = vi.spyOn(target, 'removeEventListener');
  notify('close', 'b');
  target.dispatchEvent(new Event('unload'));
  expect(removeTarget).toHaveBeenCalledWith('focus', focus[0][1]);
  expect(stillCurrent()).toBe(false);
  expect(cancelled).toHaveBeenCalledTimes(1);
  expect(blockCancelled).toHaveBeenCalledTimes(1);
  expect(removeToolbar).toHaveBeenCalledTimes(1);
  expect(panel.close).toHaveBeenCalledExactlyOnceWith('a');
  expect(ctl.readers.size + ctl.docsByTab.size + ctl.undoSnapshots.size + ctl.agentWatchers.size).toBe(0);
});

it('isolates a second reader of the same PDF even when it reuses the pre-move tab ID', () => {
  const { ctl, reader, readers, notify, source, target, frame, cancelled } = fixture();
  reader.tabID = 'b';
  reader._iframe = frame(target);
  notify('select', 'b');
  notify('close', 'a');
  const twin = { ...reader, tabID: 'a', _iframe: frame(source) };
  readers.push(twin);
  notify('select', 'a');
  const { tabID } = ctl.readerContext(twin);
  expect(tabID).not.toBe('a');
  expect(ctl.findReader(tabID).host).toBe(twin);
  expect(ctl.currentDocument(tabID)).toBeUndefined();
  notify('close', 'a');
  expect(cancelled).not.toHaveBeenCalled();
  expect(ctl.findReader('a').host).toBe(reader);
  expect(ctl.readers.size).toBe(1);
});

it('drops pending edits instead of migrating them when the PDF identity changes', () => {
  const { ctl, reader, target, frame, notify, cancelled, blockCancelled } = fixture();
  reader.itemID = 3;
  reader.tabID = 'b';
  reader._iframe = frame(target);
  notify('select', 'b');
  notify('close', 'a');
  expect(cancelled).toHaveBeenCalledTimes(1);
  expect(blockCancelled).toHaveBeenCalledTimes(1);
  expect(ctl.docsByTab.size + ctl.undoSnapshots.size).toBe(0);
});

it('recopies an existing Agent prompt in the new owner window after a move', async () => {
  const { ctl, reader, frame, context, target, notify } = fixture();
  const writeText = vi.fn();
  Object.assign(target, {
    document: { defaultView: target },
    navigator: { clipboard: { writeText } },
  });
  ctl.prompts.set('a', { itemID: reader.itemID, prompt: 'private prompt', info: {} });
  reader.tabID = 'b';
  reader._iframe = frame(target);
  notify('select', 'b');
  notify('close', 'a');
  await ctl.recopyAgentPrompt(context);
  expect(writeText).toHaveBeenCalledExactlyOnceWith('private prompt');
});

it('labels the library command and opens the supplied item in the invoking window only', async () => {
  const { ctl, reader, registerMenu, target, open } = fixture();
  const menu = registerMenu.mock.calls[0][0].menus[0];
  const item = { id: reader.itemID, isPDFAttachment: () => true };
  const menuElem = { setAttribute: vi.fn(), ownerDocument: { defaultView: target } };
  const context = { menuElem, items: [item], setVisible: vi.fn() };
  ctl.openOrTranslateForReader = vi.fn();
  menu.onShowing({}, context);
  expect(menuElem.setAttribute).toHaveBeenCalledWith('label', expect.stringContaining('MD 译文'));
  await menu.onCommand({}, context);
  expect(open).toHaveBeenCalledExactlyOnceWith(item.id, undefined, { window: target });
  expect(ctl.openOrTranslateForReader).toHaveBeenCalledExactlyOnceWith(reader, false);
  await menu.onCommand({}, { ...context, items: [] });
  expect(open).toHaveBeenCalledTimes(1);
});
