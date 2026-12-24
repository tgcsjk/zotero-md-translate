import type { BBox, SourceBlock } from '@zmt/core';

function normalize(text: string) {
  return text.replace(/\s+/g, ' ').trim();
}

export function needsSourceLookup(block: SourceBlock, indexed = false): boolean {
  const n = normalize(block.src).length;
  if (!n) return true;
  if (block.sourceLength != null) return n !== block.sourceLength;
  // Older indexes kept 1600 or 3600 characters, trimming a final space.
  return indexed && (n === 1599 || n === 1600 || n === 3599 || n === 3600);
}

function overlap(a: BBox, b: BBox): number {
  const area = (box: BBox) => (box[2] - box[0]) * (box[3] - box[1]);
  const common = Math.max(0, Math.min(a[2],b[2])-Math.max(a[0],b[0]))
    * Math.max(0, Math.min(a[3],b[3])-Math.max(a[1],b[1]));
  return common / Math.max(1, area(a) + area(b) - common);
}

/** ID is not an identity across parser versions or changed layout filters. */
export function matchSource(block: SourceBlock, candidates: SourceBlock[], sameParser: boolean): string | undefined {
  const prefix = normalize(block.src);
  const matches = candidates.filter(c => {
    if (c.page !== block.page || !c.src.trim()) return false;
    const text = normalize(c.src);
    if (block.sourceLength != null && text.length !== block.sourceLength) return false;
    const spatial = block.bbox && c.bbox ? overlap(block.bbox, c.bbox) : undefined;
    if (!prefix) return sameParser && c.type === block.type && spatial !== undefined && spatial >= 0.75;
    if (!text.startsWith(prefix) || (spatial != null && spatial < 0.45)) return false;
    if (needsSourceLookup(block, true) && text.length === prefix.length && !sameParser) return false;
    return (sameParser && c.id === block.id) || prefix.length >= 48 || (spatial ?? 0) >= 0.75;
  });
  return matches.length === 1 ? matches[0].src.trim() : undefined;
}
