// A small, balanced grammar shared by fallback block detection, math repair
// and the panel. Keep source offsets, never raw tags or arbitrary attributes.
const children: Record<string, readonly string[]> = {
  table: ['caption', 'colgroup', 'thead', 'tbody', 'tfoot', 'tr'],
  colgroup: ['col'],
  thead: ['tr'], tbody: ['tr'], tfoot: ['tr'],
  tr: ['td', 'th'],
};

interface TableToken {
  tag: string;
  nesting: 1 | -1 | 0;
  attrs?: [string, string][];
  text?: { start: number; end: number };
}

interface HtmlTable {
  start: number;
  end: number;
  tokens: TableToken[];
}

export interface HtmlTableRun {
  endLine: number;
  tables: HtmlTable[];
}

export function tableSpan(name: 'rowspan' | 'colspan', value: string | null): number {
  if (!value || !/^\d{1,5}$/.test(value)) return 1;
  const span = Number(value);
  // HTML rowspan=0 extends to the end of its row group.
  if (name === 'rowspan') return span <= 65534 ? span : 1;
  return span > 0 && span <= 1000 ? span : 1;
}

function cellSpans(raw: string): [string, string][] {
  const attrs: [string, string][] = [];
  for (const m of raw.matchAll(/([^\s="'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'/]+)))?/g)) {
    const name = m[1].toLowerCase();
    if (name !== 'colspan' && name !== 'rowspan') continue;
    const span = tableSpan(name, (m[2] ?? m[3] ?? m[4] ?? '').trim());
    if (span !== 1 && !attrs.some(([key]) => key === name)) attrs.push([name, String(span)]);
  }
  return attrs;
}

function limitMergedCells(merged: TableToken[], rows: number): void {
  // Bound expansion before Gecko lays the table out. For rowspan=0 the
  // number of rows in the entire table is a conservative upper bound.
  let budget = 100000;
  for (const cell of merged) {
    const cost = cell.attrs!.reduce((n, [, value]) => n * (Number(value) || rows), 1) - 1;
    if (cost > budget) delete cell.attrs;
    else budget -= cost;
  }
}

function readTable(source: string, start: number): HtmlTable | undefined {
  const atTag = /<(\/?)(table|caption|colgroup|col|thead|tbody|tfoot|tr|td|th)(?=[\s/>])((?:[^<>"']|"[^"<>]*"|'[^'<>]*')*)>/iy;
  const nextTag = new RegExp(atTag.source, 'gi');
  const tokens: TableToken[] = [];
  const merged: TableToken[] = [];
  const stack: string[] = [];
  let hasCell = false;
  let rows = 0;
  let pos = start;
  while (pos < source.length && tokens.length < 100000) {
    const from = pos;
    const parent = stack[stack.length - 1];
    const inCell = parent === 'td' || parent === 'th' || parent === 'caption';
    // Fail at the current tag instead of scanning the entire remaining
    // document repeatedly for malformed opening tags.
    const tags = inCell ? nextTag : atTag;
    if (!inCell) while (pos < source.length && /\s/.test(source[pos])) pos++;
    tags.lastIndex = pos;
    const hit = tags.exec(source);
    if (!hit) return;
    pos = tags.lastIndex;
    const tag = hit[2].toLowerCase();
    if (inCell) tokens.push({ tag: '', nesting: 0, text: { start: from, end: hit.index } });
    if (hit[1]) {
      if (stack.pop() !== tag || hit[3].trim()) return;
      tokens.push({ tag, nesting: -1 });
      if (tag === 'table') {
        if (!hasCell) return;
        limitMergedCells(merged, rows);
        return { start, tokens, end: pos };
      }
      continue;
    }
    if (parent ? !children[parent]?.includes(tag) : tag !== 'table') return;
    if (tag === 'col') {
      tokens.push({ tag, nesting: 0 });
      continue;
    }
    if (tag === 'tr') rows++;
    const token: TableToken = { tag, nesting: 1 };
    if (tag === 'td' || tag === 'th') {
      hasCell = true;
      const attrs = hit[3] ? cellSpans(hit[3]) : [];
      if (attrs.length) {
        token.attrs = attrs;
        merged.push(token);
      }
    }
    tokens.push(token);
    stack.push(tag);
  }
}

// Tables may have captions on the same line or follow one another with no
// newline. Group them by starting line for Markdown's block parser.
export function scanHtmlTables(source: string): Map<number, HtmlTableRun> {
  const runs = new Map<number, HtmlTableRun>();
  if (!/<table(?=[\s>])/i.test(source)) return runs;
  let fence = '';
  let inMath = false;
  let line = 0;
  const lineEnd = (from: number) => {
    const nl = source.indexOf('\n', from);
    return nl < 0 ? source.length : nl;
  };
  for (let start = 0, end = 0; start < source.length; start = end + 1, line++) {
    end = lineEnd(start);
    const text = source.slice(start, end);
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(text);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
      continue;
    }
    if (marker && !inMath) { fence = marker[1]; continue; }
    if (/^\s*\$\$\s*$/.test(text)) { inMath = !inMath; continue; }
    if (inMath || /^(?:    |\t)/.test(text)) continue;

    const first = line;
    const tables: HtmlTable[] = [];
    let cursor = start;
    while (cursor < end) {
      const offset = source.slice(cursor, end).search(/<table(?=[\s>]|$)/i);
      if (offset < 0) break;
      const prefix = source.slice(cursor, cursor + offset);
      if (prefix.includes('`') || prefix.endsWith('\\')) break;
      const table = readTable(source, cursor + offset);
      if (!table) break;
      tables.push(table);
      cursor = table.end;
      while (cursor > end) { end = lineEnd(end + 1); line++; }
    }
    if (tables.length) runs.set(first, { endLine: line, tables });
  }
  return runs;
}
