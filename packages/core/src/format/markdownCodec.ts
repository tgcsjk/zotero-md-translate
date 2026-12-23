import type {
  BlockType,
  TranslatedBlock,
  ZmtDocument,
  ZmtDocumentMeta,
  ZmtMetaBlock,
} from '../types.js';

const MAX_SRC_LEN = 3600;
const BLOCK_ANCHOR_RE = /^<!--\s*zt:([A-Za-z0-9._-]+)((?:\s+(?:p=?\d+|keep))*)\s*-->\s*$/gm;
const META_COMMENT_RE = /<!--\s*zt-meta:v1\s*\r?\n([\s\S]*?)\r?\n?\s*-->\s*$/;

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function truncateSourceText(text: string, maxLen = MAX_SRC_LEN): string {
  const collapsed = collapseWhitespace(text);
  if (collapsed.length <= maxLen) return collapsed;
  return collapsed.slice(0, maxLen).trimEnd();
}

/**
 * Escapes double hyphens inside JSON so it can NEVER terminate an HTML comment (`-->`).
 */
export function escapeForHtmlComment(json: string): string {
  return json.replace(/--/g, '\\u002d\\u002d');
}

export function formatBlockMarkdown(block: TranslatedBlock): string {
  const body = block.translated.trim();
  if (!body) return '';
  if (block.type === 'heading' && block.level && !/^#{1,6}\s/.test(body)) {
    const level = Math.min(Math.max(Math.round(block.level), 1), 6);
    return `${'#'.repeat(level)} ${body}`;
  }
  return body;
}

export type MetaWithoutBlocks = Omit<ZmtDocumentMeta, 'version' | 'coordSpace' | 'blocks' | 'createdAt'> & {
  createdAt?: string;
};

export function serializeZmtMarkdown(
  metaWithoutBlocks: MetaWithoutBlocks,
  blocks: TranslatedBlock[]
): string {
  const normalizedBlocks: ZmtMetaBlock[] = blocks.map((b) => {
    const metaBlock: ZmtMetaBlock = {
      id: b.id,
      page: b.page,
      type: b.type,
      src: truncateSourceText(b.src),
    };
    if (b.bbox) {
      metaBlock.bbox = b.bbox.map((v) => Math.round(v)) as [number, number, number, number];
    }
    if (b.level !== undefined) {
      metaBlock.level = b.level;
    }
    if (b.role) {
      metaBlock.role = b.role;
    }
    return metaBlock;
  });

  const meta: ZmtDocumentMeta = {
    version: 1,
    coordSpace: 'norm1000',
    createdAt: metaWithoutBlocks.createdAt ?? new Date().toISOString(),
    ...metaWithoutBlocks,
    blocks: normalizedBlocks,
  };

  // Remove undefined keys cleanly via JSON round-trip
  const metaJson = escapeForHtmlComment(JSON.stringify(meta));

  const sections: string[] = [];
  for (const block of blocks) {
    const rendered = formatBlockMarkdown(block);
    if (!rendered) continue;
    sections.push(`<!-- zt:${block.id} -->\n${rendered}`);
  }

  const body = sections.join('\n\n');
  return `${body}${body ? '\n\n' : ''}<!-- zt-meta:v1\n${metaJson}\n-->\n`;
}

function splitPlainMarkdownToBlocks(markdown: string): TranslatedBlock[] {
  const trimmed = markdown.trim();
  if (!trimmed) return [];

  // Split by blank lines while preserving fenced code blocks and $$...$$ math blocks
  const lines = trimmed.split(/\r?\n/);
  const chunks: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  let inMath = false;

  const flush = () => {
    const text = buf.join('\n').trim();
    if (text) chunks.push(text);
    buf = [];
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      buf.push(line);
      continue;
    }
    if (!inFence && /^\s*\$\$\s*$/.test(line)) {
      inMath = !inMath;
      buf.push(line);
      continue;
    }
    if (!inFence && !inMath && line.trim() === '') {
      flush();
      continue;
    }
    buf.push(line);
  }
  flush();

  return chunks.map((chunk, i) => {
    const headingMatch = chunk.match(/^(#{1,6})\s+/);
    let type: BlockType = 'text';
    let level: number | undefined;
    if (headingMatch) {
      type = 'heading';
      level = headingMatch[1].length;
    } else if (/^\$\$[\s\S]*\$\$$/.test(chunk)) {
      type = 'equation';
    } else if (/^```[\s\S]*```$/.test(chunk)) {
      type = 'code';
    } else if (/^\|.+\|\s*\r?\n\|[\s:|-]+\|/.test(chunk)) {
      type = 'table';
    } else if (/^(\s*[-*+]|\s*\d+\.)\s+/m.test(chunk)) {
      type = 'list';
    }
    return {
      id: `b${i}`,
      page: 0,
      type,
      level,
      src: '',
      translated: chunk,
    };
  });
}

export interface ParsedAnchorSection {
  id: string;
  content: string;
  /** Optional 0-based physical PDF page parsed from lightweight `<!-- zt:b5 p=2 -->` hint. */
  pageHint?: number;
  /** True when the anchor includes the `keep` marker for preserved/untranslated blocks. */
  keep?: boolean;
}

export function parseAnchorSectionList(body: string): ParsedAnchorSection[] {
  BLOCK_ANCHOR_RE.lastIndex = 0;
  const matches: Array<{ id: string; pageHint?: number; keep?: boolean; start: number; contentStart: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = BLOCK_ANCHOR_RE.exec(body)) !== null) {
    const flags = match[2] || '';
    const pageMatch = flags.match(/\bp=?(\d+)\b/i);
    const rawPage = pageMatch ? Number(pageMatch[1]) : undefined;
    const pageHint = rawPage !== undefined && Number.isFinite(rawPage) && rawPage >= 1
      ? Math.floor(rawPage) - 1
      : undefined;
    const keep = /\bkeep\b/i.test(flags);
    matches.push({
      id: match[1],
      pageHint,
      keep: keep || undefined,
      start: match.index,
      contentStart: match.index + match[0].length,
    });
  }

  const sections: ParsedAnchorSection[] = [];
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const end = i + 1 < matches.length ? matches[i + 1].start : body.length;
    const content = body.slice(cur.contentStart, end).trim();
    sections.push({
      id: cur.id,
      content,
      ...(cur.pageHint !== undefined ? { pageHint: cur.pageHint } : {}),
      ...(cur.keep ? { keep: true } : {}),
    });
  }
  return sections;
}

function parseAnchorSections(body: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of parseAnchorSectionList(body)) {
    map.set(s.id, s.content);
  }
  return map;
}

function blocksFromAnchoredBody(body: string): TranslatedBlock[] {
  const sections = parseAnchorSectionList(body);
  if (sections.length === 0) return splitPlainMarkdownToBlocks(body);
  return sections.map((s) => {
    const headingMatch = s.content.match(/^(#{1,6})\s+/);
    let type: BlockType = 'text';
    let level: number | undefined;
    if (headingMatch) {
      type = 'heading';
      level = headingMatch[1].length;
    } else if (/^\$\$[\s\S]*\$\$$/.test(s.content)) {
      type = 'equation';
    } else if (/^```[\s\S]*```$/.test(s.content)) {
      type = 'code';
    } else if (/^\|.+\|\s*\r?\n\|[\s:|-]+\|/.test(s.content)) {
      type = 'table';
    } else if (/^(\s*[-*+]|\s*\d+\.)\s+/m.test(s.content)) {
      type = 'list';
    }
    return {
      id: s.id,
      page: s.pageHint ?? 0,
      type,
      ...(level !== undefined ? { level } : {}),
      src: '',
      translated: s.content,
    };
  });
}

export function parseZmtMarkdown(markdown: string): ZmtDocument {
  const metaMatch = markdown.match(META_COMMENT_RE);

  if (!metaMatch) {
    const blocks = blocksFromAnchoredBody(markdown);
    return {
      meta: {
        version: 1,
        coordSpace: 'norm1000',
        createdAt: new Date().toISOString(),
        blocks: blocks.map((b) => ({
          id: b.id,
          page: b.page,
          type: b.type,
          src: b.src,
          ...(b.level !== undefined ? { level: b.level } : {}),
        })),
      },
      blocks,
      markdown,
    };
  }

  const body = markdown.slice(0, metaMatch.index).trim();
  const rawJson = metaMatch[1].trim();
  let parsedMeta: ZmtDocumentMeta;
  try {
    parsedMeta = JSON.parse(rawJson) as ZmtDocumentMeta;
  } catch {
    // Fallback if metadata JSON was manually corrupted
    const blocks = splitPlainMarkdownToBlocks(body);
    return {
      meta: {
        version: 1,
        coordSpace: 'norm1000',
        createdAt: new Date().toISOString(),
        blocks: blocks.map((b) => ({
          id: b.id,
          page: b.page,
          type: b.type,
          src: b.src,
          ...(b.level !== undefined ? { level: b.level } : {}),
        })),
      },
      blocks,
      markdown,
    };
  }

  const anchorMap = parseAnchorSections(body);
  const metaBlocks = Array.isArray(parsedMeta.blocks) ? parsedMeta.blocks : [];
  const seenIds = new Set<string>();
  const blocks: TranslatedBlock[] = [];

  for (const mb of metaBlocks) {
    seenIds.add(mb.id);
    const translated = anchorMap.get(mb.id) ?? '';
    if (!translated && mb.type !== 'equation') {
      // Keep block even if user cleared it in Obsidian, so index stays aligned
    }
    blocks.push({
      id: mb.id,
      page: typeof mb.page === 'number' ? mb.page : 0,
      type: mb.type ?? 'text',
      ...(mb.bbox ? { bbox: mb.bbox } : {}),
      ...(mb.level !== undefined ? { level: mb.level } : {}),
      ...(mb.role ? { role: mb.role } : {}),
      src: mb.src ?? '',
      translated,
    });
  }

  // Also keep any user-added anchored sections that weren't in metadata
  for (const [id, content] of anchorMap.entries()) {
    if (!seenIds.has(id) && content) {
      blocks.push({
        id,
        page: blocks.length > 0 ? blocks[blocks.length - 1].page : 0,
        type: 'text',
        src: '',
        translated: content,
      });
    }
  }

  // If metadata existed but body had no anchors at all (e.g. user stripped comments in an editor)
  if (anchorMap.size === 0 && body.length > 0) {
    const fallbackBlocks = splitPlainMarkdownToBlocks(body);
    return {
      meta: parsedMeta,
      blocks: fallbackBlocks,
      markdown,
    };
  }

  return {
    meta: parsedMeta,
    blocks,
    markdown,
  };
}

/**
 * Surgically replaces a single anchored block (`<!-- zt:<blockId> -->`) inside a `.zh.md`
 * string while preserving every other block, anchor, manual edit, and the trailing
 * `<!-- zt-meta:v1 ... -->` metadata comment byte-for-byte.
 * Returns `null` when the target anchor does not exist or the replacement content is empty.
 */
export function replaceBlockInZmtMarkdown(
  markdown: string,
  blockId: string,
  updatedBlock: Pick<TranslatedBlock, 'id' | 'type' | 'level' | 'translated'>
): string | null {
  const formatted = formatBlockMarkdown({
    ...updatedBlock,
    page: 0,
    src: '',
  } as TranslatedBlock);
  if (!formatted) return null;

  const metaMatch = markdown.match(META_COMMENT_RE);
  const bodyPart = metaMatch && metaMatch.index !== undefined ? markdown.slice(0, metaMatch.index) : markdown;
  const metaSuffix = metaMatch && metaMatch.index !== undefined ? markdown.slice(metaMatch.index) : '';

  BLOCK_ANCHOR_RE.lastIndex = 0;
  const anchors: Array<{ id: string; flags: string; start: number; end: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = BLOCK_ANCHOR_RE.exec(bodyPart)) !== null) {
    anchors.push({
      id: match[1],
      flags: match[2] || '',
      start: match.index,
      end: match.index + match[0].length,
    });
  }

  const targetIdx = anchors.findIndex((a) => a.id === blockId);
  if (targetIdx === -1) return null;

  const target = anchors[targetIdx];
  const sectionEnd = targetIdx + 1 < anchors.length ? anchors[targetIdx + 1].start : bodyPart.length;

  // Preserve non-`keep` flags such as `p=2`, drop `keep` since the user explicitly updated this block
  const keptFlags = target.flags
    .trim()
    .split(/\s+/)
    .filter((f) => f && f.toLowerCase() !== 'keep');
  const anchorLine = keptFlags.length > 0
    ? `<!-- zt:${blockId} ${keptFlags.join(' ')} -->`
    : `<!-- zt:${blockId} -->`;

  const hasFollowing = targetIdx + 1 < anchors.length || metaSuffix.length > 0;
  const replacement = `${anchorLine}\n${formatted}${hasFollowing ? '\n\n' : '\n'}`;

  return bodyPart.slice(0, target.start) + replacement + bodyPart.slice(sectionEnd) + metaSuffix;
}
