import { describe, expect, it, vi } from 'vitest';
import { ReadingNavigation } from '../src/readingNavigation';
import { MarkdownPanelView, renderMarkdownToHtml } from '../src/markdownPanelView';

class El extends EventTarget {
  nodeType = 1;
  childNodes: El[] = [];
  dataset: Record<string, string> = {};
  value = '';
  textContent = '';
  hidden = false;
  disabled = false;
  classes = new Set<string>();
  classList = {
    contains: (s: string) => this.classes.has(s),
    add: (s: string) => this.classes.add(s),
    remove: (s: string) => this.classes.delete(s),
    toggle: (s: string, on: boolean) => on ? this.classes.add(s) : this.classes.delete(s),
  };
  scrollIntoView = vi.fn();
  activeElement: El | null = this;
  getRootNode() { return this; }
  constructor(public tagName = 'span', ...children: El[]) {
    super();
    this.childNodes = children;
  }
  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): El[] {
    const cls = selector.split('.')[1].split('[')[0];
    return this.childNodes.flatMap(c => [...(c.classes.has(cls) ? [c] : []), ...c.querySelectorAll(selector)]);
  }
}

function text(s: string) {
  return Object.assign(new El('#text'), { nodeType: 3, textContent: s });
}
function block(id: string, ...children: El[]) {
  const node = new El('article', ...children, new El('button', text('P.18')));
  node.dataset.blockId = id;
  node.classes.add('zmt-block');
  return node;
}
function math(index: number, error = true) {
  const el = new El('span', text('duplicate MathML'), text('duplicate HTML'));
  el.dataset = { zmtMath: 'inline', zmtMathIndex: String(index), zmtTex: '\\alpha + x' };
  if (error) el.classes.add('zmt-math-has-error');
  return el;
}
function emit(node: El, type: string, props = {}) {
  const event = Object.assign(new Event(type, { cancelable: true }), props);
  node.dispatchEvent(event);
  return event.defaultPrevented;
}
function setup(...articles: El[]) {
  const ui = {
    searchPrev: new El('button'), searchNext: new El('button'), back: new El('button'),
    content: new El('main', ...articles), input: new El('input'), count: new El(),
    errors: new El(), errorCount: new El(), prev: new El('button'), next: new El('button'),
  };
  const capture = vi.fn(() => ({ id: 'original', scroll: 470, offset: -12 }));
  const restore = vi.fn();
  const nav = new ReadingNavigation(ui as unknown as ConstructorParameters<typeof ReadingNavigation>[0], {
    capture, restore,
  });
  nav.refresh();
  const search = (q: string) => {
    ui.input.value = q;
    emit(ui.input, 'input');
  };
  const key = (key = 'Enter', mods = {}) => emit(ui.input, 'keydown', { key, ...mods });
  return { ...ui, nav, search, key, capture, restore };
}

describe('search buttons and the reading position', () => {
  it('hides empty search controls, disables zero hits and allows a single hit to be revisited', () => {
    const a = block('a', text('apple'));
    const ui = setup(a);
    expect(ui.back.hidden).toBe(true);
    for (const b of [ui.searchPrev, ui.searchNext]) expect(b.hidden).toBe(true);
    ui.search('banana');
    for (const b of [ui.searchPrev, ui.searchNext]) {
      expect(b.hidden).toBe(false);
      expect(b.disabled).toBe(true);
      emit(b, 'click');
    }
    expect(ui.capture).not.toHaveBeenCalled();
    ui.search('apple');
    for (const b of [ui.searchPrev, ui.searchNext]) {
      expect(b.disabled).toBe(false);
      expect(emit(b, 'mousedown')).toBe(true);
      emit(b, 'click');
    }
    expect(a.scrollIntoView).toHaveBeenCalledTimes(3);
    ui.key('Escape');
    expect(ui.searchNext.hidden && ui.searchPrev.hidden).toBe(true);
    expect(ui.back.hidden).toBe(false);
    expect(ui.restore).not.toHaveBeenCalled();
  });

  it.each([3, 200])('shares a single cyclic index for keyboard and mouse with %i hits', n => {
    const rows = Array.from({ length: n }, (_, i) => block(String(i), text('量子 量子')));
    const ui = setup(...rows);
    ui.search('量子');
    emit(ui.searchNext, 'click');
    expect(ui.count.textContent).toBe('2 / ' + n);
    ui.key('Enter', { shiftKey: true });
    emit(ui.searchPrev, 'click');
    expect(ui.count.textContent).toBe(n + ' / ' + n);
    ui.key();
    expect(ui.count.textContent).toBe('1 / ' + n);
    expect(rows[0].scrollIntoView).toHaveBeenCalledTimes(3);
    expect(rows[1].scrollIntoView).toHaveBeenCalledOnce();
    expect(rows[n-1].scrollIntoView).toHaveBeenCalledOnce();
  });

  it('keeps the first position across typing, formula jumps, edits, refresh and return', () => {
    const first = math(0);
    const ui = setup(block('a', text('apple'), first), block('b', text('apple')));
    ui.search('ap');
    expect(ui.capture.mock.invocationCallOrder[0]).toBeLessThan(ui.content.childNodes[0].scrollIntoView.mock.invocationCallOrder[0]);
    ui.search('apple');
    emit(ui.next, 'click');
    ui.nav.refresh();
    ui.key();
    expect(ui.capture).toHaveBeenCalledOnce();
    expect(emit(ui.back, 'mousedown')).toBe(true);
    emit(ui.back, 'click');
    expect(ui.restore).toHaveBeenCalledWith({ id: 'original', scroll: 470, offset: -12 });
    expect(ui.input.value).toBe('apple');
    expect(ui.count.textContent).toBe('2 / 2');
    expect(ui.content.childNodes[1].classes.has('zmt-block-search-current')).toBe(true);
    expect(ui.back.hidden).toBe(true);
    emit(ui.back, 'click');
    ui.nav.refresh();
    expect(ui.restore).toHaveBeenCalledOnce();
    expect(ui.back.hidden).toBe(true);
    emit(ui.prev, 'click');
    expect(ui.capture).toHaveBeenCalledTimes(2);
  });

  it('recomputes disabled state on in-place changes without creating a return position', () => {
    const row = block('a', text('x'));
    const ui = setup(row);
    ui.search('y');
    for (const s of ['y', 'x', 'y']) {
      row.childNodes = [text(s)];
      ui.nav.refresh(row as unknown as HTMLElement);
      expect(ui.searchNext.disabled).toBe(s === 'x');
    }
    expect(ui.back.hidden).toBe(true);
    expect(ui.capture).not.toHaveBeenCalled();
    emit(ui.input, 'compositionstart');
    emit(ui.searchNext, 'click');
    expect(ui.capture).not.toHaveBeenCalled();
    emit(ui.input, 'compositionend');
    emit(ui.searchNext, 'click');
    expect(ui.capture).toHaveBeenCalledOnce();
  });

  it('isolates preview and document origins across consecutive preview frames', () => {
    const ui = setup(block('a', math(0)));
    emit(ui.next, 'click');
    ui.nav.beginPreview();
    expect(ui.back.hidden).toBe(true);
    ui.capture.mockReturnValue({ id: 'draft', offset: -5, scroll: 42 });
    emit(ui.next, 'click');
    ui.nav.beginPreview();
    expect(ui.back.hidden).toBe(false);
    emit(ui.back, 'click');
    expect(ui.restore.mock.lastCall?.[0].id).toBe('draft');
    emit(ui.next, 'click');
    ui.nav.endPreview();
    emit(ui.back, 'click');
    expect(ui.restore.mock.lastCall?.[0].id).toBe('original');
    ui.nav.beginPreview();
    emit(ui.next, 'click');
    ui.nav.endPreview();
    expect(ui.back.hidden).toBe(true);
  });

  it('drops origins when switching files, never shares them and detaches all controls', () => {
    const a = setup(block('a', text('q')));
    const b = setup(block('a', text('q')));
    a.search('q');
    expect(b.back.hidden).toBe(true);
    a.nav.beginPreview();
    a.nav.reset();
    a.nav.endPreview();
    expect(a.back.hidden).toBe(true);
    a.search('q');
    a.nav.destroy();
    emit(a.searchPrev, 'click');
    emit(a.searchNext, 'click');
    emit(a.back, 'click');
    expect(a.restore).not.toHaveBeenCalled();
    expect(a.capture).toHaveBeenCalledTimes(2);
    expect(emit(a.back, 'mousedown')).toBe(false);
  });

  it('resolves an anchor against current geometry and clamps lost positions to both edges', () => {
    const contentEl = { scrollTop: 400, clientHeight: 200, scrollHeight: 1200, getBoundingClientRect: () => ({top: 80}) };
    const view = Object.assign(Object.create(MarkdownPanelView.prototype), {
      contentEl, findBlockArticle: (id: string) => id === 'kept' ? { getBoundingClientRect: () => ({top: 178}) } : null,
    });
    view.restoreReadingPosition({ id: 'kept', scroll: 51, offset: -10 });
    expect(contentEl.scrollTop).toBe(508);
    for (const [saved, expected] of [[-5, 0], [560, 560], [1200, 1000]]) {
      view.restoreReadingPosition({ id: 'lost', scroll: saved, offset: 5 });
      expect(contentEl.scrollTop).toBe(expected);
    }
  });
});

describe('formula navigation', () => {
  it('only the three outer error wrappers get indices, including twins in one block', () => {
    const bad = '$\\badcommand$';
    const html = [bad, '$x$', bad + ' and ' + bad, '`' + bad + '`'].map(renderMarkdownToHtml).join('');
    expect(html.match(/zmt-math-has-error/g)).toHaveLength(3);
    expect(html.match(/data-zmt-math-index="1"/g)).toHaveLength(1);
  });

  it('does not jump on render, preserves selection on mouse down and cycles individual errors', () => {
    const a = math(0), b = math(0), c = math(1);
    const ui = setup(block('a', a), block('b', math(0, false)), block('c', b, c), block('d', text('code')));
    expect(ui.errors.hidden).toBe(false);
    expect(ui.errorCount.textContent).toContain('3');
    expect(a.scrollIntoView).not.toHaveBeenCalled();
    expect(emit(ui.next, 'mousedown')).toBe(true);
    for (const target of [a, b, c, a]) {
      emit(ui.next, 'click');
      expect(target.scrollIntoView).toHaveBeenCalled();
    }
    emit(ui.prev, 'click');
    expect(c.scrollIntoView).toHaveBeenCalledTimes(2);
    expect(ui.errorCount.textContent).toContain('3 / 3');
  });

  it('keeps the next error after a repair and its identity on undo, then hides at zero', () => {
    const ui = setup(block('a', math(0)), block('b', math(0), math(1)));
    emit(ui.prev, 'click');
    emit(ui.prev, 'click');
    const later = math(1);
    ui.content.childNodes[1] = block('b', math(0, false), later);
    ui.nav.refresh();
    expect(ui.errorCount.textContent).toContain('2 / 2');
    expect(later.scrollIntoView).not.toHaveBeenCalled();
    ui.content.childNodes[1] = block('b', math(0), math(1));
    ui.nav.refresh();
    expect(ui.errorCount.textContent).toContain('3 / 3');
    ui.content.childNodes = [];
    ui.nav.refresh();
    expect(ui.errors.hidden).toBe(true);
  });

  it('does not skip the successor on the first forward jump after repair', () => {
    const a = math(0), b = math(1), c = math(2);
    const ui = setup(block('a', a, b, c));
    emit(ui.next, 'click');
    ui.content.childNodes = [block('a', math(0, false), b, c)];
    ui.nav.refresh();
    emit(ui.next, 'click');
    expect(b.scrollIntoView).toHaveBeenCalledOnce();
    emit(ui.next, 'click');
    expect(c.scrollIntoView).toHaveBeenCalledOnce();
  });

  it('detaches controls and releases old targets on disposal', () => {
    const a = math(0);
    const ui = setup(block('a', a));
    ui.nav.destroy();
    emit(ui.next, 'click');
    expect(a.scrollIntoView).not.toHaveBeenCalled();
    expect(ui.key()).toBe(false);
  });
});

describe('search in the translation panel', () => {
  it('counts blocks, not occurrences, and moves both ways without replacing the DOM', () => {
    const rows = Array.from({ length: 6 }, (_, i) => block(String(i), text(i % 2 ? 'Spin spin' : 'other')));
    const ui = setup(...rows);
    ui.search(' sPiN ');
    expect(ui.count.textContent).toBe('1 / 3');
    expect(rows.filter(r => r.classes.has('zmt-block-search-hit'))).toHaveLength(3);
    expect(rows[1].classes.has('zmt-block-search-current')).toBe(true);
    expect(ui.key('Enter', { shiftKey: true })).toBe(true);
    expect(ui.count.textContent).toBe('3 / 3');
    expect(rows[5].scrollIntoView).toHaveBeenCalledOnce();
    expect(ui.key()).toBe(true);
    expect(ui.count.textContent).toBe('1 / 3');
    expect(ui.content.childNodes[1]).toBe(rows[1]);
    expect(ui.key('Escape')).toBe(true);
    expect(ui.input.value).toBe('');
    expect(ui.count.hidden).toBe(true);
    expect(rows.every(r => r.classes.size === 1)).toBe(true);
  });

  it('ignores chrome, pending labels and KaTeX internals, supports scripts, TeX and table cells', () => {
    const chip = new El('div', text('忙碌'));
    chip.classes.add('zmt-block-status');
    const pending = block('p', text('翻译中'));
    pending.classes.add('zmt-block-pending');
    const img = new El('button', text('加载外部图片'));
    img.classes.add('zmt-load-image');
    const ui = setup(block('a', text('H'), new El('sub', text('2')), text('O'), chip, img),
      block('b', math(0), new El('sup', text('上标')), new El('td', text('表格'))), pending);
    for (const q of ['P.18', '忙碌', '加载外部图片', 'duplicate', '翻译中', 'KaTeX']) {
      ui.search(q);
      expect(ui.count.textContent).toBe('0');
      ui.key();
    }
    for (const q of ['H2O', '\\alpha', '上标', '表格']) {
      ui.search(q);
      ui.key();
      expect(ui.count.textContent).toBe('1 / 1');
    }
  });

  it('can search rendered symbols and TeX without matching duplicated KaTeX text', () => {
    const formula = math(0, false);
    const html = new El('span', text('α'));
    html.textContent = 'α';
    html.classes.add('katex-html');
    formula.childNodes.push(html);
    const ui = setup(block('a', formula));
    for (const q of ['α', '\\alpha']) {
      ui.search(q);
      expect(ui.count.textContent).toBe('1 / 1');
    }
    ui.search('αα');
    expect(ui.count.textContent).toBe('0');
  });

  it('respects IME, focus and shortcut ownership', () => {
    const ui = setup(block('a', text('中文')), block('b', text('中文')));
    ui.search('中文');
    emit(ui.input, 'compositionstart');
    expect(ui.key()).toBe(false);
    expect(ui.key('Escape')).toBe(false);
    emit(ui.input, 'compositionend');
    for (const mods of [{ isComposing: true }, { keyCode: 229 }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      expect(ui.key('Enter', mods)).toBe(false);
    }
    expect(ui.key('c', { ctrlKey: true })).toBe(false);
    expect(ui.key('c', { ctrlKey: true, shiftKey: true })).toBe(false);
    ui.input.activeElement = null;
    expect(ui.key()).toBe(false);
    expect(ui.count.textContent).toBe('1 / 2');
  });

  it('keeps the same ID after reordering and chooses a neighbor without background scrolling', () => {
    const ui = setup(...['a','b','c'].map(id => block(id, text('词'))));
    ui.search('词');
    ui.key();
    const rows = ['b','a','c'].map(id => block(id, text('词')));
    ui.content.childNodes = rows;
    ui.nav.refresh();
    expect(ui.count.textContent).toBe('1 / 3');
    rows[0].childNodes = [text('改')];
    ui.nav.refresh(rows[0] as unknown as HTMLElement);
    expect(rows[1].classes.has('zmt-block-search-current')).toBe(true);
    expect(rows.every(r => r.scrollIntoView.mock.calls.length === 0)).toBe(true);
    ui.nav.reset();
    ui.nav.refresh();
    expect(ui.input.value).toBe('');
    expect(ui.count.hidden).toBe(true);
  });

  it('does not carry a provisional repair over from a partial preview', () => {
    const first = math(0);
    const ui = setup(block('a', first), block('b', math(0)));
    const saved = ui.content.childNodes;
    emit(ui.prev, 'click');
    ui.nav.beginPreview();
    ui.content.childNodes = [block('a', math(0))];
    ui.nav.refresh();
    ui.content.childNodes = saved;
    ui.nav.endPreview();
    emit(ui.next, 'click');
    expect(first.scrollIntoView).toHaveBeenCalledOnce();
  });

  it('lets an explicit jump inside a preview override the saved cursor', () => {
    const ui = setup(...['a','b','c'].map(id => block(id, text('match'))));
    ui.search('match');
    ui.nav.beginPreview();
    ui.key();
    ui.nav.endPreview();
    expect(ui.count.textContent).toBe('2 / 3');
  });

  it('clears the previous query and all classes when resetting a panel', () => {
    const a = block('a', text('match'));
    const ui = setup(a);
    ui.search('match');
    ui.nav.reset();
    expect(a.classes.has('zmt-block-search-hit')).toBe(false);
    expect(a.classes.has('zmt-block-search-current')).toBe(false);
    expect(ui.input.value).toBe('');
  });

  it('restores both cursors after a temporary preview, with independent windows', () => {
    const ui = setup(block('a', text('X'), math(0)), block('b', text('X'), math(0)));
    const other = setup(block('a', text('X'), math(0)));
    ui.search('X');
    ui.key();
    emit(ui.prev, 'click');
    const saved = ui.content.childNodes;
    ui.nav.beginPreview();
    ui.content.childNodes = [block('tmp', text('test'))];
    ui.nav.refresh();
    ui.nav.beginPreview();
    ui.content.childNodes = saved;
    ui.nav.endPreview();
    expect(ui.count.textContent).toBe('2 / 2');
    expect(ui.errorCount.textContent).toContain('2 / 2');
    expect(other.input.value).toBe('');
    expect(other.count.hidden).toBe(true);
  });
});
