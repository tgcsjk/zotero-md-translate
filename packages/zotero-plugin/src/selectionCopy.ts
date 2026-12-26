// Selection extraction and dual-format (plain text + Markdown/LaTeX) serializer
// for the right-side Markdown preview panel.

import { tableSpan } from '@zmt/core';

const LATEX_SYMBOLS: Record<string, string> = {
  // Lowercase Greek
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
  rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
  phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  // Uppercase Greek
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  // Relations & comparisons
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠',
  approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝',
  ll: '≪', gg: '≫', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
  in: '∈', notin: '∉', ni: '∋', perp: '⊥', parallel: '∥',
  // Operators
  times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', oplus: '⊕', otimes: '⊗',
  star: '⋆', ast: '∗', circ: '∘', bullet: '•', cup: '∪', cap: '∩',
  setminus: '∖', wedge: '∧', vee: '∨', neg: '¬', lnot: '¬',
  // Arrows
  to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔',
  implies: '⇒', iff: '⇔', mapsto: '↦', longrightarrow: '→', uparrow: '↑', downarrow: '↓',
  // Calculus & logic & misc
  infty: '∞', partial: '∂', nabla: '∇', sum: '∑', prod: '∏', int: '∫',
  iint: '∬', iiint: '∭', oint: '∮', forall: '∀', exists: '∃', nexists: '∄',
  emptyset: '∅', varnothing: '∅', degree: '°', prime: '′',
  cdots: '⋯', ldots: '…', dots: '…', vdots: '⋮', ddots: '⋱',
  angle: '∠', triangle: '△', therefore: '∴', because: '∵',
  // Spacing & punctuation escapes
  '%': '%', '$': '$', '&': '&', '#': '#', '_': '_', '{': '{', '}': '}',
};

const SUPERSCRIPT_MAP: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴',
  '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾',
  'n': 'ⁿ', 'i': 'ⁱ',
};

const SUBSCRIPT_MAP: Record<string, string> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄',
  '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
  'a': 'ₐ', 'e': 'ₑ', 'h': 'ₕ', 'i': 'ᵢ', 'j': 'ⱼ', 'k': 'ₖ',
  'l': 'ₗ', 'm': 'ₘ', 'n': 'ₙ', 'o': 'ₒ', 'p': 'ₚ', 'r': 'ᵣ',
  's': 'ₛ', 't': 'ₜ', 'u': 'ᵤ', 'v': 'ᵥ', 'x': 'ₓ',
};

const UNWRAP_COMMANDS = new Set([
  'text', 'textrm', 'textbf', 'textit', 'texttt', 'textsf', 'textsc',
  'mathrm', 'mathbf', 'mathit', 'mathsf', 'mathtt', 'mathcal', 'mathbb',
  'mathfrak', 'mathscr', 'boldsymbol', 'bm', 'operatorname', 'mbox', 'hbox',
  'boxed', 'underline', 'overline', 'hat', 'bar', 'tilde', 'vec', 'dot', 'ddot',
]);

const STRIP_COMMANDS = new Set([
  'left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr',
  'biggl', 'biggr', 'Biggl', 'Biggr', 'displaystyle', 'textstyle', 'scriptstyle',
  'limits', 'nolimits', 'quad', 'qquad', 'enspace', 'thinspace', 'medspace', 'thickspace',
  'kern', 'hskip', 'phantom', 'vphantom', 'hphantom', 'nonumber', 'notag',
]);

function readBalancedGroup(src: string, openIdx: number, openCh: string, closeCh: string): { content: string; end: number } | null {
  if (src[openIdx] !== openCh) return null;
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) {
        return { content: src.slice(openIdx + 1, i), end: i + 1 };
      }
    }
  }
  return null;
}

function skipWs(src: string, idx: number): number {
  let i = idx;
  while (i < src.length && /\s/.test(src[i])) i++;
  return i;
}

function readLatexArg(src: string, idx: number): { content: string; end: number } | null {
  const start = skipWs(src, idx);
  if (start >= src.length) return null;
  if (src[start] === '{') {
    return readBalancedGroup(src, start, '{', '}');
  }
  if (src[start] === '\\') {
    const cmdMatch = src.slice(start + 1).match(/^[A-Za-z]+|./);
    if (!cmdMatch) return null;
    const end = start + 1 + cmdMatch[0].length;
    return { content: src.slice(start, end), end };
  }
  return { content: src[start], end: start + 1 };
}

function mapChars(text: string, table: Record<string, string>): string | null {
  if (!text) return null;
  let out = '';
  for (const ch of text) {
    const mapped = table[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out;
}

function needsParens(expr: string): boolean {
  const t = expr.trim();
  if (t.length <= 1) return false;
  if (/^[A-Za-z0-9α-ωΑ-Ω.]+$/.test(t)) return false;
  return /[+\-*/=<> ]/.test(t);
}

/**
 * Converts LaTeX math source into clean, human-readable plain text
 * suitable for pasting into chat apps or regular documents (no `$` delimiters).
 */
export function latexToPlainText(tex: string): string {
  const convert = (input: string): string => {
    let s = input;
    // Handle common matrix/aligned/cases environments first
    s = s.replace(
      /\\begin\{([a-zA-Z*]+)\}([\s\S]*?)\\end\{\1\}/g,
      (_m, env: string, body: string) => {
        const lower = env.toLowerCase();
        const isBracketed = lower.startsWith('bmatrix');
        const isParen = lower.startsWith('pmatrix');
        const isCases = lower.startsWith('cases');
        const isAligned = lower.startsWith('align') || lower.startsWith('split') || lower.startsWith('eqnarray') || lower.startsWith('gather');
        const cellSep = isCases || isAligned ? ' ' : ', ';
        const rows = body
          .split(/\\\\(?:\[[^\]]*\])?/)
          .map((row) =>
            row
              .split('&')
              .map((cell) => convert(cell.trim()))
              .filter((c, i, arr) => c !== '' || arr.length > 1)
              .join(cellSep)
          )
          .filter((r) => r.trim().length > 0);
        if (isBracketed) return `[${rows.join('; ')}]`;
        if (isParen) return `(${rows.join('; ')})`;
        if (isCases) return rows.join('; ');
        return rows.join('\n');
      }
    );

    let out = '';
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\\') {
        const next = s[i + 1];
        if (next === undefined) break;

        // Line break inside math
        if (next === '\\') {
          out += '\n';
          i += 2;
          continue;
        }
        // Spacing commands
        if (next === ',' || next === ';' || next === ':' || next === ' ') {
          out += ' ';
          i += 2;
          continue;
        }
        if (next === '!') {
          i += 2;
          continue;
        }
        // Escaped single symbol
        if (!/[A-Za-z]/.test(next)) {
          out += LATEX_SYMBOLS[next] ?? next;
          i += 2;
          continue;
        }

        const cmdMatch = s.slice(i + 1).match(/^[A-Za-z]+/);
        const cmd = cmdMatch ? cmdMatch[0] : '';
        const afterCmd = i + 1 + cmd.length;

        if (STRIP_COMMANDS.has(cmd)) {
          i = afterCmd;
          continue;
        }

        if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac' || cmd === 'cfrac') {
          const num = readLatexArg(s, afterCmd);
          const den = num ? readLatexArg(s, num.end) : null;
          if (num && den) {
            const nText = convert(num.content).trim();
            const dText = convert(den.content).trim();
            const nFmt = needsParens(nText) ? `(${nText})` : nText;
            const dFmt = needsParens(dText) ? `(${dText})` : dText;
            out += `${nFmt}/${dFmt}`;
            i = den.end;
            continue;
          }
        }

        if (cmd === 'sqrt') {
          let cursor = skipWs(s, afterCmd);
          let rootIdx = '';
          if (s[cursor] === '[') {
            const opt = readBalancedGroup(s, cursor, '[', ']');
            if (opt) {
              rootIdx = convert(opt.content).trim();
              cursor = opt.end;
            }
          }
          const arg = readLatexArg(s, cursor);
          if (arg) {
            const inner = convert(arg.content).trim();
            const formatted = inner.length <= 1 || /^[A-Za-z0-9α-ωΑ-Ω]+$/.test(inner) ? inner : `(${inner})`;
            const supIdx = rootIdx ? mapChars(rootIdx, SUPERSCRIPT_MAP) ?? `${rootIdx}-` : '';
            out += `${supIdx}√${formatted}`;
            i = arg.end;
            continue;
          }
        }

        if (UNWRAP_COMMANDS.has(cmd)) {
          const arg = readLatexArg(s, afterCmd);
          if (arg) {
            const inner = convert(arg.content);
            if (cmd === 'hat') out += `${inner}̂`;
            else if (cmd === 'bar' || cmd === 'overline') out += `${inner}̄`;
            else if (cmd === 'tilde') out += `${inner}̃`;
            else if (cmd === 'vec') out += `${inner}⃗`;
            else out += inner;
            i = arg.end;
            continue;
          }
        }

        if (cmd === 'tag' || cmd === 'label') {
          const arg = readLatexArg(s, afterCmd);
          if (arg) {
            if (cmd === 'tag') out += ` (${convert(arg.content).trim()})`;
            i = arg.end;
            continue;
          }
        }

        const sym = LATEX_SYMBOLS[cmd];
        if (sym !== undefined) {
          out += sym;
          // Preserve word boundary if next char is a letter
          const afterWs = s[afterCmd];
          if (/[A-Za-z]/.test(sym) && afterWs && /[A-Za-z]/.test(afterWs)) {
            out += ' ';
          }
          i = afterCmd;
          continue;
        }

        // Unknown command: drop backslash, keep readable name for text-like functions
        out += cmd;
        i = afterCmd;
        continue;
      }

      if (ch === '^' || ch === '_') {
        const arg = readLatexArg(s, i + 1);
        if (arg) {
          const inner = convert(arg.content).trim();
          const mapped = mapChars(inner, ch === '^' ? SUPERSCRIPT_MAP : SUBSCRIPT_MAP);
          if (mapped !== null) {
            out += mapped;
          } else {
            out += `${ch}(${inner})`;
          }
          i = arg.end;
          continue;
        }
        out += ch;
        i++;
        continue;
      }

      if (ch === '{') {
        const grp = readBalancedGroup(s, i, '{', '}');
        if (grp) {
          out += convert(grp.content);
          i = grp.end;
          continue;
        }
      }

      if (ch === '~') {
        out += ' ';
        i++;
        continue;
      }

      if (ch === '}') {
        i++;
        continue;
      }

      out += ch;
      i++;
    }

    return out;
  };

  return convert(tex)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// --- DOM helpers compatible with both real Gecko/browser DOM and lightweight test DOMs ---

const NODE_ELEMENT = 1;
const NODE_TEXT = 3;

function isElement(node: Node | null | undefined): node is HTMLElement {
  return Boolean(node && node.nodeType === NODE_ELEMENT);
}

function isText(node: Node | null | undefined): node is Text {
  return Boolean(node && node.nodeType === NODE_TEXT);
}

function tagNameOf(el: Element): string {
  return (el.tagName || '').toLowerCase();
}

function hasClass(el: Element, cls: string): boolean {
  if (el.classList?.contains) return el.classList.contains(cls);
  const raw = el.getAttribute?.('class') || '';
  return raw.split(/\s+/).includes(cls);
}

function shouldSkipElement(el: Element): boolean {
  return (
    hasClass(el, 'zmt-page-pill') ||
    hasClass(el, 'zmt-block-pending') ||
    hasClass(el, 'zmt-block-status') ||
    hasClass(el, 'katex-mathml')
  );
}

function findMathContainer(node: Node | null, stopAt?: Node | null): HTMLElement | null {
  let cur: Node | null = node;
  while (cur && cur !== stopAt) {
    if (isElement(cur)) {
      if (cur.getAttribute?.('data-zmt-math')) return cur;
      if (hasClass(cur, 'katex-display')) return cur;
      if (hasClass(cur, 'katex')) {
        const parent = cur.parentNode;
        if (isElement(parent) && (parent.getAttribute?.('data-zmt-math') || hasClass(parent, 'katex-display'))) {
          return parent;
        }
        return cur;
      }
    }
    cur = cur.parentNode;
  }
  return null;
}

function extractMathInfo(el: Element): { tex: string; display: boolean } | null {
  const attrMath = el.getAttribute?.('data-zmt-math');
  const isMathWrapper =
    Boolean(attrMath) ||
    hasClass(el, 'zmt-math-inline') ||
    hasClass(el, 'zmt-math-block') ||
    hasClass(el, 'katex-display') ||
    hasClass(el, 'katex');
  if (!isMathWrapper) return null;

  const attrTex = el.getAttribute?.('data-zmt-tex');
  const isDisplay =
    attrMath === 'block' ||
    hasClass(el, 'zmt-math-block') ||
    hasClass(el, 'katex-display');

  if (attrTex !== null && attrTex !== undefined && attrTex !== '') {
    return { tex: attrTex, display: isDisplay };
  }

  // Fallback: locate <annotation encoding="application/x-tex"> inside this KaTeX element
  const findAnnotation = (root: Node): string | null => {
    for (const child of Array.from(root.childNodes || [])) {
      if (isElement(child)) {
        const t = tagNameOf(child);
        if (t === 'annotation' && /x-tex/i.test(child.getAttribute?.('encoding') || '')) {
          return child.textContent ?? '';
        }
        const nested = findAnnotation(child);
        if (nested !== null) return nested;
      }
    }
    return null;
  };
  const tex = findAnnotation(el);
  if (tex !== null && tex.trim()) {
    return { tex, display: isDisplay };
  }
  return null;
}

function childIndexInParent(node: Node): number {
  const parent = node.parentNode;
  if (!parent) return 0;
  return Array.from(parent.childNodes).indexOf(node as ChildNode);
}

function isAtNodeEdge(container: Node, offset: number, boundary: Node, side: 'start' | 'end'): boolean {
  let cur: Node | null = container;
  let curOffset = offset;
  while (cur && cur !== boundary) {
    if (isText(cur)) {
      const len = (cur.textContent || '').length;
      if (side === 'start' && curOffset > 0) return false;
      if (side === 'end' && curOffset < len) return false;
    } else if (isElement(cur)) {
      if (side === 'start' && curOffset > 0) return false;
      if (side === 'end' && curOffset < cur.childNodes.length) return false;
    }
    const idx = childIndexInParent(cur);
    cur = cur.parentNode;
    curOffset = side === 'start' ? idx : idx + 1;
  }
  if (cur === boundary) {
    if (side === 'start') return curOffset === 0;
    const len = isText(boundary) ? (boundary.textContent || '').length : boundary.childNodes.length;
    return curOffset === len;
  }
  return false;
}

/**
 * Safely retrieves a non-collapsed selection Range inside `contentEl`,
 * handling Shadow DOM differences across Zotero 7–10 / Gecko versions.
 */
export function getSelectionRangeInContent(
  shadow: ShadowRoot,
  ownerDoc: Document,
  contentEl: HTMLElement
): Range | null {
  let range: Range | null = null;

  const shadowAny = shadow as ShadowRoot & { getSelection?: () => Selection | null };
  if (typeof shadowAny.getSelection === 'function') {
    const sel = shadowAny.getSelection();
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
      range = sel.getRangeAt(0);
    }
  }

  if (!range) {
    const winSel = ownerDoc.defaultView?.getSelection?.() ?? ownerDoc.getSelection?.();
    if (winSel) {
      const selAny = winSel as Selection & {
        getComposedRanges?: (opts: { shadowRoots: ShadowRoot[] }) => StaticRange[];
      };
      if (typeof selAny.getComposedRanges === 'function') {
        try {
          const composed = selAny.getComposedRanges({ shadowRoots: [shadow] });
          if (composed.length > 0 && !composed[0].collapsed) {
            const sr = composed[0];
            const r = ownerDoc.createRange();
            r.setStart(sr.startContainer, sr.startOffset);
            r.setEnd(sr.endContainer, sr.endOffset);
            range = r;
          }
        } catch {
          // fallback below
        }
      }
      if (!range && winSel.rangeCount > 0 && !winSel.isCollapsed) {
        range = winSel.getRangeAt(0);
      }
    }
  }

  if (!range || range.collapsed) return null;

  // Verify the range actually intersects `contentEl`
  try {
    if (!contentEl.contains(range.commonAncestorContainer)) {
      if (typeof range.intersectsNode === 'function' && !range.intersectsNode(contentEl)) {
        return null;
      }
      if (range.commonAncestorContainer !== contentEl) return null;
    }
  } catch {
    return null;
  }

  return range;
}

/**
 * Snaps selection boundaries that land inside a KaTeX formula so that formulas
 * are always copied whole rather than split into corrupted glyphs.
 */
export function normalizeMathSelectionRange(range: Range, contentEl: HTMLElement): Range {
  const cloned = range.cloneRange();

  const startMath = findMathContainer(cloned.startContainer, contentEl);
  if (startMath && startMath.parentNode) {
    const atEnd = isAtNodeEdge(cloned.startContainer, cloned.startOffset, startMath, 'end');
    const idx = childIndexInParent(startMath);
    cloned.setStart(startMath.parentNode, atEnd ? idx + 1 : idx);
  }

  const endMath = findMathContainer(cloned.endContainer, contentEl);
  if (endMath && endMath.parentNode) {
    const atStart = isAtNodeEdge(cloned.endContainer, cloned.endOffset, endMath, 'start');
    const idx = childIndexInParent(endMath);
    cloned.setEnd(endMath.parentNode, atStart ? idx : idx + 1);
  }

  if (cloned.collapsed && !range.collapsed && startMath && startMath.parentNode) {
    const idx = childIndexInParent(startMath);
    cloned.setStart(startMath.parentNode, idx);
    cloned.setEnd(startMath.parentNode, idx + 1);
  }

  return cloned;
}

function getFenceForCode(code: string): string {
  let maxRun = 2;
  const matches = code.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length;
    }
  }
  return '`'.repeat(maxRun + 1);
}

function escapeTableCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function getOrderedListItemNumber(liEl: Element): number {
  const parent = liEl.parentNode;
  if (!isElement(parent) || tagNameOf(parent) !== 'ol') return 1;
  const startAttr = Number(parent.getAttribute?.('start'));
  let num = Number.isFinite(startAttr) && startAttr > 0 ? Math.floor(startAttr) : 1;
  for (const sibling of Array.from(parent.childNodes)) {
    if (sibling === liEl) break;
    if (isElement(sibling) && tagNameOf(sibling) === 'li') {
      const valAttr = Number(sibling.getAttribute?.('value'));
      if (Number.isFinite(valAttr) && valAttr > 0) num = Math.floor(valAttr) + 1;
      else num++;
    }
  }
  const ownVal = Number(liEl.getAttribute?.('value'));
  if (Number.isFinite(ownVal) && ownVal > 0) return Math.floor(ownVal);
  return num;
}

function findAncestor(node: Node | null, tag: string, stopAt?: Node | null): HTMLElement | null {
  let cur = node?.parentNode ?? null;
  while (cur && cur !== stopAt) {
    if (isElement(cur) && tagNameOf(cur) === tag) return cur;
    cur = cur.parentNode;
  }
  return null;
}

function findHeadingAncestor(node: Node | null, stopAt?: Node | null): { el: HTMLElement; level: number } | null {
  let cur = node;
  while (cur && cur !== stopAt) {
    if (isElement(cur)) {
      const m = tagNameOf(cur).match(/^h([1-6])$/);
      if (m) return { el: cur, level: Number(m[1]) };
    }
    cur = cur.parentNode;
  }
  return null;
}

function getListDepth(el: Element, stopAt?: Node | null): number {
  let depth = 0;
  let cur = el.parentNode;
  while (cur && cur !== stopAt) {
    if (isElement(cur) && (tagNameOf(cur) === 'ul' || tagNameOf(cur) === 'ol')) {
      depth++;
    }
    cur = cur.parentNode;
  }
  return Math.max(0, depth - 1);
}

function serializeNode(node: Node, mode: 'markdown' | 'plain', listDepth = 0): string {
  if (isText(node)) {
    return node.textContent ?? '';
  }
  if (!isElement(node)) return '';
  if (shouldSkipElement(node)) return '';

  const mathInfo = extractMathInfo(node);
  if (mathInfo) {
    const tex = mathInfo.tex.trim();
    if (mode === 'markdown') {
      return mathInfo.display ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
    }
    const plain = latexToPlainText(tex);
    return mathInfo.display ? `\n\n${plain}\n\n` : plain;
  }

  const tag = tagNameOf(node);
  const childrenText = (depth = listDepth) =>
    Array.from(node.childNodes)
      .map((child) => serializeNode(child, mode, depth))
      .join('');

  if (tag === 'br') return '\n';
  if (tag === 'hr') return mode === 'markdown' ? '\n\n---\n\n' : '\n\n';

  if (tag === 'strong' || tag === 'b') {
    const inner = childrenText();
    if (!inner) return '';
    return mode === 'markdown' ? `**${inner}**` : inner;
  }
  if (tag === 'em' || tag === 'i') {
    const inner = childrenText();
    if (!inner) return '';
    return mode === 'markdown' ? `*${inner}*` : inner;
  }
  if (tag === 'del' || tag === 's') {
    const inner = childrenText();
    if (!inner) return '';
    return mode === 'markdown' ? `~~${inner}~~` : inner;
  }
  if (tag === 'sup' || tag === 'sub') {
    const inner = childrenText();
    if (!inner) return '';
    if (mode === 'markdown') return `<${tag}>${inner}</${tag}>`;
    const table = tag === 'sup' ? SUPERSCRIPT_MAP : SUBSCRIPT_MAP;
    let mapped = '';
    for (const ch of inner) {
      mapped += table[ch] ?? ch;
    }
    return mapped;
  }
  if (tag === 'code') {
    if (isElement(node.parentNode) && tagNameOf(node.parentNode) === 'pre') {
      return node.textContent ?? '';
    }
    const raw = node.textContent ?? '';
    if (!raw) return '';
    if (mode === 'markdown') {
      const tick = raw.includes('`') ? '``' : '`';
      return `${tick}${raw}${tick}`;
    }
    return raw;
  }
  if (tag === 'pre') {
    const codeChild = Array.from(node.childNodes).find((c) => isElement(c) && tagNameOf(c) === 'code') as HTMLElement | undefined;
    const rawCode = (codeChild?.textContent ?? node.textContent ?? '').replace(/\n$/, '');
    if (mode === 'markdown') {
      const cls = codeChild?.getAttribute?.('class') || '';
      const langMatch = cls.match(/language-([A-Za-z0-9_+-]+)/);
      const lang = langMatch ? langMatch[1] : '';
      const fence = getFenceForCode(rawCode);
      return `\n\n${fence}${lang}\n${rawCode}\n${fence}\n\n`;
    }
    return `\n\n${rawCode}\n\n`;
  }
  if (tag === 'a') {
    const inner = childrenText();
    const href = node.getAttribute?.('href') || '';
    if (mode === 'markdown' && href) return `[${inner || href}](${href})`;
    return inner || href;
  }
  if (tag === 'img' || ((tag === 'button' || tag === 'span') && node.getAttribute?.('data-zmt-image'))) {
    const alt = node.getAttribute?.('alt') || node.getAttribute?.('data-alt') || '';
    const src = node.getAttribute?.('src') || node.getAttribute?.('data-zmt-image') || '';
    if (mode === 'markdown') return `![${alt}](${src})`;
    return alt;
  }

  const hMatch = tag.match(/^h([1-6])$/);
  if (hMatch) {
    const level = Number(hMatch[1]);
    const inner = childrenText().trim();
    if (!inner) return '';
    return mode === 'markdown' ? `\n\n${'#'.repeat(level)} ${inner}\n\n` : `\n\n${inner}\n\n`;
  }

  if (tag === 'p') {
    const inner = childrenText().trim();
    if (!inner) return '';
    return `\n\n${inner}\n\n`;
  }

  if (tag === 'blockquote') {
    const inner = childrenText().trim();
    if (!inner) return '';
    if (mode === 'markdown') {
      const quoted = inner
        .split('\n')
        .map((line) => (line.trim() ? `> ${line}` : '>'))
        .join('\n');
      return `\n\n${quoted}\n\n`;
    }
    return `\n\n${inner}\n\n`;
  }

  if (tag === 'ul' || tag === 'ol') {
    const items: string[] = [];
    for (const child of Array.from(node.childNodes)) {
      if (isElement(child) && tagNameOf(child) === 'li') {
        items.push(serializeListItem(child, mode, listDepth, tag === 'ol'));
      }
    }
    if (!items.length) return '';
    return `\n\n${items.join('\n')}\n\n`;
  }

  if (tag === 'li') {
    const isOrdered = isElement(node.parentNode) && tagNameOf(node.parentNode) === 'ol';
    return serializeListItem(node, mode, listDepth, isOrdered);
  }

  if (tag === 'table' || tag === 'thead' || tag === 'tbody' || tag === 'tfoot') {
    return serializeTable(Array.from(node.childNodes), mode);
  }

  if (tag === 'tr') {
    return serializeTable(Array.from(node.childNodes), mode);
  }

  if (tag === 'th' || tag === 'td') {
    return childrenText().replace(/\r?\n/g, ' ').trim();
  }

  return childrenText();
}

function serializeListItem(li: Element, mode: 'markdown' | 'plain', depth: number, ordered: boolean): string {
  const indent = '  '.repeat(depth);
  const marker = ordered ? `${getOrderedListItemNumber(li)}. ` : '- ';
  const inlineParts: string[] = [];
  const nestedParts: string[] = [];

  for (const child of Array.from(li.childNodes)) {
    if (isElement(child) && (tagNameOf(child) === 'ul' || tagNameOf(child) === 'ol')) {
      const nested = serializeNode(child, mode, depth + 1).trim();
      if (nested) nestedParts.push(nested);
    } else if (isElement(child) && tagNameOf(child) === 'p') {
      const pText = Array.from(child.childNodes)
        .map((c) => serializeNode(c, mode, depth))
        .join('')
        .trim();
      if (pText) inlineParts.push(pText);
    } else {
      inlineParts.push(serializeNode(child, mode, depth));
    }
  }

  const head = inlineParts.join('').replace(/\n{2,}/g, '\n').trim();
  const lines = [`${indent}${marker}${head}`];
  if (nestedParts.length) {
    lines.push(...nestedParts);
  }
  return lines.join('\n');
}

function extractAlignToken(cell: Element): string {
  const style = (cell.getAttribute?.('style') || '').toLowerCase();
  const align = (cell.getAttribute?.('align') || '').toLowerCase();
  const val = style.includes('center') || align === 'center'
    ? 'center'
    : style.includes('right') || align === 'right'
      ? 'right'
      : style.includes('left') || align === 'left'
        ? 'left'
        : '';
  if (val === 'center') return ':---:';
  if (val === 'right') return '---:';
  if (val === 'left') return ':---';
  return '---';
}

function isTableCell(node: Node): node is HTMLElement {
  return isElement(node) && (tagNameOf(node) === 'td' || tagNameOf(node) === 'th');
}

interface TableRow {
  cells: HTMLElement[];
  group: Node | null;
}

// A merged cell contributes its text once, in the top-left position. Keep
// placeholders for all covered positions in TSV and Markdown pipe tables.
function expandTableRows(rows: TableRow[]): Array<Array<HTMLElement | null>> {
  const grid: Array<Array<HTMLElement | null>> = [];
  // As in markdown-it, bound the number of synthetic cells. For an extreme
  // span, fall back to the physical cells rather than losing their text.
  const widthLimit = (100000 + rows.reduce((n, row) => n + row.cells.length, 0)) / rows.length;
  let width = 0;
  const occupied: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row: Array<HTMLElement | null> = [];
    if (rows[i].group !== rows[i - 1]?.group) occupied.length = 0;
    for (const cell of rows[i].cells) {
      while (occupied[row.length] > i) row.push(null);
      const cols = tableSpan('colspan', cell.getAttribute('colspan'));
      const height = tableSpan('rowspan', cell.getAttribute('rowspan'));
      if (row.length + cols > widthLimit) return rows.map(r => r.cells);
      for (let j = 0; j < cols; j++) {
        occupied[row.length] = height ? i + height : rows.length;
        row.push(j === 0 ? cell : null);
      }
    }
    width = Math.max(width, row.length);
    grid.push(row);
  }
  for (const row of grid) while (row.length < width) row.push(null);
  return grid;
}

function serializeTable(nodes: Node[], mode: 'markdown' | 'plain'): string {
  const cells = nodes.filter(isTableCell);
  const rows: TableRow[] = [];
  let caption = '';
  const collect = (parts: Node[]) => {
    for (const child of parts) {
      if (!isElement(child)) continue;
      const tag = tagNameOf(child);
      if (tag === 'caption') caption = serializeNode(child, mode).trim();
      if (tag === 'tr') rows.push({ cells: Array.from(child.childNodes).filter(isTableCell), group: child.parentNode });
      if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') collect(Array.from(child.childNodes));
    }
  };
  if (cells.length) rows.push({ cells, group: null });
  else collect(nodes);
  if (!rows.length) return caption;

  const grid = expandTableRows(rows);
  const lines = grid.map(row => {
    const values = row.map(cell => cell ? serializeNode(cell, mode).replace(/\s+/g, ' ').trim() : '');
    return mode === 'markdown' ? `| ${values.map(escapeTableCell).join(' | ')} |` : values.join('\t');
  });
  if (mode === 'markdown' && !cells.length) {
    const align = grid[0].map(cell => cell ? extractAlignToken(cell) : '---');
    lines.splice(1, 0, `| ${align.join(' | ')} |`);
  }
  if (caption) lines.unshift(caption, '');
  return `\n\n${lines.join('\n')}\n\n`;
}

function normalizeOutput(text: string): string {
  // A leading or trailing tab represents an empty table cell.
  return text
    .replace(/\r\n/g, '\n')
    .replace(/ +\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^[ \n]+|[ \n]+$/g, '');
}

/**
 * Serializes a single DOM subtree (used directly by unit tests as well as full-block serialization).
 */
export function serializeFragmentNode(node: Node, mode: 'markdown' | 'plain'): string {
  return normalizeOutput(serializeNode(node, mode, 0));
}

function hasMeaningfulTextOutsidePill(root: Element): { first: Node | null; last: Node | null } {
  let first: Node | null = null;
  let last: Node | null = null;
  const walk = (n: Node) => {
    if (isElement(n)) {
      if (shouldSkipElement(n)) return;
      if (extractMathInfo(n)) {
        if (!first) first = n;
        last = n;
        return;
      }
      for (const child of Array.from(n.childNodes)) walk(child);
      return;
    }
    if (isText(n) && (n.textContent || '').trim().length > 0) {
      if (!first) first = n;
      last = n;
    }
  };
  walk(root);
  return { first, last };
}

const RANGE_START_TO_START = typeof Range !== 'undefined' ? Range.START_TO_START : 0;
const RANGE_END_TO_END = typeof Range !== 'undefined' ? Range.END_TO_END : 2;

function cloneRangeContentForBlock(
  range: Range,
  article: HTMLElement
): {
  fragment: DocumentFragment | HTMLElement;
  isFullBlock: boolean;
  startInBlock: boolean;
  endInBlock: boolean;
  firstStartNode: Node | null;
} {
  const doc = article.ownerDocument;
  const blockRange = doc.createRange();
  blockRange.selectNodeContents(article);
  // Exclude trailing `.zmt-page-pill` button from full-block bounds
  const { first, last } = hasMeaningfulTextOutsidePill(article);
  if (first && last) {
    blockRange.setStartBefore(first);
    blockRange.setEndAfter(last);
  }

  const startsBeforeOrAt = range.compareBoundaryPoints(RANGE_START_TO_START, blockRange) <= 0;
  const endsAfterOrAt = range.compareBoundaryPoints(RANGE_END_TO_END, blockRange) >= 0;

  if (startsBeforeOrAt && endsAfterOrAt) {
    return {
      fragment: article,
      isFullBlock: true,
      startInBlock: false,
      endInBlock: false,
      firstStartNode: first,
    };
  }

  const clipped = doc.createRange();
  clipped.setStart(
    startsBeforeOrAt ? blockRange.startContainer : range.startContainer,
    startsBeforeOrAt ? blockRange.startOffset : range.startOffset
  );
  clipped.setEnd(
    endsAfterOrAt ? blockRange.endContainer : range.endContainer,
    endsAfterOrAt ? blockRange.endOffset : range.endOffset
  );

  // If selection sits strictly inside a single `<li>`, `<h1>..<h6>`, or `<td>/<th>`, preserve ancestor semantics.
  const fragment = clipped.cloneContents();
  return {
    fragment,
    isFullBlock: false,
    startInBlock: !startsBeforeOrAt,
    endInBlock: !endsAfterOrAt,
    firstStartNode: clipped.startContainer,
  };
}

function serializePartialBlockWithContext(
  range: Range,
  article: HTMLElement,
  fragment: DocumentFragment,
  mode: 'markdown' | 'plain',
  startInBlock: boolean
): string {
  const rawNodes = Array.from(fragment.childNodes);
  // Special case: selection clipped strictly inside a single heading
  const startHeading = findHeadingAncestor(range.startContainer, article);
  const endHeading = findHeadingAncestor(range.endContainer, article);
  if (startHeading && endHeading && startHeading.el === endHeading.el) {
    const inner = rawNodes.map((n) => serializeNode(n, mode, 0)).join('').trim();
    if (!inner) return '';
    if (mode === 'markdown' && !startInBlock) {
      return `${'#'.repeat(startHeading.level)} ${inner}`;
    }
    return inner;
  }

  // Special case: selection clipped strictly inside a single table cell
  const startCell = findAncestor(range.startContainer, 'td', article) ?? findAncestor(range.startContainer, 'th', article);
  const endCell = findAncestor(range.endContainer, 'td', article) ?? findAncestor(range.endContainer, 'th', article);
  if (startCell && endCell && startCell === endCell) {
    return rawNodes.map((n) => serializeNode(n, mode, 0)).join('').replace(/\r?\n/g, ' ').trim();
  }

  // cloneContents omits the common ancestor, which may be a row, a row
  // group, or the entire table when the selection crosses header and body.
  const parts = rawNodes.filter(node => !isText(node) || node.textContent?.trim());
  if (parts.length && parts.every(node => isElement(node) && /^(?:td|th|tr|thead|tbody|tfoot|caption)$/.test(tagNameOf(node)))) {
    return normalizeOutput(serializeTable(parts, mode));
  }

  // Special case: selection clipped strictly inside a single `<li>`
  const startLi = findAncestor(range.startContainer, 'li', article);
  const endLi = findAncestor(range.endContainer, 'li', article);
  if (startLi && endLi && startLi === endLi) {
    const inner = rawNodes.map((n) => serializeNode(n, mode, 0)).join('').trim();
    if (!inner) return '';
    if (startInBlock) return inner;
    const isOrdered = isElement(startLi.parentNode) && tagNameOf(startLi.parentNode) === 'ol';
    const depth = getListDepth(startLi, article);
    const indent = '  '.repeat(depth);
    const marker = isOrdered ? `${getOrderedListItemNumber(startLi)}. ` : '- ';
    return `${indent}${marker}${inner}`;
  }

  // Special case: selection clipped strictly inside a `<pre><code>`
  const startPre = findAncestor(range.startContainer, 'pre', article);
  const endPre = findAncestor(range.endContainer, 'pre', article);
  if (startPre && endPre && startPre === endPre) {
    const inner = (fragment.textContent ?? '').replace(/\n$/, '');
    if (!inner) return '';
    if (mode === 'markdown' && !startInBlock) {
      const codeEl = Array.from(startPre.childNodes).find((c) => isElement(c) && tagNameOf(c) === 'code') as HTMLElement | undefined;
      const langMatch = (codeEl?.getAttribute?.('class') || '').match(/language-([A-Za-z0-9_+-]+)/);
      const lang = langMatch ? langMatch[1] : '';
      const fence = getFenceForCode(inner);
      return `${fence}${lang}\n${inner}\n${fence}`;
    }
    return inner;
  }

  // Resolve the first live `<li>` touched by the selection so cloned subsets of `<ol>` keep true numbering
  const resolveFirstLiveLi = (): HTMLElement | null => {
    const direct = findAncestor(range.startContainer, 'li', article);
    if (direct) return direct;
    if (isElement(range.startContainer)) {
      const t = tagNameOf(range.startContainer);
      if (t === 'li') return range.startContainer;
      if (t === 'ol' || t === 'ul') {
        const child = range.startContainer.childNodes[range.startOffset];
        if (isElement(child) && tagNameOf(child) === 'li') return child;
        for (let i = range.startOffset; i < range.startContainer.childNodes.length; i++) {
          const c = range.startContainer.childNodes[i];
          if (isElement(c) && tagNameOf(c) === 'li') return c;
        }
      }
    }
    return null;
  };

  // Special case: cloned fragment contains bare `<li>` items OR a single cloned `<ol>`/`<ul>` subset
  const hasBareLi = rawNodes.some((n) => isElement(n) && tagNameOf(n) === 'li');
  const singleListEl =
    rawNodes.length === 1 &&
    isElement(rawNodes[0]) &&
    (tagNameOf(rawNodes[0]) === 'ol' || tagNameOf(rawNodes[0]) === 'ul')
      ? (rawNodes[0] as HTMLElement)
      : null;

  if (hasBareLi || singleListEl) {
    const firstLi = resolveFirstLiveLi();
    const liveParentList = firstLi?.parentNode && isElement(firstLi.parentNode) ? firstLi.parentNode : null;
    const isOrdered = Boolean(
      (singleListEl && tagNameOf(singleListEl) === 'ol') ||
      (liveParentList && tagNameOf(liveParentList) === 'ol')
    );
    let nextNum = firstLi && isOrdered ? getOrderedListItemNumber(firstLi) : 1;
    const depth = firstLi ? getListDepth(firstLi, article) : 0;
    const indent = '  '.repeat(depth);
    const iterNodes = singleListEl ? Array.from(singleListEl.childNodes) : rawNodes;
    const lines: string[] = [];
    for (const child of iterNodes) {
      if (isElement(child) && tagNameOf(child) === 'li') {
        const marker = isOrdered ? `${nextNum++}. ` : '- ';
        const inline = Array.from(child.childNodes)
          .map((c) => serializeNode(c, mode, depth + 1))
          .join('')
          .replace(/\n{2,}/g, '\n')
          .trim();
        lines.push(`${indent}${marker}${inline}`);
      } else {
        const other = serializeNode(child, mode, depth).trim();
        if (other) lines.push(other);
      }
    }
    return normalizeOutput(lines.join('\n'));
  }

  // General case: check if inside a blockquote when selecting full start
  let text = normalizeOutput(rawNodes.map((n) => serializeNode(n, mode, 0)).join(''));
  if (!text) return '';
  if (mode === 'markdown' && !startInBlock && findAncestor(range.startContainer, 'blockquote', article)) {
    if (!text.startsWith('>')) {
      text = text.split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n');
    }
  }
  return text;
}

/**
 * Extracts both clean plain text and Markdown (+ LaTeX source) for a DOM selection range
 * spanning one or more `.zmt-block` articles inside the preview panel.
 */
export function extractSelectionFormats(
  rawRange: Range,
  contentEl: HTMLElement,
  blockSources: ReadonlyMap<string, string>
): { plainText: string; markdown: string } {
  const range = normalizeMathSelectionRange(rawRange, contentEl);
  const articles = Array.from(contentEl.querySelectorAll('.zmt-block')) as HTMLElement[];

  const plainParts: string[] = [];
  const mdParts: string[] = [];

  for (const article of articles) {
    if (article.classList?.contains('zmt-block-pending')) continue;
    let intersects = false;
    try {
      intersects = range.intersectsNode(article);
    } catch {
      intersects = false;
    }
    if (!intersects) continue;

    const info = cloneRangeContentForBlock(range, article);
    const blockId = article.dataset?.blockId || article.getAttribute?.('data-block-id') || '';

    if (info.isFullBlock) {
      const plainBlock = normalizeOutput(serializeNode(article, 'plain', 0));
      const mdRaw = blockId ? blockSources.get(blockId) : undefined;
      const mdBlock = mdRaw !== undefined ? mdRaw.trim() : normalizeOutput(serializeNode(article, 'markdown', 0));
      if (plainBlock) plainParts.push(plainBlock);
      if (mdBlock) mdParts.push(mdBlock);
    } else {
      const frag = info.fragment as DocumentFragment;
      const clippedRange = article.ownerDocument.createRange();
      const blockRange = article.ownerDocument.createRange();
      blockRange.selectNodeContents(article);
      const { first, last } = hasMeaningfulTextOutsidePill(article);
      if (first && last) {
        blockRange.setStartBefore(first);
        blockRange.setEndAfter(last);
      }
      const startsBefore = range.compareBoundaryPoints(RANGE_START_TO_START, blockRange) <= 0;
      const endsAfter = range.compareBoundaryPoints(RANGE_END_TO_END, blockRange) >= 0;
      clippedRange.setStart(
        startsBefore ? blockRange.startContainer : range.startContainer,
        startsBefore ? blockRange.startOffset : range.startOffset
      );
      clippedRange.setEnd(
        endsAfter ? blockRange.endContainer : range.endContainer,
        endsAfter ? blockRange.endOffset : range.endOffset
      );

      const plainBlock = serializePartialBlockWithContext(clippedRange, article, frag, 'plain', info.startInBlock);
      const mdBlock = serializePartialBlockWithContext(clippedRange, article, frag, 'markdown', info.startInBlock);
      if (plainBlock) plainParts.push(plainBlock);
      if (mdBlock) mdParts.push(mdBlock);
    }
  }

  return {
    plainText: plainParts.join('\n\n'),
    markdown: mdParts.join('\n\n').trim(),
  };
}
