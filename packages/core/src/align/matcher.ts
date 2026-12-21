import type { BBox, MatchResult, PdfSelectionInput, ZmtDocumentMeta, ZmtMetaBlock } from '../types.js';

const LIGATURE_MAP: Record<string, string> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
};

export function normalizeText(text: string): string {
  if (!text) return '';
  let out = text.normalize('NFKC');
  out = out.replace(/[\uFB00-\uFB06]/g, (ch) => LIGATURE_MAP[ch] ?? ch);
  // Join hyphenated line breaks like "algo-\nrithm" -> "algorithm"
  out = out.replace(/([A-Za-z])-\s*\r?\n\s*([A-Za-z])/g, '$1$2');
  // Normalize dashes/quotes and strip punctuation noise (keep letters, digits, CJK, spaces)
  out = out.toLowerCase();
  out = out.replace(/[^\p{L}\p{N}\s]+/gu, ' ');
  out = out.replace(/\s+/g, ' ').trim();
  return out;
}

function buildCharTrigrams(text: string): Set<string> {
  const compact = text.replace(/\s+/g, ' ');
  const grams = new Set<string>();
  if (compact.length < 3) {
    if (compact.length > 0) grams.add(compact);
    return grams;
  }
  for (let i = 0; i <= compact.length - 3; i++) {
    grams.add(compact.slice(i, i + 3));
  }
  return grams;
}

export function computeTextMatchScore(selNorm: string, srcNorm: string): number {
  if (!selNorm || !srcNorm) return 0;

  if (srcNorm === selNorm) return 1.0;

  // Direct substring containment (handles selecting part of a paragraph)
  if (srcNorm.includes(selNorm)) {
    const ratio = Math.min(1, selNorm.length / Math.max(srcNorm.length, 1));
    return 0.85 + 0.15 * ratio;
  }

  // Reverse containment (user selected across a short block like a heading)
  if (selNorm.includes(srcNorm) && srcNorm.length >= 6) {
    const ratio = Math.min(1, srcNorm.length / Math.max(selNorm.length, 1));
    return 0.72 + 0.2 * ratio;
  }

  // Character 3-gram containment + Dice coefficient
  const selGrams = buildCharTrigrams(selNorm);
  const srcGrams = buildCharTrigrams(srcNorm);
  if (selGrams.size === 0 || srcGrams.size === 0) return 0;

  let hits = 0;
  for (const g of selGrams) {
    if (srcGrams.has(g)) hits++;
  }
  if (hits === 0) return 0;

  const containment = hits / selGrams.size;
  const dice = (2 * hits) / (selGrams.size + srcGrams.size);
  return 0.75 * containment + 0.25 * dice;
}

function rectArea(r: BBox): number {
  const w = Math.max(0, r[2] - r[0]);
  const h = Math.max(0, r[3] - r[1]);
  return w * h;
}

function intersectionArea(a: BBox, b: BBox): number {
  const x0 = Math.max(a[0], b[0]);
  const y0 = Math.max(a[1], b[1]);
  const x1 = Math.min(a[2], b[2]);
  const y1 = Math.min(a[3], b[3]);
  if (x1 <= x0 || y1 <= y0) return 0;
  return (x1 - x0) * (y1 - y0);
}

/**
 * Computes how much of the selection rectangles fall inside the block bounding box (0..1).
 */
export function computeBBoxOverlap(selectionRects: BBox[] | undefined, blockBBox: BBox | undefined): number {
  if (!selectionRects || selectionRects.length === 0 || !blockBBox) return 0;
  let totalSelArea = 0;
  let totalInter = 0;
  for (const r of selectionRects) {
    const a = rectArea(r);
    if (a <= 0) continue;
    totalSelArea += a;
    totalInter += intersectionArea(r, blockBBox);
  }
  if (totalSelArea <= 0) return 0;
  return Math.min(1, totalInter / totalSelArea);
}

function scoreCandidate(
  block: ZmtMetaBlock,
  selNorm: string,
  selection: PdfSelectionInput,
  hasRects: boolean
): MatchResult {
  const pageDelta = Math.abs(block.page - selection.pageIndex);
  const srcNorm = normalizeText(block.src);
  const textScore = selNorm ? computeTextMatchScore(selNorm, srcNorm) : 0;
  const iouScore = pageDelta === 0 ? computeBBoxOverlap(selection.rects, block.bbox) : 0;

  let pageBonus = -0.1;
  if (pageDelta === 0) pageBonus = 0.12;
  else if (pageDelta === 1) pageBonus = 0.02;

  let combined: number;
  if (selNorm && hasRects && block.bbox) {
    // Dual-signal match: text dominates, bbox breaks ties and reinforces hits
    combined = 0.72 * textScore + 0.28 * iouScore + pageBonus;
  } else if (selNorm) {
    combined = textScore + pageBonus;
  } else if (hasRects && block.bbox) {
    // Pure spatial fallback (e.g. selecting an equation/formula without reliable text)
    combined = 0.9 * iouScore + pageBonus;
  } else {
    combined = 0;
  }

  return {
    blockId: block.id,
    page: block.page,
    score: Math.min(1.12, Math.max(0, combined)),
    textScore,
    iouScore,
    pageDelta,
  };
}

export function matchSelectionToBlock(
  meta: ZmtDocumentMeta,
  selection: PdfSelectionInput
): MatchResult | null {
  const blocks = meta.blocks ?? [];
  if (blocks.length === 0) return null;

  const selNorm = normalizeText(selection.text);
  const hasRects = Boolean(selection.rects && selection.rects.length > 0);
  if (!selNorm && !hasRects) return null;

  const MIN_SCORE = 0.25;

  // Phase 1: check current page +/- 1
  const localCandidates = blocks.filter((b) => Math.abs(b.page - selection.pageIndex) <= 1);
  let best: MatchResult | null = null;

  for (const block of localCandidates) {
    const res = scoreCandidate(block, selNorm, selection, hasRects);
    if (!best || res.score > best.score || (res.score === best.score && res.pageDelta < best.pageDelta)) {
      best = res;
    }
  }

  if (best && best.score >= MIN_SCORE) {
    return best;
  }

  // Phase 2: fallback to entire document (handles mismatched page numbering / shifted pages)
  if (selNorm) {
    for (const block of blocks) {
      if (Math.abs(block.page - selection.pageIndex) <= 1) continue;
      const res = scoreCandidate(block, selNorm, selection, hasRects);
      if (!best || res.score > best.score) {
        best = res;
      }
    }
  }

  return best && best.score >= MIN_SCORE ? best : null;
}
