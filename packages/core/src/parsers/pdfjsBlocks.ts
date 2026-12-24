import type { BBox, SourceBlock } from '../types.js';

export interface PdfJsTextItemLike {
  str: string;
  /** PDF.js transform matrix [a, b, c, d, tx, ty] */
  transform: number[];
  width: number;
  height?: number;
  hasEOL?: boolean;
}

export interface PdfJsPageInput {
  pageIndex: number; // 0-based
  pageWidth: number;
  pageHeight: number;
  items: PdfJsTextItemLike[];
}

/**
 * Converts a rectangle in PDF bottom-left coordinate space into normalized 0..1000 top-left space.
 */
export function pdfJsRectToNorm1000(
  rect: [number, number, number, number],
  pageWidth: number,
  pageHeight: number
): BBox {
  const safeW = pageWidth > 0 ? pageWidth : 1;
  const safeH = pageHeight > 0 ? pageHeight : 1;
  const [x0, y0, x1, y1] = rect;
  const minX = Math.min(x0, x1);
  const maxX = Math.max(x0, x1);
  const minY = Math.min(y0, y1);
  const maxY = Math.max(y0, y1);
  const nx0 = Math.max(0, Math.min(1000, Math.round((minX / safeW) * 1000)));
  const nx1 = Math.max(0, Math.min(1000, Math.round((maxX / safeW) * 1000)));
  // Flip Y axis: PDF origin is bottom-left, norm1000 origin is top-left
  const ny0 = Math.max(0, Math.min(1000, Math.round(((safeH - maxY) / safeH) * 1000)));
  const ny1 = Math.max(0, Math.min(1000, Math.round(((safeH - minY) / safeH) * 1000)));
  return [nx0, ny0, nx1, ny1];
}

/**
 * Inverse transform: converts a normalized 0..1000 top-left bbox back into PDF
 * coordinate space [x0, y0, x1, y1] respecting page dimensions and CropBox origin.
 */
export function norm1000ToPdfRect(
  bbox: BBox,
  viewBox: [number, number, number, number]
): [number, number, number, number] {
  const [vx0, vy0, vx1, vy1] = viewBox;
  const width = vx1 - vx0 > 0 ? vx1 - vx0 : 1;
  const height = vy1 - vy0 > 0 ? vy1 - vy0 : 1;
  const nx0 = Math.max(0, Math.min(1000, Math.min(bbox[0], bbox[2])));
  const nx1 = Math.max(0, Math.min(1000, Math.max(bbox[0], bbox[2])));
  const ny0 = Math.max(0, Math.min(1000, Math.min(bbox[1], bbox[3])));
  const ny1 = Math.max(0, Math.min(1000, Math.max(bbox[1], bbox[3])));

  const x0 = vx0 + (nx0 / 1000) * width;
  const x1 = vx0 + (nx1 / 1000) * width;
  // Flip Y back from top-left (norm1000) to bottom-left (PDF user space)
  const y0 = vy0 + ((1000 - ny1) / 1000) * height;
  const y1 = vy0 + ((1000 - ny0) / 1000) * height;
  return [x0, y0, x1, y1];
}

interface PositionedSpan {
  str: string;
  x0: number;
  x1: number;
  yBottom: number;
  yTop: number;
  height: number;
  hasEOL: boolean;
}

interface TextLine {
  x0: number;
  x1: number;
  yBottom: number;
  yTop: number;
  height: number;
  text: string;
}

function mergeSpansToLines(spans: PositionedSpan[], pageWidth: number): TextLine[] {
  if (spans.length === 0) return [];
  // Sort roughly top-to-bottom (higher yTop first), then left-to-right
  const sorted = [...spans].sort((a, b) => {
    const avgH = Math.max(a.height, b.height, 4);
    if (Math.abs(a.yTop - b.yTop) > avgH * 0.45) {
      return b.yTop - a.yTop;
    }
    return a.x0 - b.x0;
  });

  const groups: PositionedSpan[][] = [];
  for (const span of sorted) {
    const lastGroup = groups[groups.length - 1];
    if (!lastGroup) {
      groups.push([span]);
      continue;
    }
    const ref = lastGroup[0];
    const tol = Math.max(ref.height, span.height, 4) * 0.5;
    if (Math.abs(span.yBottom - ref.yBottom) <= tol) {
      lastGroup.push(span);
    } else {
      groups.push([span]);
    }
  }

  // Narrow two-column gutters can be less than two em. Require a clear
  // center gap on several baselines before lowering the split threshold.
  const mid = pageWidth / 2;
  const isCenterGap = (end: number, next: PositionedSpan) =>
    end <= mid && next.x0 >= mid && next.x0 - end > Math.max(pageWidth * 0.016, next.height);
  let centerGaps = 0;
  for (const group of groups) {
    group.sort((a, b) => a.x0 - b.x0);
    let right = group[0].x1;
    for (const next of group.slice(1)) {
      if (isCenterGap(right, next)) {
        centerGaps++;
        break;
      }
      right = Math.max(right, next.x1);
    }
  }
  const lines: TextLine[] = [];
  for (const group of groups) {
    // Split same-baseline spans across wide column gutters so 2-column PDFs stay separated
    const segments: PositionedSpan[][] = [];
    for (const s of group) {
      const seg = segments[segments.length - 1];
      if (!seg) {
        segments.push([s]);
        continue;
      }
      const prevEnd = Math.max(...seg.map((p) => p.x1));
      const gap = s.x0 - prevEnd;
      const gutterThreshold = Math.max(24, s.height * 2.5);
      if (gap > gutterThreshold || (centerGaps >= 3 && isCenterGap(prevEnd, s))) {
        segments.push([s]);
      } else {
        seg.push(s);
      }
    }

    for (const seg of segments) {
      let text = '';
      let prevEnd = seg[0].x0;
      for (let i = 0; i < seg.length; i++) {
        const s = seg[i];
        const gap = s.x0 - prevEnd;
        if (i > 0 && gap > Math.max(1.5, s.height * 0.18) && !text.endsWith(' ') && !s.str.startsWith(' ')) {
          text += ' ';
        }
        text += s.str;
        prevEnd = Math.max(prevEnd, s.x1);
      }
      const x0 = Math.min(...seg.map((s) => s.x0));
      const x1 = Math.max(...seg.map((s) => s.x1));
      const yBottom = Math.min(...seg.map((s) => s.yBottom));
      const yTop = Math.max(...seg.map((s) => s.yTop));
      const height = Math.max(...seg.map((s) => s.height));
      const cleaned = text.replace(/\s+/g, ' ').trim();
      if (cleaned.length > 0) {
        lines.push({ x0, x1, yBottom, yTop, height, text: cleaned });
      }
    }
  }

  return lines;
}

function orderColumns(lines: TextLine[], pageWidth: number, pageHeight: number): TextLine[][] {
  if (lines.length < 4) {
    return [lines.sort((a, b) => b.yTop - a.yTop)];
  }
  const mid = pageWidth * 0.5;
  const leftOnly: TextLine[] = [];
  const rightOnly: TextLine[] = [];
  const spanning: TextLine[] = [];

  for (const l of lines) {
    if (l.x1 <= mid + pageWidth * 0.03) {
      leftOnly.push(l);
    } else if (l.x0 >= mid - pageWidth * 0.03) {
      rightOnly.push(l);
    } else {
      spanning.push(l);
    }
  }

  const columnLines = (bucket: TextLine[]) => bucket.filter(l =>
    l.yBottom < pageHeight * 0.95 && l.x1 - l.x0 > pageWidth * 0.22);
  const leftBody = columnLines(leftOnly);
  const rightBody = columnLines(rightOnly);
  const isTwoColumn = leftBody.length >= 2 && rightBody.length >= 2;
  if (!isTwoColumn) {
    return [[...lines].sort((a, b) => b.yTop - a.yTop)];
  }

  // Read the full-width title, byline and abstract (including short final
  // lines) before either column. Running heads do not establish column tops.
  const leftTop = leftBody.find(l => l.x0 < pageWidth * 0.16) ?? leftBody[0];
  const rightTop = rightBody.find(l => l.x0 < pageWidth * 0.58) ?? rightBody[0];
  const firstColTop = Math.max(leftTop.yTop, rightTop.yTop);
  const front = (l: TextLine) => l.yTop > firstColTop + l.height * 0.5;
  const buckets: TextLine[][] = [lines.filter(front)];
  const full = new Set(spanning);
  const left = new Set(leftOnly);
  let band: TextLine[][] = [[], []];
  let wide: TextLine[] = [];
  // Flush both columns above a spanning heading before reading the next band.
  for (const line of [...lines].sort((a, b) => b.yTop - a.yTop)) {
    if (front(line)) continue;
    if (full.has(line)) {
      if (!wide.length) { buckets.push(...band); band = [[], []]; }
      wide.push(line);
    } else {
      if (wide.length) { buckets.push(wide); wide = []; }
      band[left.has(line) ? 0 : 1].push(line);
    }
  }
  buckets.push(...band, wide);
  return buckets.filter(bucket => bucket.length).map(bucket => bucket.sort((a, b) => b.yTop - a.yTop));
}

function mergeParagraphText(lines: TextLine[]): string {
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i].text.trim();
    if (!cur) continue;
    if (!out) {
      out = cur;
      continue;
    }
    if (/[A-Za-z]-$/.test(out) && /^[a-z]/.test(cur)) {
      out = out.slice(0, -1) + cur;
    } else {
      out += ' ' + cur;
    }
  }
  return out;
}

function standaloneLine(line: TextLine, pageHeight: number): boolean {
  return /^(?:\(?received\b|doi\s*:|abstract\b|references\s*$|参考文献\s*$|摘要\s*$)/i.test(line.text) ||
    (line.text.length < 110 && /\S+@\S+\.\S+/.test(line.text)) ||
    (line.yBottom < pageHeight * 0.08 && /^(?:©|(?:page\s*)?\d+(?:[-–/]\d+)?$)/i.test(line.text));
}

export function groupPdfJsTextItemsToBlocks(pages: PdfJsPageInput[]): SourceBlock[] {
  // Compute global median font height to identify headings
  const allHeights: number[] = [];
  for (const page of pages) {
    for (const item of page.items) {
      if (!item.str.trim()) continue;
      const h = item.height && item.height > 0 ? item.height : Math.abs(item.transform[3] || item.transform[0] || 10);
      if (h > 0) allHeights.push(h);
    }
  }
  allHeights.sort((a, b) => a - b);
  const medianHeight = allHeights.length > 0 ? allHeights[Math.floor(allHeights.length / 2)] : 10;

  const blocks: SourceBlock[] = [];
  let blockIdx = 0;

  for (const page of pages) {
    const spans: PositionedSpan[] = [];
    for (const item of page.items) {
      if (!item.str || !item.str.trim()) continue;
      const tx = item.transform[4] ?? 0;
      const ty = item.transform[5] ?? 0;
      const height = item.height && item.height > 0
        ? item.height
        : Math.abs(item.transform[3] || item.transform[0] || medianHeight);
      const width = item.width > 0 ? item.width : Math.max(height * 0.5 * item.str.length, 1);
      spans.push({
        str: item.str,
        x0: tx,
        x1: tx + width,
        yBottom: ty,
        yTop: ty + height,
        height,
        hasEOL: Boolean(item.hasEOL),
      });
    }

    const lines = mergeSpansToLines(spans, page.pageWidth);
    const columnBuckets = orderColumns(lines, page.pageWidth, page.pageHeight);

    for (const colLines of columnBuckets) {
      let current: TextLine[] = [];

      const flush = () => {
        if (current.length === 0) return;
        const text = mergeParagraphText(current);
        if (text) {
          const x0 = Math.min(...current.map((l) => l.x0));
          const x1 = Math.max(...current.map((l) => l.x1));
          const yBottom = Math.min(...current.map((l) => l.yBottom));
          const yTop = Math.max(...current.map((l) => l.yTop));
          const avgHeight = current.reduce((acc, l) => acc + l.height, 0) / current.length;
          const isHeading = avgHeight >= medianHeight * 1.18 && text.length <= 160;
          const bbox = pdfJsRectToNorm1000([x0, yBottom, x1, yTop], page.pageWidth, page.pageHeight);
          blocks.push({
            id: `b${blockIdx++}`,
            page: page.pageIndex,
            type: isHeading ? 'heading' : 'text',
            ...(isHeading ? { level: avgHeight >= medianHeight * 1.55 ? 1 : 2 } : {}),
            bbox,
            src: text,
          });
        }
        current = [];
      };

      for (const line of colLines) {
        if (current.length === 0) {
          current.push(line);
          continue;
        }
        const prev = current[current.length - 1];
        const gap = prev.yBottom - line.yTop;
        const maxH = Math.max(prev.height, line.height, 1);
        const fontShift = Math.abs(prev.height - line.height) > medianHeight * 0.16;
        const endsHeading = prev.height >= medianHeight * 1.18 && current.length <= 2;

        if (gap > maxH * 0.9 || fontShift || endsHeading ||
            standaloneLine(line, page.pageHeight) || standaloneLine(prev, page.pageHeight) ||
            /^\[\s*\d+\s*\]\s/.test(line.text)) {
          flush();
        }
        current.push(line);
      }
      flush();
    }
  }

  return blocks;
}
