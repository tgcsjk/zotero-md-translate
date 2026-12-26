import type { BBox, SourceBlock } from '../types.js';

const FIGURE_HEAD =
  /(?:(?:extended\s+data|supplementary|supplemental|supporting)\s+)?(?:fig(?:ure)?s?\.?|scheme|plate|chart)\s*(?:[A-Z]?\d+[a-z]?|[IVXLCDM]+)(?:\s*[:：.|—–\-]|\s+|$)|(?:扩展数据|补充|附)?图\s*[A-Za-z]?\d+(?:\s*[:：.|—–\-]|\s|$)/i;

export const FIGURE_CAPTION_HEAD_RE = new RegExp('^(?:' + FIGURE_HEAD.source + ')', 'i');
export const TABLE_CAPTION_HEAD_RE =
  /^(?:(?:extended\s+data|supplementary|supplemental|supporting)\s+)?table\s*(?:[A-Z]?\d+[a-z]?|[IVXLCDM]+)(?:\s*[:：.|—–\-]|\s+)|^(?:扩展数据|补充|附)?表\s*[A-Za-z]?\d+(?:\s*[:：.|—–\-]|\s|$)/i;

// Match only a whole marker. A trailing digit may be a tick merged into "(a2)" by OCR.
const PANEL = /^(?:[(（\[]\s*([a-z]\d{0,2}|i{2,3}|iv|vi{1,3}|ix)\s*[)）\]]\d{0,2}|([a-z]\d{0,2})[)）\].]|([a-z]))$/i;

function panelKey(text: string): string | undefined {
  const marker = PANEL.exec(text);
  if (marker) return (marker[1] || marker[2] || marker[3]).toLowerCase();
}

// A short panel title ending in a marker can also be the first line of an image caption.
// Never match "Fig. 2(a)", an enumeration followed by prose, or a sentence.
function panelTitleKey(line: string): string | undefined {
  if (line.length > 72 || /\b(?:fig(?:ure)?s?|table|appendix|section|see|we|is|are|in|as|from|and|or)\b|[图表]/i.test(line)) return;
  const title = /^([\p{L}\d][\p{L}\d −\-+/]*?)\s*([(（\[].*)$/u.exec(line);
  if (title && title[1].split(/\s+/).length <= 6) return panelKey(title[2]);
}

function isFigureSublabelLine(t: string): boolean {
  if (panelKey(t) || /^[(\[]?[A-Za-z]\s*[,/&–—-]\s*[A-Za-z][)\]]?$/.test(t)) return true;
  if (/^(?:\d{1,2}|[一丨丶丿乙—–\-_|｜/\\「」『』\[\](){}.,:;•·~+*=<>°′″]+)$/.test(t)) return true;

  // Math-only axis labels with optional unit, e.g. "$B _ { \perp }$ (T)"
  if (/\$[^$]+\$/.test(t)) {
    const stripped = t
      .replace(/\$[^$]*\$/g, ' ')
      .replace(/<\/?(?:sup|sub)>/gi, ' ')
      .replace(/\([A-Za-z0-9μµΩÅ°/%^.\-/\s]{1,12}\)/g, ' ');
    if (!/\p{L}/u.test(stripped)) return true;
  }
  return false;
}

function isContextualPlotTagLine(t: string): boolean {
  if (isFigureSublabelLine(t)) return true;
  if (/^[A-Za-z]{1,3}[-_]?\d{1,3}[A-Za-z]?$/.test(t)) return true;
  if (/^\d+(?:\.\d+)?\s*(?:nm|μm|µm|um|mm|cm|pm|Å|mK|K|T|mT|V|mV|eV|meV|GHz|MHz|kHz|Hz)$/i.test(t)) {
    return true;
  }
  return t.length <= 32 &&
    /^[A-Za-zΔδεαβγθφμνρσΩ][A-Za-z0-9_/\\^()₀-₉⁰-⁹.\s]{0,12}\s*[=≈<>]\s*[-+]?\d[\d.,eE×x^−\-]*\s*[A-Za-zμµΩÅ/%·\-]{0,10}$/u.test(t);
}

export function cleanFigureCaptionText(src: string, pageHasSubstantiveCaption: boolean): string {
  const text = src.trim();
  const header = FIGURE_HEAD.exec(text);
  if (header) {
    // Only inspect material BEFORE the very first caption. Standalone "(a)" or
    // math on later lines can be essential to the caption, including its footnotes.
    // Whitespace by itself does not distinguish "(a) Fig. 1 shows ..." from
    // an ordinary enumeration, particularly in a split caption.
    if (/\s$/.test(header[0]) && !text.slice(0, header.index).includes('\n')) return text;
    const prefix = text.slice(0, header.index).trim();
    if (prefix && prefix.split(/\r?\n/).every((line) =>
      !line.trim() || isContextualPlotTagLine(line.trim()) || panelTitleKey(line.trim())
    )) return text.slice(header.index);
    return text;
  }
  if (TABLE_CAPTION_HEAD_RE.test(text)) return text;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (pageHasSubstantiveCaption && lines.every(isContextualPlotTagLine)) return '';
  const first = lines.findIndex((line) => !isFigureSublabelLine(line));
  if (first < 0) return '';
  // With no numbered heading, "(a)\nMeasured spectrum ..." is a caption
  // continuation, even though its marker happens to be on a separate line.
  const explicit = lines.slice(0, first).findIndex((line) => panelKey(line) && line.length > 1);
  return explicit >= 0 ? lines.slice(explicit).join('\n') : lines.slice(first).join('\n');
}

interface PlotFragment {
  block: SourceBlock;
  key?: string;
  title?: boolean;
}

function plotFragment(block: SourceBlock): PlotFragment | undefined {
  const text = block.src.trim();
  if (!text || text.length > 160 || block.role || block.level) return;
  if (!['text', 'other', 'equation', 'figure_caption'].includes(block.type)) return;
  const inner = text.replace(/^\${1,2}([\s\S]*?)\${1,2}$/, '$1').trim();
  if (/\r|\n|\\(?:tag|label|begin)\b|\\{2}|[（(]\s*\d+[a-z]?\s*[)）]$/i.test(inner)) return;
  // A lone math variable is not evidence for a panel marker.
  const key = (block.type === 'equation' || text.startsWith('$')) && inner.length === 1
    ? undefined : panelKey(inner);
  if (key) return { block, key };
  const title = panelTitleKey(text);
  if (title) return { block, key: title, title: true };
  if (block.type === 'equation' || isContextualPlotTagLine(text)) return { block };
}

// All coordinates are normalized to a 1000 × 1000 page. An image block's box
// may encompass its panels, or may contain just the caption below the panels.
function atPlotHeight(box: BBox, caption: BBox): boolean {
  return box[2] > box[0] && box[3] > box[1] && box[3] - box[1] <= 40 &&
    box[3] <= caption[3] && caption[1] - box[3] <= 420;
}

function aboveCaption(box: BBox, caption: BBox): boolean {
  const x = (box[0] + box[2]) / 2;
  return atPlotHeight(box, caption) && x >= caption[0] - 12 && x <= caption[2] + 12;
}

function sameRow(a: BBox, b: BBox): boolean {
  const overlap = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return overlap >= Math.min(a[3] - a[1], b[3] - b[1]) / 2;
}

function mentionsPanel(caption: string, key: string): boolean {
  return new RegExp('[(（\\[]\\s*' + key + '\\s*[)）\\]]', 'i').test(caption);
}

// For untyped captions, avoid confusing a legitimate list item or figure
// reference with an OCR prefix. Require the header delimiter and independent
// evidence from other panels in the same uninterrupted run.
function plainCaption(block: SourceBlock, adjacent: PlotFragment[]): string | undefined {
  if (block.level || (block.type !== 'text' && block.type !== 'other')) return;
  const text = block.src.trim();
  const header = FIGURE_HEAD.exec(text);
  if (!header || !/[:：.|—–\-]$/.test(header[0])) return;
  if (!header.index) return text;
  if (!adjacent.length || header.index > 80) return;
  const prefix = text.slice(0, header.index).trim();
  const key = panelKey(prefix) ?? panelTitleKey(prefix);
  if (!key) return;
  const caption = text.slice(header.index);
  const peers = adjacent.filter((f) => f.key && f.key !== key &&
    (!block.bbox || !f.block.bbox || aboveCaption(f.block.bbox, block.bbox)));
  if (peers.some((f) => (f.block.bbox && block.bbox) || f.block.type === 'figure_caption' ||
    mentionsPanel(caption, f.key!)) || new Set(peers.map((f) => f.key)).size > 1) {
    return caption;
  }
}

function isSplitCaptionMarker(blocks: SourceBlock[], i: number): boolean {
  const marker = blocks[i];
  if (!panelKey(marker.src.trim())) return false;
  const prev = blocks[i - 1];
  const next = blocks[i + 1];
  if (prev?.type !== 'figure_caption' || next?.type !== 'figure_caption' ||
      prev.page !== marker.page || next.page !== marker.page || prev.role || next.role) return false;
  const rest = cleanFigureCaptionText(next.src, true);
  return !!rest && !FIGURE_CAPTION_HEAD_RE.test(rest) && !TABLE_CAPTION_HEAD_RE.test(rest) &&
    !!cleanFigureCaptionText(prev.src, true);
}

// Associate a compact annotation with its nearest label on the left BEFORE
// checking the caption's horizontal bounds. MinerU can report just the last
// image tile as the box for the caption of an entire multi-panel figure.
function annotationPairs(adjacent: PlotFragment[], box: BBox) {
  const labels = adjacent.filter(f => f.key && !f.title && f.block.bbox && atPlotHeight(f.block.bbox, box));
  const pairs = [];
  const matched = new Set<SourceBlock>();
  const ambiguous = new Set<SourceBlock>();
  for (const { block, key } of adjacent) {
    const tag = block.bbox;
    if (key || !tag || !atPlotHeight(tag, box) || tag[2] - tag[0] > 260) continue;
    let closest: PlotFragment | undefined;
    for (const marker of labels) {
      const label = marker.block.bbox!;
      const gap = tag[0] - label[2];
      if (gap < -5 || gap > 65 || !sameRow(label, tag)) continue;
      if (!closest || label[2] > closest.block.bbox![2]) closest = marker;
    }
    if (!closest) continue;
    if (matched.has(closest.block)) ambiguous.add(closest.block);
    matched.add(closest.block);
    pairs.push({ block, tag, marker: closest.block, label: closest.block.bbox!, key: closest.key! });
  }
  // Several formulas may belong to a derivation. Do not use that label to
  // infer the extent of a figure or to discard any of those formulas.
  return pairs.filter(p => !ambiguous.has(p.marker));
}

function collectAnnotations(
  caption: SourceBlock,
  cleaned: string,
  adjacent: PlotFragment[],
  titles: PlotFragment[],
  edits: Map<SourceBlock, string>,
): void {
  const box = caption.bbox;
  const pairs = box ? annotationPairs(adjacent, box) : [];
  const inBounds = new Set(adjacent.filter(({ block: b }) => !box || !b.bbox || aboveCaption(b.bbox, box))
    .map(f => f.block));
  if (box && pairs.length >= 2 && inBounds.size < adjacent.length) {
    // Require one complete pair over the measured tile, both labels in the
    // caption and neighboring, non-overlapping pairs on the same baseline.
    // Never widen the saved PDF target or include arbitrary nearby formulas.
    const tileWidth = box[2] - box[0];
    const named = pairs.filter(p => mentionsPanel(cleaned, p.key));
    const anchored = named.filter(p => inBounds.has(p.marker) && inBounds.has(p.block));
    for (const p of named) {
      for (const anchor of anchored) {
        if (p.key === anchor.key || !sameRow(p.label, anchor.label) || !sameRow(p.tag, anchor.tag)) continue;
        const [left, right] = p.label[0] < anchor.label[0] ? [p, anchor] : [anchor, p];
        const gap = right.label[0] - left.tag[2];
        // Project the measured tile by the distance between the two labels.
        // A formula extending beyond its tile can belong to the next column.
        const offset = p.label[0] - anchor.label[0];
        if (gap < -5 || gap > Math.min(100, tileWidth * 0.6) ||
            Math.abs(offset) > tileWidth * 1.35 ||
            p.label[0] < box[0] + offset - 12 || p.tag[2] > box[2] + offset + 12) continue;
        inBounds.add(p.marker);
        inBounds.add(p.block);
      }
    }
  }
  const run = adjacent.filter(f => inBounds.has(f.block));
  const markers = run.filter((f): f is PlotFragment & { key: string } => !!f.key);
  const text = caption.src.trim();
  const prefix = text.slice(0, text.length - cleaned.length).trim().split(/\r?\n/);
  const keys = new Set(markers.map((f) => f.key));
  for (const line of prefix) {
    const key = panelKey(line.trim()) ?? panelTitleKey(line.trim());
    if (key) keys.add(key);
  }
  const paired = keys.size >= 2;
  const labelsOnly = run.length === markers.length;
  for (const { block, key, title } of markers) {
    // An isolated letter can be a heading or a list item. Require a companion
    // marker, or a corresponding subpanel in the caption and a matching box.
    // Mixed runs of (a), equation, (b), equation may be a vertical list of
    // derivations. Require two horizontally aligned labels in that case.
    const label = block.bbox;
    const aligned = box && label && markers.some((f) => f.key !== key && f.block.bbox &&
      sameRow(label, f.block.bbox) && (label[2] <= f.block.bbox[0] || label[0] >= f.block.bbox[2]));
    if (!labelsOnly && !aligned) continue;
    if (title && !(label && box) && !mentionsPanel(cleaned, key)) continue;
    if (paired || (!title && box && label && mentionsPanel(cleaned, key))) edits.set(block, '');
  }
  if (!box) return;

  // Extraction order can place a panel title before the article title. Only
  // search outside the adjacent run for another labelled title in the same
  // column when a panel title was also glued to this caption.
  const glued = prefix.find((s) => panelTitleKey(s.trim()));
  if (glued) {
    const gluedKey = panelTitleKey(glued.trim());
    const words = glued.toLowerCase().match(/\p{L}{3,}/gu) ?? [];
    for (const { block, key } of titles) {
      if (!key || key === gluedKey || !block.bbox || !aboveCaption(block.bbox, box) ||
          box[1] - block.bbox[3] > 210) continue;
      if (mentionsPanel(cleaned, key) || words.some((word) => block.src.toLowerCase().includes(word))) {
        edits.set(block, '');
      }
    }
  }
  if (!paired) return;

  // A display equation near a figure is usually real content. Only suppress
  // compact annotations repeated to the right of distinct, co-linear markers.
  const selected = pairs.filter(p => inBounds.has(p.block) && inBounds.has(p.marker) && edits.get(p.marker) === '');
  for (const pair of selected) {
    if (selected.some((other) => other.key !== pair.key && sameRow(other.tag, pair.tag))) {
      edits.set(pair.block, '');
    }
  }
}

/** Plan edits by block identity; never renumber the parser's physical anchors. */
export function planFigureCleanup(
  blocks: SourceBlock[], running: Set<SourceBlock>, refsStart: number,
): Map<SourceBlock, string> {
  const edits = new Map<SourceBlock, string>();
  const substantive = new Set<number>();
  const titles = new Map<number, PlotFragment[]>();
  const fragments = new Map<SourceBlock, PlotFragment>();
  for (const [i, block] of blocks.entries()) {
    if (block.role || running.has(block)) continue;
    if (block.type === 'figure_caption') {
      const hasText = block.src.split(/\r?\n/).some((s) => {
        const line = s.trim();
        if (FIGURE_HEAD.test(line) || TABLE_CAPTION_HEAD_RE.test(line)) return true;
        if (line.length < 24 || isFigureSublabelLine(line)) return false;
        return line.split(/\s+/).filter((w) => /[A-Za-z]{2,}/.test(w)).length >= 2 ||
          (line.match(/[\u4e00-\u9fff]/g) ?? []).length >= 6;
      });
      if (hasText) substantive.add(block.page);
    }
    if (i >= refsStart) continue;
    const fragment = plotFragment(block);
    if (!fragment) continue;
    fragments.set(block, fragment);
    if (fragment.title) {
      const list = titles.get(block.page) ?? [];
      list.push(fragment);
      titles.set(block.page, list);
    }
  }

  let run: PlotFragment[] = [];
  for (const [i, block] of blocks.entries()) {
    if (run.length && run[0].block.page !== block.page) run = [];
    if (!block.role && !running.has(block)) {
      const cleaned = block.type === 'figure_caption'
        ? cleanFigureCaptionText(block.src, substantive.has(block.page))
        : i < refsStart && run.length ? plainCaption(block, run) : undefined;
      if (cleaned !== undefined && cleaned !== block.src.trim() &&
          (cleaned || !isSplitCaptionMarker(blocks, i))) edits.set(block, cleaned);
      if (cleaned && FIGURE_CAPTION_HEAD_RE.test(cleaned)) {
        collectAnnotations(block, cleaned, run, titles.get(block.page) ?? [], edits);
      }
    }
    const fragment = fragments.get(block);
    if (fragment) run.push(fragment);
    // An already discarded string of OCR ticks must not hide a panel from
    // this pass and expose it only on the next call to planTranslation.
    else if (edits.get(block) !== '' && !running.has(block) && block.role !== 'running') run = [];
  }
  return edits;
}
