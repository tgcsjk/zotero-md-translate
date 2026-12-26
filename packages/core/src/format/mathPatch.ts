import { scanHtmlTables } from './htmlTable.js';

export interface MathSpan {
  index: number;
  kind: 'inline' | 'block';
  delimiter: '$' | '$$';
  start: number;
  end: number;
  rawMatch: string;
  tex: string;
}

export interface MathSpanTarget {
  mathIndex?: number;
  tex: string;
  kind: 'inline' | 'block';
}

export interface ReplaceMathResult {
  markdown: string;
  span: MathSpan;
  replacement: string;
}

function normalizeTexWhitespace(tex: string): string {
  return tex.replace(/\s+/g, ' ').trim();
}

function stripOuterCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:latex|tex|math|markdown|md)?\s*\r?\n([\s\S]*?)\r?\n?```$/i);
  return match ? match[1].trim() : trimmed;
}

/**
 * Cleans model-returned LaTeX expression so it contains only inner TeX (no `$`/`$$` or code fences).
 */
export function sanitizeRepairedTex(raw: string, kind: 'inline' | 'block'): string {
  let s = stripOuterCodeFences(raw);
  // Strip accidental outer math delimiters
  for (let pass = 0; pass < 2; pass++) {
    if (s.startsWith('$$') && s.endsWith('$$') && s.length >= 4) {
      s = s.slice(2, -2).trim();
    } else if (s.startsWith('\\[') && s.endsWith('\\]') && s.length >= 4) {
      s = s.slice(2, -2).trim();
    } else if (s.startsWith('\\(') && s.endsWith('\\)') && s.length >= 4) {
      s = s.slice(2, -2).trim();
    } else if (s.startsWith('$') && s.endsWith('$') && s.length >= 2 && !s.startsWith('$$')) {
      // Ensure it is a single wrapping pair, not "$a$ + $b$"
      let depth = 0;
      let wrapsAll = true;
      for (let i = 1; i < s.length - 1; i++) {
        if (s[i] === '\\') {
          i++;
          continue;
        }
        if (s[i] === '$') {
          wrapsAll = false;
          break;
        }
        depth++;
      }
      if (wrapsAll && depth > 0) {
        s = s.slice(1, -1).trim();
      } else {
        break;
      }
    } else {
      break;
    }
  }
  if (kind === 'inline') {
    s = s.replace(/\s*\r?\n\s*/g, ' ').trim();
  } else {
    s = s.trim();
  }
  return s;
}

interface LineMeta {
  start: number;
  end: number; // excludes line ending
  nextStart: number; // includes line ending
  text: string;
}

function splitLinesWithOffsets(markdown: string): LineMeta[] {
  const lines: LineMeta[] = [];
  let pos = 0;
  while (pos < markdown.length) {
    let nl = markdown.indexOf('\n', pos);
    if (nl === -1) {
      lines.push({ start: pos, end: markdown.length, nextStart: markdown.length, text: markdown.slice(pos) });
      break;
    }
    const lineEnd = nl > pos && markdown[nl - 1] === '\r' ? nl - 1 : nl;
    lines.push({ start: pos, end: lineEnd, nextStart: nl + 1, text: markdown.slice(pos, lineEnd) });
    pos = nl + 1;
  }
  if (markdown.length === 0) return [];
  return lines;
}

function scanInlineMathInSegment(
  markdown: string,
  segStart: number,
  segEnd: number,
  out: MathSpan[]
): void {
  let pos = segStart;
  while (pos < segEnd) {
    const ch = markdown[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    // Skip inline backtick code spans
    if (ch === '`') {
      let ticks = 1;
      while (pos + ticks < segEnd && markdown[pos + ticks] === '`') ticks++;
      const closeFence = '`'.repeat(ticks);
      const closeIdx = markdown.indexOf(closeFence, pos + ticks);
      if (closeIdx !== -1 && closeIdx + ticks <= segEnd) {
        pos = closeIdx + ticks;
        continue;
      }
      pos += ticks;
      continue;
    }
    if (ch !== '$') {
      pos++;
      continue;
    }
    const isDouble = pos + 1 < segEnd && markdown[pos + 1] === '$';
    const delim: '$' | '$$' = isDouble ? '$$' : '$';
    const contentStart = pos + delim.length;
    if (contentStart >= segEnd) break;
    if (!isDouble && /\s/.test(markdown[contentStart])) {
      pos++;
      continue;
    }

    let scan = contentStart;
    let matched = false;
    while (scan < segEnd) {
      if (markdown[scan] === '\\') {
        scan += 2;
        continue;
      }
      if (isDouble && markdown[scan] === '$' && scan + 1 < segEnd && markdown[scan + 1] === '$') {
        const end = scan + 2;
        const rawMatch = markdown.slice(pos, end);
        const tex = markdown.slice(contentStart, scan).trim();
        out.push({
          index: out.length,
          kind: 'block',
          delimiter: '$$',
          start: pos,
          end,
          rawMatch,
          tex,
        });
        pos = end;
        matched = true;
        break;
      }
      if (!isDouble && markdown[scan] === '$') {
        const prev = markdown[scan - 1];
        const next = scan + 1 < segEnd ? markdown[scan + 1] : '';
        if (!/\s/.test(prev) && !/\d/.test(next)) {
          const end = scan + 1;
          const rawMatch = markdown.slice(pos, end);
          const tex = markdown.slice(contentStart, scan);
          out.push({
            index: out.length,
            kind: 'inline',
            delimiter: '$',
            start: pos,
            end,
            rawMatch,
            tex,
          });
          pos = end;
          matched = true;
          break;
        }
      }
      scan++;
    }
    if (!matched) {
      pos++;
    }
  }
}

/**
 * Scans Markdown math spans using the exact same rules as `installKatexPlugin`
 * so 0-based `span.index` aligns 1:1 with `data-zmt-math-index` in the preview DOM.
 */
export function scanMarkdownMathSpans(markdown: string): MathSpan[] {
  const runs = scanHtmlTables(markdown);
  if (!runs.size) return scanOutsideTables(markdown);
  // A dollar sign in an attribute is invisible. An unmatched one in a cell
  // must not consume the next cell's delimiter or shift its repair index.
  const spans: MathSpan[] = [];
  let cursor = 0;
  const appendProse = (end: number) => {
    if (end <= cursor) return;
    for (const span of scanOutsideTables(markdown.slice(cursor, end))) {
      spans.push({ ...span, index: spans.length, start: cursor + span.start, end: cursor + span.end });
    }
  };
  for (const run of runs.values()) {
    for (const table of run.tables) {
      appendProse(table.start);
      for (const { text } of table.tokens) {
        if (text) scanInlineMathInSegment(markdown, text.start, text.end, spans);
      }
      cursor = table.end;
    }
  }
  appendProse(markdown.length);
  return spans;
}

function scanOutsideTables(markdown: string): MathSpan[] {
  const spans: MathSpan[] = [];
  if (!markdown) return spans;

  const lines = splitLinesWithOffsets(markdown);
  let i = 0;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmedStart = line.text.replace(/^[ \t]+/, '');
    const indentLen = line.text.length - trimmedStart.length;

    // Handle fenced code blocks (``` or ~~~)
    if (inFence) {
      const closeMatch = trimmedStart.match(/^(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
      }
      i++;
      continue;
    }
    const openFence = trimmedStart.match(/^(`{3,}|~{3,})/);
    if (openFence && indentLen <= 3) {
      inFence = true;
      fenceChar = openFence[1][0];
      fenceLen = openFence[1].length;
      i++;
      continue;
    }

    // Handle block-level `$$...$$` matching `zmt_math_block`
    if (indentLen <= 3 && trimmedStart.startsWith('$$')) {
      const firstLineRest = trimmedStart.slice(2).trim();
      const blockStart = line.start + indentLen;

      if (firstLineRest.endsWith('$$') && firstLineRest.length >= 2) {
        const blockEnd = line.end;
        const content = firstLineRest.slice(0, -2).trim();
        spans.push({
          index: spans.length,
          kind: 'block',
          delimiter: '$$',
          start: blockStart,
          end: blockEnd,
          rawMatch: markdown.slice(blockStart, blockEnd),
          tex: content,
        });
        i++;
        continue;
      }

      let foundIdx = -1;
      let lastContent = '';
      for (let j = i + 1; j < lines.length; j++) {
        const candTrim = lines[j].text.trim();
        if (candTrim.endsWith('$$')) {
          foundIdx = j;
          lastContent = candTrim.slice(0, -2).trim();
          break;
        }
      }
      if (foundIdx !== -1) {
        const blockEnd = lines[foundIdx].end;
        const middle = foundIdx > i + 1
          ? markdown.slice(lines[i + 1].start, lines[foundIdx].start).trimEnd()
          : '';
        const full = [firstLineRest, middle, lastContent].filter(Boolean).join('\n').trim();
        spans.push({
          index: spans.length,
          kind: 'block',
          delimiter: '$$',
          start: blockStart,
          end: blockEnd,
          rawMatch: markdown.slice(blockStart, blockEnd),
          tex: full,
        });
        i = foundIdx + 1;
        continue;
      }
    }

    // Markdown-it scans inline expressions across soft breaks within a paragraph.
    let last = i;
    while (last + 1 < lines.length && lines[last].text.trim() &&
      lines[last + 1].text.trim() && !/^\s*(?:`{3,}|~{3,}|\$\$|#{1,6}\s|>|[-+*]\s|\d+[.)]\s)/.test(lines[last + 1].text)) {
      last++;
    }
    scanInlineMathInSegment(markdown, line.start, lines[last].end, spans);
    i = last + 1;
  }

  return spans;
}

/**
 * Replaces a single math span inside a block's Markdown without touching any surrounding prose.
 */
export function replaceMathSpanInBlock(
  blockMarkdown: string,
  target: MathSpanTarget,
  fixedTex: string
): ReplaceMathResult | null {
  const spans = scanMarkdownMathSpans(blockMarkdown);
  if (spans.length === 0) return null;

  const targetNorm = normalizeTexWhitespace(target.tex);
  const candidates = spans.filter(s => s.kind === target.kind && normalizeTexWhitespace(s.tex) === targetNorm);
  const chosen = target.mathIndex === undefined
    ? (candidates.length === 1 ? candidates[0] : undefined)
    : candidates.find(s => s.index === target.mathIndex);
  if (!chosen) return null;

  const cleaned = sanitizeRepairedTex(fixedTex, chosen.kind);
  if (!cleaned) return null;

  let replacement: string;
  if (chosen.delimiter === '$') {
    replacement = `$${cleaned}$`;
  } else {
    replacement = chosen.rawMatch.includes('\n') ? `$$\n${cleaned}\n$$` : `$$${cleaned}$$`;
  }

  const markdown =
    blockMarkdown.slice(0, chosen.start) + replacement + blockMarkdown.slice(chosen.end);
  const verified = scanMarkdownMathSpans(markdown);
  if (verified.length !== spans.length || verified[chosen.index]?.kind !== chosen.kind ||
      normalizeTexWhitespace(verified[chosen.index].tex) !== normalizeTexWhitespace(cleaned)) return null;
  return { markdown, span: chosen, replacement };
}

const LATEX_SNIPPET_RE =
  /\\(?:frac|dfrac|tfrac|cfrac|mathrm|mathbf|mathsf|mathit|mathcal|mathbb|mathfrak|mathscr|text|textrm|textbf|vec|Vec|left|right|begin|end|sum|int|iint|oint|prod|sqrt|alpha|beta|gamma|delta|Delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|Lambda|mu|nu|xi|Xi|pi|Pi|rho|sigma|Sigma|tau|upsilon|phi|varphi|Phi|chi|psi|Psi|omega|Omega|perp|parallel|approx|equiv|sim|simeq|times|cdot|pm|mp|leq|geq|neq|infty|partial|nabla|hat|bar|tilde|overline|underline|tag|boldsymbol|bm|operatorname|langle|rangle|subset|subseteq|in|notin|to|rightarrow|leftarrow|Rightarrow)\b|[_^]\{[^}]*\}?/;

/**
 * Detects whether a plain/raw selected snippet likely contains broken or unrendered LaTeX math
 * (e.g. unclosed `$`, `$ x $` with stray inner whitespace, or bare LaTeX commands).
 */
export function looksLikeBrokenLatexSnippet(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 1200) return false;
  if (t.includes('$')) return true;
  return LATEX_SNIPPET_RE.test(t);
}

// Preserve every character between formulas, including units, punctuation and negations.
// Also recognize the common malformed "$ x $" form, which the renderer rejects.
function surroundingText(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (const m of text.matchAll(/(?<!\\)(\${1,2})((?:\\.|[^$\\])+?)\1/g)) {
    parts.push(text.slice(start, m.index));
    start = m.index! + m[0].length;
  }
  return [...parts, text.slice(start)];
}

function commonSuffixOverlap(haystackLeft: string, hintBefore: string): number {
  const a = haystackLeft.trimEnd();
  const b = hintBefore.trimEnd();
  const max = Math.min(a.length, b.length, 48);
  let score = 0;
  for (let i = 1; i <= max; i++) {
    if (a[a.length - i] === b[b.length - i]) score++;
    else break;
  }
  return score;
}

function commonPrefixOverlap(haystackRight: string, hintAfter: string): number {
  const a = haystackRight.trimStart();
  const b = hintAfter.trimStart();
  const max = Math.min(a.length, b.length, 48);
  let score = 0;
  for (let i = 0; i < max; i++) {
    if (a[i] === b[i]) score++;
    else break;
  }
  return score;
}

/** Reject ambiguous selections and any changes outside the selected formulas. */
export function replaceRawFormulaSnippetInBlock(
  blockMarkdown: string,
  rawSnippet: string,
  fixedSnippet: string,
  hints?: { before?: string; after?: string }
): { markdown: string; start: number; end: number } | null {
  const needle = rawSnippet.trim();
  const fixed = stripOuterCodeFences(fixedSnippet).trim();
  if (!needle || !fixed) return null;

  const hits: number[] = [];
  let searchFrom = 0;
  while (searchFrom <= blockMarkdown.length - needle.length) {
    const idx = blockMarkdown.indexOf(needle, searchFrom);
    if (idx === -1) break;
    hits.push(idx);
    searchFrom = idx + 1;
  }
  if (hits.length === 0) return null;

  let chosenStart = hits[0];
  if (hits.length > 1) {
    if (!hints?.before && !hints?.after) return null;
    let bestScore = 0;
    let tied = false;
    for (const h of hits) {
      const sBefore = hints.before ? commonSuffixOverlap(blockMarkdown.slice(0, h), hints.before) : 0;
      const sAfter = hints.after
        ? commonPrefixOverlap(blockMarkdown.slice(h + needle.length), hints.after)
        : 0;
      const total = sBefore + sAfter;
      if (total > bestScore) {
        bestScore = total;
        chosenStart = h;
        tied = false;
      } else if (total === bestScore) tied = true;
    }
    if (tied || !bestScore) return null;
  }

  const spans = scanMarkdownMathSpans(fixed);
  if (!spans.length || spans.some(s => !s.tex.trim())) return null;
  const before = surroundingText(needle);
  const after = surroundingText(fixed);
  if (before.length === 1) {
    // Undelimited or unbalanced TeX: allow wrapping, never guess how much is prose.
    if (fixed.replace(/\$/g, '').trim() !== needle.replace(/\$/g, '').trim()) return null;
  } else if (after.length !== spans.length + 1 || JSON.stringify(before) !== JSON.stringify(after)) return null;
  if (after.some(part => /(?<!\\)\$(?!\d)/.test(part))) return null;

  const end = chosenStart + needle.length;
  return {
    markdown: blockMarkdown.slice(0, chosenStart) + fixed + blockMarkdown.slice(end),
    start: chosenStart,
    end,
  };
}
