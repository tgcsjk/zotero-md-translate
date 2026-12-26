import { describe, expect, it, vi } from 'vitest';
import { MarkdownPanelView, renderMarkdownToHtml } from '../src/markdownPanelView';
import {
  extractSelectionFormats,
  latexToPlainText,
  normalizeMathSelectionRange,
  serializeFragmentNode,
} from '../src/selectionCopy';

// --- Lightweight HTML -> DOM implementation for pure-Node Vitest testing ---

interface MiniNode {
  nodeType: number;
  parentNode: MiniElement | null;
  childNodes: MiniNode[];
  ownerDocument: MiniDoc;
  textContent: string;
  cloneNode(deep?: boolean): MiniNode;
}

class MiniText implements MiniNode {
  public readonly nodeType = 3;
  public parentNode: MiniElement | null = null;
  public readonly childNodes: MiniNode[] = [];
  constructor(public ownerDocument: MiniDoc, public data: string) {}
  get textContent() {
    return this.data;
  }
  set textContent(v: string) {
    this.data = v;
  }
  cloneNode(): MiniText {
    return new MiniText(this.ownerDocument, this.data);
  }
}

class MiniElement implements MiniNode {
  public readonly nodeType: number = 1;
  public parentNode: MiniElement | null = null;
  public readonly childNodes: MiniNode[] = [];
  public readonly attrs = new Map<string, string>();
  constructor(public ownerDocument: MiniDoc, public tagName: string) {}
  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name.toLowerCase(), value);
  }
  get classList() {
    return {
      contains: (cls: string) => (this.getAttribute('class') || '').split(/\s+/).includes(cls),
    };
  }
  get dataset(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.attrs.entries()) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
        out[camel] = v;
      }
    }
    return out;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.childNodes.length = 0;
    if (v) this.appendChild(new MiniText(this.ownerDocument, v));
  }
  appendChild(child: MiniNode): MiniNode {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  contains(other: MiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  querySelectorAll(selector: string): MiniElement[] {
    const results: MiniElement[] = [];
    const wantClass = selector.startsWith('.') ? selector.slice(1) : '';
    const walk = (node: MiniElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (wantClass ? child.classList.contains(wantClass) : child.tagName.toLowerCase() === selector.toLowerCase()) {
            results.push(child);
          }
          walk(child);
        }
      }
    };
    walk(this);
    return results;
  }
  cloneNode(deep = false): MiniElement {
    const copy = new MiniElement(this.ownerDocument, this.tagName);
    for (const [k, v] of this.attrs.entries()) copy.setAttribute(k, v);
    if (deep) {
      for (const c of this.childNodes) copy.appendChild(c.cloneNode(true));
    }
    return copy;
  }
}

class MiniFragment extends MiniElement {
  public override readonly nodeType: number = 11;
  constructor(ownerDocument: MiniDoc) {
    super(ownerDocument, '#fragment');
  }
}

function comparePoints(aContainer: MiniNode, aOffset: number, bContainer: MiniNode, bOffset: number): number {
  const pathOf = (node: MiniNode, offset: number): Array<{ node: MiniNode; index: number }> => {
    const path: Array<{ node: MiniNode; index: number }> = [];
    if (node instanceof MiniText) {
      let cur: MiniNode = node;
      let idx = offset;
      while (cur.parentNode) {
        const parentIdx = cur.parentNode.childNodes.indexOf(cur);
        path.push({ node: cur, index: idx });
        idx = parentIdx;
        cur = cur.parentNode;
      }
      path.push({ node: cur, index: idx });
      return path.reverse();
    }
    let cur: MiniNode = node;
    let idx = offset;
    path.push({ node: cur, index: idx });
    while (cur.parentNode) {
      idx = cur.parentNode.childNodes.indexOf(cur);
      cur = cur.parentNode;
      path.push({ node: cur, index: idx });
    }
    return path.reverse();
  };
  const pa = pathOf(aContainer, aOffset);
  const pb = pathOf(bContainer, bOffset);
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i].index !== pb[i].index) return pa[i].index < pb[i].index ? -1 : 1;
  }
  if (pa.length !== pb.length) {
    // Same node prefix
    if (aContainer === bContainer) return aOffset < bOffset ? -1 : aOffset > bOffset ? 1 : 0;
    return pa.length < pb.length ? -1 : 1;
  }
  return 0;
}

class MiniRange {
  public startContainer: MiniNode;
  public startOffset = 0;
  public endContainer: MiniNode;
  public endOffset = 0;
  constructor(private readonly doc: MiniDoc) {
    this.startContainer = doc.root;
    this.endContainer = doc.root;
  }
  get collapsed(): boolean {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
  }
  setStart(node: MiniNode, offset: number): void {
    this.startContainer = node;
    this.startOffset = offset;
  }
  setEnd(node: MiniNode, offset: number): void {
    this.endContainer = node;
    this.endOffset = offset;
  }
  setStartBefore(node: MiniNode): void {
    if (!node.parentNode) return;
    this.setStart(node.parentNode, node.parentNode.childNodes.indexOf(node));
  }
  setEndAfter(node: MiniNode): void {
    if (!node.parentNode) return;
    this.setEnd(node.parentNode, node.parentNode.childNodes.indexOf(node) + 1);
  }
  selectNodeContents(node: MiniNode): void {
    this.startContainer = node;
    this.startOffset = 0;
    this.endContainer = node;
    this.endOffset = node instanceof MiniText ? node.data.length : node.childNodes.length;
  }
  cloneRange(): MiniRange {
    const r = new MiniRange(this.doc);
    r.startContainer = this.startContainer;
    r.startOffset = this.startOffset;
    r.endContainer = this.endContainer;
    r.endOffset = this.endOffset;
    return r;
  }
  compareBoundaryPoints(how: number, other: MiniRange): number {
    if (how === 0) return comparePoints(this.startContainer, this.startOffset, other.startContainer, other.startOffset);
    if (how === 2) return comparePoints(this.endContainer, this.endOffset, other.endContainer, other.endOffset);
    if (how === 1) return comparePoints(this.endContainer, this.endOffset, other.startContainer, other.startOffset);
    return comparePoints(this.startContainer, this.startOffset, other.endContainer, other.endOffset);
  }
  intersectsNode(node: MiniNode): boolean {
    if (!node.parentNode) return false;
    const idx = node.parentNode.childNodes.indexOf(node);
    const startBeforeEnd = comparePoints(this.startContainer, this.startOffset, node.parentNode, idx + 1) < 0;
    const endAfterStart = comparePoints(this.endContainer, this.endOffset, node.parentNode, idx) > 0;
    return startBeforeEnd && endAfterStart;
  }
  cloneContents(): MiniFragment {
    const frag = new MiniFragment(this.doc);
    const cloneSub = (node: MiniNode): MiniNode | null => {
      if (node instanceof MiniText) {
        const cmpStart = comparePoints(node, node.data.length, this.startContainer, this.startOffset);
        const cmpEnd = comparePoints(node, 0, this.endContainer, this.endOffset);
        if (cmpStart <= 0 || cmpEnd >= 0) return null;
        const from = node === this.startContainer ? this.startOffset : 0;
        const to = node === this.endContainer ? this.endOffset : node.data.length;
        const slice = node.data.slice(from, to);
        return slice.length ? new MiniText(this.doc, slice) : null;
      }
      if (node instanceof MiniElement) {
        const isStartAnchor = this.startContainer === node;
        const isEndAnchor = this.endContainer === node;
        if (isStartAnchor && isEndAnchor) {
          const copy = new MiniElement(this.doc, node.tagName);
          for (const [k, v] of node.attrs.entries()) copy.setAttribute(k, v);
          for (let i = this.startOffset; i < this.endOffset; i++) {
            copy.appendChild(node.childNodes[i].cloneNode(true));
          }
          return copy;
        }
        const clone = new MiniElement(this.doc, node.tagName);
        for (const [k, v] of node.attrs.entries()) clone.setAttribute(k, v);
        let keptAny = false;
        const startI = isStartAnchor ? this.startOffset : 0;
        const endI = isEndAnchor ? this.endOffset : node.childNodes.length;
        for (let i = startI; i < endI; i++) {
          const child = node.childNodes[i];
          if (child instanceof MiniText) {
            const c = cloneSub(child);
            if (c) {
              clone.appendChild(c);
              keptAny = true;
            }
          } else if (child instanceof MiniElement) {
            const beforeStart = comparePoints(node, i + 1, this.startContainer, this.startOffset) <= 0;
            const afterEnd = comparePoints(node, i, this.endContainer, this.endOffset) >= 0;
            if (beforeStart || afterEnd) continue;
            const fullyAfterStart = comparePoints(node, i, this.startContainer, this.startOffset) >= 0;
            const fullyBeforeEnd = comparePoints(node, i + 1, this.endContainer, this.endOffset) <= 0;
            if (fullyAfterStart && fullyBeforeEnd) {
              clone.appendChild(child.cloneNode(true));
              keptAny = true;
            } else {
              const sub = cloneSub(child);
              if (sub) {
                clone.appendChild(sub);
                keptAny = true;
              }
            }
          }
        }
        return keptAny ? clone : null;
      }
      return null;
    };

    if (this.startContainer === this.endContainer && this.startContainer instanceof MiniText) {
      frag.appendChild(new MiniText(this.doc, this.startContainer.data.slice(this.startOffset, this.endOffset)));
      return frag;
    }

    // Start from common ancestor element of range endpoints
    let lca: MiniNode | null = this.startContainer;
    while (lca && !(lca instanceof MiniElement && lca.contains(this.endContainer))) {
      lca = lca.parentNode;
    }
    if (!lca) return frag;
    const built = cloneSub(lca);
    if (built instanceof MiniElement) {
      for (const c of built.childNodes) frag.appendChild(c);
    }
    return frag;
  }
}

class MiniDoc {
  public readonly root = new MiniElement(this, 'main');
  createRange(): MiniRange {
    return new MiniRange(this);
  }
}

function decodeEntities(raw: string): string {
  return raw
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link']);

function parseHtmlInto(parent: MiniElement, html: string): void {
  const stack: MiniElement[] = [parent];
  const tokenRe = /<\/?([A-Za-z][A-Za-z0-9:-]*)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html))) {
    if (match[4] !== undefined) {
      const text = decodeEntities(match[4]);
      if (text) stack[stack.length - 1].appendChild(new MiniText(parent.ownerDocument, text));
      continue;
    }
    const isClose = match[0].startsWith('</');
    const tag = match[1].toLowerCase();
    const attrStr = match[2] || '';
    const selfClosing = match[3] === '/' || VOID_TAGS.has(tag);

    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const el = new MiniElement(parent.ownerDocument, tag);
    const attrRe = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrStr))) {
      const name = am[1];
      const val = am[2] ?? am[3] ?? am[4] ?? '';
      el.setAttribute(name, decodeEntities(val));
    }
    stack[stack.length - 1].appendChild(el);
    if (!selfClosing) stack.push(el);
  }
}

function buildRenderedContent(blocks: Array<{ id: string; page?: number; md: string }>): {
  doc: MiniDoc;
  content: MiniElement;
  sources: Map<string, string>;
} {
  const doc = new MiniDoc();
  const content = doc.root;
  const sources = new Map<string, string>();
  for (const b of blocks) {
    sources.set(b.id, b.md);
    const article = new MiniElement(doc, 'article');
    article.setAttribute('class', 'zmt-block');
    article.setAttribute('data-block-id', b.id);
    article.setAttribute('data-page', String(b.page ?? 0));
    parseHtmlInto(article, renderMarkdownToHtml(b.md));
    const pill = new MiniElement(doc, 'button');
    pill.setAttribute('class', 'zmt-page-pill');
    pill.textContent = `P.${(b.page ?? 0) + 1}`;
    article.appendChild(pill);
    content.appendChild(article);
  }
  return { doc, content, sources };
}

function findFirstText(node: MiniNode): MiniText | null {
  if (node instanceof MiniText) return node;
  for (const c of node.childNodes) {
    const found = findFirstText(c);
    if (found) return found;
  }
  return null;
}

it('writes only on an explicit copy command, leaves focus changes alone and keeps both context formats', () => {
  const { doc, content, sources } = buildRenderedContent([{ id: 'b0', md: '示例 $x$' }]);
  const range = doc.createRange();
  range.selectNodeContents(content);
  Object.assign(range, { commonAncestorContainer: content });
  const handlers = new Map<string, (event: unknown) => void>();
  const listen = (type: string, handler: (event: unknown) => void) => handlers.set(type, handler);
  const host = { isConnected: true };
  const shadow = {
    addEventListener: listen, activeElement: null as MiniElement | null,
    getSelection: () => ({ rangeCount: 1, isCollapsed: false, getRangeAt: () => range }),
  };
  const write = vi.fn();
  const view = Object.assign(Object.create(MarkdownPanelView.prototype), {
    ownerDoc: Object.assign(doc, { addEventListener: listen }), shadow, hostEl: host,
    contentEl: Object.assign(content, { addEventListener: listen }), cleanupContextListeners: [],
    callbacks: {}, blockSources: sources, hideContextMenu: vi.fn(), writeClipboardText: write, showNotice: vi.fn(),
  });
  view.attachCopyShortcutHandlers();
  const event = { key: 'c', ctrlKey: true, isTrusted: true, target: content, preventDefault: vi.fn(), stopPropagation: vi.fn() };
  const setData = vi.fn();
  for (const name of ['mousedown','mousemove','mouseup','selectionchange','dblclick','contextmenu']) handlers.get(name)?.(event);
  handlers.get('copy')!({ ...event, isTrusted: false, clipboardData: { setData } });
  handlers.get('copy')!(event);
  handlers.get('keydown')!({ ...event, isTrusted: false });
  expect(write).not.toHaveBeenCalled();
  expect(setData).not.toHaveBeenCalled();
  expect(view.showNotice).not.toHaveBeenCalled();
  handlers.get('keydown')!(event);
  handlers.get('keydown')!(event);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0][0]).toBe('示例 x');
  shadow.activeElement = new MiniElement(doc, 'input');
  const preventDefault = vi.fn();
  handlers.get('keydown')!({ ...event, preventDefault });
  handlers.get('copy')!({ ...event, preventDefault, clipboardData: { setData } });
  expect(preventDefault).not.toHaveBeenCalled();
  shadow.activeElement = null;
  handlers.get('copy')!({ ...event, clipboardData: { setData } });
  expect(setData).toHaveBeenCalledWith('text/plain', '示例 x');
  view.copySelection('plain');
  view.copySelection('markdown');
  expect(write.mock.calls.map(c => c[0])).toEqual(['示例 x','示例 x','示例 $x$']);
});

describe('latexToPlainText', () => {
  it('converts Greek letters, operators, fractions, roots, and super/subscripts cleanly', () => {
    expect(latexToPlainText('\\alpha + \\beta \\leq \\gamma')).toBe('α + β ≤ γ');
    expect(latexToPlainText('\\frac{1}{2}mv^2')).toBe('1/2mv²');
    expect(latexToPlainText('\\frac{a + b}{c - d}')).toBe('(a + b)/(c - d)');
    expect(latexToPlainText('\\sqrt{x + 1}')).toBe('√(x + 1)');
    expect(latexToPlainText('H_2O')).toBe('H₂O');
    expect(latexToPlainText('\\text{Loss} = \\sum_{i=1}^{n} x_i')).toBe('Loss = ∑ᵢ₌₁ⁿ xᵢ');
    expect(latexToPlainText('\\left( \\mathbf{W} \\times \\mathbf{x} \\right)')).toBe('( W × x )');
  });

  it('handles aligned and cases multiline environments', () => {
    const aligned = '\\begin{aligned}\na &= b + c \\\\\nd &= e\n\\end{aligned}';
    expect(latexToPlainText(aligned)).toBe('a = b + c\nd = e');
    const cases = '\\begin{cases}\n1 & x > 0 \\\\\n0 & x \\leq 0\n\\end{cases}';
    expect(latexToPlainText(cases)).toBe('1 x > 0; 0 x ≤ 0');
  });
});

describe('dual-format selection copy on real markdown-it + KaTeX output', () => {
  it('preserves whole HTML table sources and keeps occupied and empty columns aligned in plain text', () => {
    const md = [
      '<table><caption>实验结果</caption>',
      '<thead><tr><th rowspan="2">样本</th><th colspan="2">测量值</th></tr>',
      '<tr><th>能量</th><th>温度</th></tr></thead>',
      '<tbody><tr><td rowspan="0">H<sub>2</sub>O</td><td>$x^2$</td><td></td></tr>',
      '<tr><td></td><td>5</td></tr></tbody>',
      '<tfoot><tr><td colspan="3">说明</td></tr></tfoot></table>',
    ].join('\n');
    const { doc, content, sources } = buildRenderedContent([{ id: 'tab', md }]);
    const range = doc.createRange();
    range.selectNodeContents(content);
    const result = extractSelectionFormats(range as unknown as Range, content as unknown as HTMLElement, sources);
    expect(result.markdown).toBe(md);
    expect(result.plainText).toBe('实验结果\n\n样本\t测量值\t\n\t能量\t温度\nH₂O\tx²\t\n\t\t5\n说明\t\t');
    expect(serializeFragmentNode(content.querySelectorAll('table')[0] as unknown as Node, 'markdown')).toBe(
      '实验结果\n\n| 样本 | 测量值 |  |\n| --- | --- | --- |\n|  | 能量 | 温度 |\n' +
      '| H<sub>2</sub>O | $x^2$ |  |\n|  |  | 5 |\n| 说明 |  |  |'
    );
  });

  it('handles selections cloned as bare rows or cells and does not expand malicious spans without limit', () => {
    const md = '表注\n\n<table><tbody><tr><td rowspan="2">组</td><td>A</td><td>B</td></tr>' +
      '<tr><td colspan="2">C</td></tr></tbody></table>\n\n后文';
    const { doc, content, sources } = buildRenderedContent([{ id: 'tab', md }]);
    const rows = content.querySelectorAll('tr');
    const range = doc.createRange();
    range.setStartBefore(rows[0]);
    range.setEndAfter(rows[1]);
    const copy = () => extractSelectionFormats(range as unknown as Range, content as unknown as HTMLElement, sources);
    expect(copy().plainText).toBe('组\tA\tB\n\tC\t');
    expect(copy().markdown).toBe('| 组 | A | B |\n| --- | --- | --- |\n|  | C |  |');
    const cells = content.querySelectorAll('td');
    range.setStartBefore(cells[1]);
    range.setEndAfter(cells[2]);
    expect(copy().plainText).toBe('A\tB');
    expect(copy().markdown).toBe('| A | B |');

    const huge = '<table><tr><td colspan="1000" rowspan="0">X</td></tr>' +
      '<tr><td>Y</td></tr>'.repeat(200) + '</table>';
    const bigTable = buildRenderedContent([{ id: 'wide', md: huge }]).content.querySelectorAll('table')[0];
    expect(bigTable.querySelectorAll('td')[0].getAttribute('colspan')).toBeNull();
    // Exercise the independent clipboard guard on an oversized DOM as well.
    bigTable.querySelectorAll('td')[0].setAttribute('colspan', '1000');
    bigTable.querySelectorAll('td')[0].setAttribute('rowspan', '0');
    const plain = serializeFragmentNode(bigTable as unknown as Node, 'plain');
    expect(plain.length).toBeLessThan(110000);
    expect(plain.match(/Y/g)).toHaveLength(200);
  });

  it('respects fully spanned empty rows and resets rowspan at each row group', () => {
    const md = '<table><tbody><tr><td colspan="2" rowspan="3">A</td><td>X</td></tr>' +
      '<tr></tr><tr><td>Y</td></tr></tbody><tbody><tr><td>Z</td></tr></tbody></table>';
    const { content } = buildRenderedContent([{ id: 'tab', md }]);
    const table = content.querySelectorAll('table')[0] as unknown as Node;
    expect(serializeFragmentNode(table, 'plain')).toBe('A\t\tX\n\t\t\n\t\tY\nZ\t\t');
  });

  it('emits data-zmt-tex with preserved newlines and no duplicate math glyphs on full block copy', () => {
    const md = '对于任意 $\\alpha + \\beta \\leq \\gamma$，满足：\n\n$$\na = \\frac{1}{2}x^2\nb = \\sqrt{y}\n$$';
    const { doc, content, sources } = buildRenderedContent([{ id: 'b0', md }]);
    const html = renderMarkdownToHtml(md);
    expect(html).toContain('data-zmt-math="inline"');
    expect(html).toContain('data-zmt-math="block"');
    expect(html).toContain('&#10;');

    const range = doc.createRange();
    range.selectNodeContents(content);
    const out = extractSelectionFormats(
      range as unknown as Range,
      content as unknown as HTMLElement,
      sources
    );

    // Whole block MD is 100% lossless
    expect(out.markdown).toBe(md);
    // Plain text has no `$`, no `P.1` pill, and no duplicate KaTeX mathml/html characters
    expect(out.plainText).not.toContain('$');
    expect(out.plainText).not.toContain('P.1');
    expect(out.plainText).toContain('α + β ≤ γ');
    expect(out.plainText).toContain('1/2x²');
    expect(out.plainText).toContain('√y');
    expect(out.plainText.match(/α/g)).toHaveLength(1);
  });

  it('preserves real ordered list numbers when copying a subset of items', () => {
    const md = '1. 第一项\n2. 第二项\n3. 第三项\n4. 第四项';
    const { doc, content, sources } = buildRenderedContent([{ id: 'list0', md }]);
    const lis = content.querySelectorAll('li');
    expect(lis).toHaveLength(4);

    // Select strictly items 2 and 3
    const range = doc.createRange();
    range.setStartBefore(lis[1]);
    range.setEndAfter(lis[2]);
    const out = extractSelectionFormats(
      range as unknown as Range,
      content as unknown as HTMLElement,
      sources
    );

    expect(out.markdown).toBe('2. 第二项\n3. 第三项');
    expect(out.plainText).toBe('2. 第二项\n3. 第三项');
  });

  it('handles headings (full vs partial), blockquotes, tables, and fenced code blocks', () => {
    const headingMd = '## 实验结果与分析';
    const quoteMd = '> 这是引用内容';
    const tableMd = '| 方法 | 准确率 |\n| --- | :---: |\n| A | 92% |\n| B | 95% |';
    const codeMd = '```python\nprint("hello")\n```';

    const { doc, content, sources } = buildRenderedContent([
      { id: 'h1', md: headingMd },
      { id: 'q1', md: quoteMd },
      { id: 't1', md: tableMd },
      { id: 'c1', md: codeMd },
    ]);

    // Partial selection inside heading: should NOT prepend `## `
    const h2 = content.querySelectorAll('h2')[0];
    const hText = findFirstText(h2)!;
    const hRange = doc.createRange();
    hRange.setStart(hText, 2);
    hRange.setEnd(hText, 4);
    const hPartial = extractSelectionFormats(
      hRange as unknown as Range,
      content as unknown as HTMLElement,
      sources
    );
    expect(hPartial.markdown).toBe('结果');
    expect(hPartial.plainText).toBe('结果');

    // Full table serialization via serializeFragmentNode (bypasses whole-block shortcut)
    const tableEl = content.querySelectorAll('table')[0];
    expect(serializeFragmentNode(tableEl as unknown as Node, 'markdown')).toBe(
      '| 方法 | 准确率 |\n| --- | :---: |\n| A | 92% |\n| B | 95% |'
    );
    expect(serializeFragmentNode(tableEl as unknown as Node, 'plain')).toBe(
      '方法\t准确率\nA\t92%\nB\t95%'
    );

    // Partial selection inside a single table cell: plain inline text without pipes
    const tds = content.querySelectorAll('td');
    const tdRange = doc.createRange();
    tdRange.selectNodeContents(tds[1]);
    const tdOut = extractSelectionFormats(
      tdRange as unknown as Range,
      content as unknown as HTMLElement,
      sources
    );
    expect(tdOut.markdown).toBe('92%');
    expect(tdOut.plainText).toBe('92%');

    // Code block & blockquote full selection
    const cArticle = content.querySelectorAll('.zmt-block')[3];
    const preEl = cArticle.querySelectorAll('pre')[0];
    expect(serializeFragmentNode(preEl as unknown as Node, 'markdown')).toBe(codeMd);
    expect(serializeFragmentNode(preEl as unknown as Node, 'plain')).toBe('print("hello")');

    const qArticle = content.querySelectorAll('.zmt-block')[1];
    const bqEl = qArticle.querySelectorAll('blockquote')[0];
    expect(serializeFragmentNode(bqEl as unknown as Node, 'markdown')).toBe('> 这是引用内容');
    expect(serializeFragmentNode(bqEl as unknown as Node, 'plain')).toBe('这是引用内容');
  });

  it('snaps range endpoints inside KaTeX internal spans to the outer math element', () => {
    const md = '前文 $x^2 + y^2$ 后文';
    const { doc, content, sources } = buildRenderedContent([{ id: 'm0', md }]);
    const mathEl = content.querySelectorAll('.zmt-math-inline')[0];
    const katexHtml = mathEl.querySelectorAll('.katex-html')[0];
    const deepText = findFirstText(katexHtml)!;
    expect(deepText).not.toBeNull();

    // Drag starts mid-formula inside `.katex-html` and ends at the end of the paragraph
    const pEl = content.querySelectorAll('p')[0];
    const lastText = pEl.childNodes[pEl.childNodes.length - 1] as MiniText;
    const rawRange = doc.createRange();
    rawRange.setStart(deepText, 0);
    rawRange.setEnd(lastText, lastText.data.length);

    const normalized = normalizeMathSelectionRange(
      rawRange as unknown as Range,
      content as unknown as HTMLElement
    ) as unknown as MiniRange;
    expect(normalized.startContainer).toBe(mathEl.parentNode);

    const out = extractSelectionFormats(
      rawRange as unknown as Range,
      content as unknown as HTMLElement,
      sources
    );
    expect(out.markdown).toBe('$x^2 + y^2$ 后文');
    expect(out.plainText).toBe('x² + y² 后文');
  });

  it('uses dynamic backtick fence when code block contains triple backticks', () => {
    const md = '````md\n```js\nconst a = 1;\n```\n````';
    const { content } = buildRenderedContent([{ id: 'code-fence', md }]);
    const preEl = content.querySelectorAll('pre')[0];
    expect(serializeFragmentNode(preEl as unknown as Node, 'markdown')).toBe(md);
  });

  it('copies safe sup/sub as Unicode in plain text and preserves HTML tags in Markdown', () => {
    const md = 'Alice Smith<sup>1,2,*</sup> 与 H<sub>2</sub>O（10<sup>-3</sup>）';
    const { doc, content, sources } = buildRenderedContent([{ id: 'sup-sub', md }]);
    const range = doc.createRange();
    range.selectNodeContents(content);
    const out = extractSelectionFormats(
      range as unknown as Range,
      content as unknown as HTMLElement,
      sources
    );
    expect(out.markdown).toBe(md);
    expect(out.plainText).toBe('Alice Smith¹,²,* 与 H₂O（10⁻³）');

    // Also test non-whole-block fragment serialization
    const pEl = content.querySelectorAll('p')[0];
    expect(serializeFragmentNode(pEl as unknown as Node, 'markdown')).toBe(md);
    expect(serializeFragmentNode(pEl as unknown as Node, 'plain')).toBe('Alice Smith¹,²,* 与 H₂O（10⁻³）');
  });
});
