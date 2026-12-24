interface NavigationControls {
  content: HTMLElement;
  input: HTMLInputElement;
  count: HTMLElement;
  searchPrev: HTMLButtonElement;
  searchNext: HTMLButtonElement;
  back: HTMLButtonElement;
  errors: HTMLElement;
  errorCount: HTMLElement;
  prev: HTMLButtonElement;
  next: HTMLButtonElement;
}

export interface ReadingPosition {
  id: string;
  offset: number;
  scroll: number;
}

interface ReadingViewport {
  capture(): ReadingPosition | undefined;
  restore(position: ReadingPosition): void;
}

interface Position {
  id: string;
  row: number;
  math?: number;
}

interface CursorState {
  error?: Position;
  hit?: Position;
  pendingError: boolean;
}

interface Target extends Position {
  node: HTMLElement;
}

function bookmark(target?: Target): Position | undefined {
  if (target) return { id: target.id, row: target.row, math: target.math };
}

// Keep the source and visual forms separate, so a search can find either
// "\alpha" or "α" without combining MathML and HTML into a bogus match.
function searchText(article: HTMLElement): string {
  let source = '';
  let visible = '';
  function add(text: string, display = text) {
    source += text;
    visible += display;
  }
  function walk(node: Node) {
    if (node.nodeType === 3) return add(node.textContent ?? '');
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    if (tag === 'button' || el.classList.contains('zmt-block-status') || el.classList.contains('zmt-load-image')) return;
    if (el.dataset.zmtMath) {
      const tex = el.dataset.zmtTex ?? '';
      const rendered = el.querySelector('.katex-html')?.textContent?.replace(/[\u200b\u2061]/g, '');
      return add(tex, rendered || tex);
    }
    for (const child of el.childNodes) walk(child);
    if (tag === 'td' || tag === 'th' || tag === 'br' || tag === 'p' || tag === 'li') add(' ');
  }
  walk(article);
  return normalize(source === visible ? source : source + '\0' + visible);
}

function normalize(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

// A refresh may replace every node. Match the stable block ID first, then
// the formula ordinal. If it disappeared, prefer the following neighbor.
function locate(list: Target[], pos: Position | undefined, rows: Map<string, number>): number {
  if (!pos || !list.length) return -1;
  const row = rows.get(pos.id);
  const index = list.findIndex(t => {
    if (row === undefined) return t.row >= pos.row;
    if (t.row !== row) return t.row > row;
    return (t.math ?? 0) >= (pos.math ?? 0);
  });
  if (index >= 0) return index;
  return pos.math === undefined ? list.length - 1 : 0;
}

export class ReadingNavigation {
  private articles: HTMLElement[] = [];
  private readonly textCache = new WeakMap<HTMLElement, string>();
  private errors: Target[] = [];
  private hits: Target[] = [];
  private error = -1;
  private hit = -1;
  private composing = false;
  private pendingError = false;
  private origin?: ReadingPosition;
  private preview?: { cursors?: CursorState; origin?: ReadingPosition };
  private readonly cleanup: Array<() => void> = [];

  constructor(private readonly ui: NavigationControls, viewport: ReadingViewport) {
    const { input, prev, next, searchPrev, searchNext, back } = ui;
    back.hidden = true;
    const listen = <K extends keyof HTMLElementEventMap>(
      node: HTMLElement, type: K, handler: (event: HTMLElementEventMap[K]) => void
    ) => {
      node.addEventListener(type, handler);
      this.cleanup.push(() => node.removeEventListener(type, handler));
    };
    const jump = (node: HTMLElement) => {
      if (!this.origin) this.setOrigin(viewport.capture());
      node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      if (this.preview) this.preview.cursors = undefined;
    };
    const stepHit = (delta: number) => {
      const n = this.hits.length;
      if (!n || this.composing) return;
      this.selectHit((this.hit + delta + n) % n);
      jump(this.hits[this.hit].node);
    };

    // Keep the text range and input focus on mouse down. Native buttons still
    // support keyboard focus and activation without document-level listeners.
    for (const button of [prev, next, searchPrev, searchNext, back]) {
      listen(button, 'mousedown', e => e.preventDefault());
    }
    listen(searchPrev, 'click', () => stepHit(-1));
    listen(searchNext, 'click', () => stepHit(1));
    listen(back, 'click', () => {
      const origin = this.origin;
      if (!origin) return;
      // Hide the button first so the scroll range reflects the final header height.
      this.setOrigin(undefined);
      viewport.restore(origin);
    });

    for (const button of [prev, next]) {
      listen(button, 'click', () => {
        const n = this.errors.length;
        if (!n) return;
        this.errors[this.error]?.node.classList.remove('zmt-math-target');
        // After repair the successor is selected but has not yet been visited.
        if (button === prev) this.error = (this.error <= 0 ? n : this.error) - 1;
        else if (!this.pendingError) this.error = (this.error + 1) % n;
        this.pendingError = false;
        const target = this.errors[this.error].node;
        this.showErrorCount();
        jump(target);
        void target.offsetWidth;
        target.classList.add('zmt-math-target');
      });
    }

    listen(input, 'compositionstart', () => { this.composing = true; });
    listen(input, 'compositionend', () => {
      this.composing = false;
      this.search();
    });
    listen(input, 'blur', () => { this.composing = false; });
    listen(input, 'input', e => {
      if (this.composing || (e as InputEvent).isComposing) return;
      this.search();
      if (this.hit >= 0) jump(this.hits[this.hit].node);
    });
    listen(input, 'keydown', e => {
      if (e.defaultPrevented || this.composing || e.isComposing || e.keyCode === 229
        || e.ctrlKey || e.metaKey || e.altKey || !input.value
        || (input.getRootNode() as ShadowRoot).activeElement !== input) return;
      if (e.key !== 'Enter' && (e.key !== 'Escape' || e.shiftKey)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        input.value = '';
        this.search();
      } else stepHit(e.shiftKey ? -1 : 1);
    });
  }

  private setOrigin(position?: ReadingPosition): void {
    this.origin = position;
    this.ui.back.hidden = !position;
  }

  private showErrorCount(): void {
    const n = this.errors.length;
    this.ui.errors.hidden = !n;
    this.ui.errorCount.textContent = this.error < 0 ? `共 ${n} 处` : `第 ${this.error + 1} / ${n} 处`;
  }

  private selectHit(index: number): void {
    this.hits[this.hit]?.node.classList.remove('zmt-block-search-current');
    this.hit = index;
    this.hits[index]?.node.classList.add('zmt-block-search-current');
    this.ui.count.hidden = !this.ui.input.value.trim();
    for (const button of [this.ui.searchPrev, this.ui.searchNext]) {
      button.hidden = this.ui.count.hidden;
      button.disabled = !this.hits.length;
    }
    this.ui.count.textContent = index < 0 ? '0' : `${index + 1} / ${this.hits.length}`;
  }

  private matches(article: HTMLElement, query: string): boolean {
    if (article.classList.contains('zmt-block-pending')) return false;
    let text = this.textCache.get(article);
    if (text === undefined) {
      text = searchText(article);
      this.textCache.set(article, text);
    }
    return text.includes(query);
  }

  private search(previous?: Position, rows?: Map<string, number>): void {
    const query = normalize(this.ui.input.value);
    this.hits[this.hit]?.node.classList.remove('zmt-block-search-current');
    this.hit = -1;
    if (!query) {
      for (const hit of this.hits) hit.node.classList.remove('zmt-block-search-hit');
      this.hits = [];
      this.selectHit(-1);
      return;
    }
    this.hits = [];
    this.articles.forEach((node, row) => {
      const match = this.matches(node, query);
      node.classList.toggle('zmt-block-search-hit', match);
      if (match) this.hits.push({ id: node.dataset.blockId!, row, node });
    });
    this.selectHit(previous && rows ? locate(this.hits, previous, rows) : this.hits.length ? 0 : -1);
  }

  private cursors(): CursorState {
    return {
      error: bookmark(this.errors[this.error]),
      hit: bookmark(this.hits[this.hit]),
      pendingError: this.pendingError,
    };
  }

  public beginPreview(): void {
    if (this.preview) return;
    this.preview = { cursors: this.cursors(), origin: this.origin };
    this.setOrigin(undefined);
  }

  public endPreview(): void {
    if (this.preview) this.setOrigin(this.preview.origin);
    this.reindex(this.preview?.cursors);
    this.preview = undefined;
  }

  public refresh(changed?: HTMLElement): void {
    // Full renders always create new articles. Only updateBlock reuses one.
    if (changed) this.textCache.delete(changed);
    this.reindex();
  }

  private reindex(previous = this.cursors()): void {
    this.errors[this.error]?.node.classList.remove('zmt-math-target');
    this.errors = [];
    const rows = new Map<string, number>();
    this.articles = Array.from(this.ui.content.querySelectorAll<HTMLElement>('.zmt-block'));
    this.articles.forEach((article, row) => {
      const id = article.dataset.blockId!;
      rows.set(id, row);
      for (const node of article.querySelectorAll<HTMLElement>('.zmt-math-has-error[data-zmt-math-index]')) {
        this.errors.push({ id, row, math: Number(node.dataset.zmtMathIndex), node });
      }
    });
    this.error = locate(this.errors, previous.error, rows);
    const current = this.errors[this.error];
    this.pendingError = !!current && (previous.pendingError ||
      current.id !== previous.error?.id || current.math !== previous.error?.math);
    this.showErrorCount();
    this.search(previous.hit, rows);
  }

  public reset(): void {
    this.preview = undefined;
    this.setOrigin(undefined);
    this.ui.input.value = '';
    this.composing = false;
    this.errors[this.error]?.node.classList.remove('zmt-math-target');
    this.articles = [];
    this.errors = [];
    this.error = -1;
    this.pendingError = false;
    this.showErrorCount();
    this.search();
  }

  public destroy(): void {
    for (const remove of this.cleanup) remove();
    this.cleanup.length = 0;
    this.reset();
  }
}
