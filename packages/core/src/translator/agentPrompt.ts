import {
  inspectMarkdown,
  parseAnchorSectionList,
  parseZmtMarkdown,
  serializeZmtMarkdown,
  sourceIndexFields,
} from '../format/markdownCodec.js';
import type {
  CoverPageDecision,
  PaperContext,
  SourceBlock,
  TranslatedBlock,
  ZmtDocument,
  ZmtDocumentMeta,
  ZmtMetaBlock,
} from '../types.js';
import { paperContext, planTranslation } from './paperContent.js';

export const DEFAULT_AGENT_PROMPT_TEMPLATE = `请帮我将以下学术论文的 Markdown 源文件完整翻译为**{{targetLang}}**，并直接写入目标输出路径。

- **源文件（只读）**：{{sourcePath}}
- **目标输出路径（UTF-8）**：{{outputPath}}
- **论文题名**：{{title}}
- **期刊/出版物**：{{journal}}
- **正文块数**：{{blockCount}}{{skippedCoverNote}}
{{customPromptSection}}
### 翻译与格式要求
1. 通读全文后翻译，结合上下文保持术语译法前后一致，忠实保留否定、限定条件、数值、单位和专名。
2. 完整保留 LaTeX 公式（\`$...$\` / \`$$...$$\`）、变量、引用编号、代码、Markdown 表格与 \`<sup>\`/\`<sub>\` 上下标标签。HTML 表格只翻译文字，保留表头、行列顺序、空单元格和 rowspan、colspan 属性。
3. **严格保留每块前独占一行的锚点注释**（如 \`<!-- zt:b6 -->\`）：不要合并、拆分、增删或重排任何块 ID。
4. 带有 \`keep\` 标记的锚点（如 \`<!-- zt:b7 keep -->\`）为作者、**作者邮箱**、单位、**DOI、PACS numbers**、公式、代码或参考文献，请保留锚点并原样保留其内容与位置（不要翻译或挪动，可去掉或保留 \`keep\` 标记）。
5. 遇到目录（Table of Contents）嵌套列表块时，请翻译目录条目标题，并严格保留 Markdown 列表缩进层级、章节编号及末尾统一页码（如 \`(p. 3)\`），使之与正文章节标题一致。
6. **无需手写文末的 \`zt-meta:v1\` 元数据索引**——Zotero 插件在加载译文时会自动从本机配套索引补全物理页码与段落精准定位坐标。
7. 完成后请确认目标文件已写入 \`{{outputPath}}\`。`;

export interface AgentSourcePackage {
  sourceMarkdown: string;
  meta: ZmtDocumentMeta;
  totalBlocks: number;
  visibleBlocks: number;
  preservedBlocks: number;
  pendingBlocks: number;
  skippedCoverPages: CoverPageDecision[];
  inferredTitle?: string;
}

export interface BuildAgentSourceOptions {
  sourceFile?: string;
  parser?: string;
  paper?: PaperContext;
  targetLang?: string;
  filterNonContent?: boolean;
  filterCoverPage?: boolean;
  createdAt?: string;
}

function formatSourceBlock(block: SourceBlock, keep: boolean): string {
  const body = block.src.trim();
  const formatted =
    block.type === 'heading' && block.level && !/^#{1,6}\s/.test(body)
      ? `${'#'.repeat(Math.min(Math.max(Math.round(block.level), 1), 6))} ${body}`
      : body;
  const anchor = keep ? `<!-- zt:${block.id} keep -->` : `<!-- zt:${block.id} -->`;
  return `${anchor}\n${formatted}`;
}

/**
 * Builds the clean `source.md` + `meta.json` pair for external Coding / AI Agents.
 * Reuses `planTranslation` so cover-page filtering and content filtering apply cleanly,
 * while preserving exact 0-based physical PDF page numbers and norm1000 bboxes in `meta`.
 */
export function buildAgentSourcePackage(
  blocks: SourceBlock[],
  options: BuildAgentSourceOptions = {}
): AgentSourcePackage {
  const filterNonContent = options.filterNonContent ?? true;
  const filterCoverPage = options.filterCoverPage ?? true;

  const { visible, preserved, pending, skippedCoverPages } = planTranslation(blocks, {
    filterNonContent,
    filterCoverPage,
  });

  const ctx = paperContext(options.paper, pending);
  const headerParts = ['zmt-source:v1'];
  if (ctx.title) headerParts.push(`title: ${ctx.title.replace(/--/g, '-').slice(0, 140)}`);
  if (options.parser) headerParts.push(`parser: ${options.parser}`);
  if (skippedCoverPages.length > 0) {
    headerParts.push(
      `skipped-cover-pages: ${skippedCoverPages.map((d) => `${d.page + 1}(${d.publisher})`).join(',')}`
    );
  }
  const sections: string[] = [`<!-- ${headerParts.join(' | ')} -->`];

  const metaBlocks: ZmtMetaBlock[] = [];
  for (const b of visible) {
    const body = b.src.trim();
    if (!body) continue;
    sections.push(formatSourceBlock(b, preserved.has(b)));
    const mb: ZmtMetaBlock = {
      id: b.id,
      page: b.page,
      type: b.type,
      ...sourceIndexFields(b),
    };
    if (b.bbox) {
      mb.bbox = b.bbox.map((v) => Math.round(v)) as [number, number, number, number];
    }
    if (b.level !== undefined) {
      mb.level = b.level;
    }
    if (b.role) {
      mb.role = b.role;
    }
    metaBlocks.push(mb);
  }

  const meta: ZmtDocumentMeta = {
    version: 1,
    coordSpace: 'norm1000',
    createdAt: options.createdAt ?? new Date().toISOString(),
    ...(options.sourceFile ? { sourceFile: options.sourceFile } : {}),
    ...(ctx.title ? { title: ctx.title } : {}),
    ...(options.parser ? { parser: options.parser } : {}),
    ...(options.targetLang ? { targetLang: options.targetLang } : {}),
    blocks: metaBlocks,
  };

  return {
    sourceMarkdown: `${sections.join('\n\n')}\n`,
    meta,
    totalBlocks: blocks.length,
    visibleBlocks: visible.length,
    preservedBlocks: preserved.size,
    pendingBlocks: pending.length,
    skippedCoverPages,
    inferredTitle: ctx.title,
  };
}

export interface AgentPromptVars {
  sourcePath: string;
  outputPath: string;
  metaPath?: string;
  targetLang: string;
  title?: string;
  journal?: string;
  customPrompt?: string;
  blockCount: number;
  skippedCoverPages?: CoverPageDecision[];
}

export function renderAgentPrompt(
  vars: AgentPromptVars,
  templateOverride?: string
): string {
  const template = templateOverride?.trim()
    ? templateOverride.trim()
    : DEFAULT_AGENT_PROMPT_TEMPLATE;

  const customPrompt = vars.customPrompt?.trim() ?? '';
  const customPromptSection = customPrompt
    ? `\n### 补充术语与文风要求\n${customPrompt}\n`
    : '';

  const skippedCoverNote =
    vars.skippedCoverPages && vars.skippedCoverPages.length > 0
      ? `（已自动过滤第 ${vars.skippedCoverPages.map((d) => `${d.page + 1} 页 [${d.publisher}]`).join('、')} 无用封面页，正文页码保持与原 PDF 一致）`
      : '';

  const replacements: Record<string, string> = {
    sourcePath: vars.sourcePath,
    outputPath: vars.outputPath,
    metaPath: vars.metaPath ?? '',
    targetLang: vars.targetLang || '简体中文',
    title: vars.title?.trim() || '（未提供）',
    journal: vars.journal?.trim() || '（未提供）',
    customPrompt,
    customPromptSection,
    blockCount: String(vars.blockCount),
    skippedCoverNote,
  };

  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => {
    return Object.prototype.hasOwnProperty.call(replacements, key) ? replacements[key] : '';
  });
}

export interface HydrateAgentResult {
  doc: ZmtDocument;
  markdown: string;
  hydrated: boolean;
  matchedBlocks: number;
}

/**
 * Loads an externally written Markdown file produced by a Coding/AI Agent.
 * - If it already contains `<!-- zt-meta:v1 ... -->`, parses and returns it untouched.
 * - If it contains `<!-- zt:<id> -->` anchors (including `keep` / `p=N`) without `zt-meta:v1`,
 *   merges them losslessly with `meta` so exact physical PDF page numbers, bboxes, and `src`
 *   are restored for paragraph-level jumping and selection sync.
 * - If it has no anchors at all, falls back gracefully to `parseZmtMarkdown`.
 */
export function hydrateAgentMarkdown(
  rawMarkdown: string,
  meta: ZmtDocumentMeta | null | undefined
): HydrateAgentResult {
  if (inspectMarkdown(rawMarkdown).hasMeta || !meta || !Array.isArray(meta.blocks) || meta.blocks.length === 0) {
    const doc = parseZmtMarkdown(rawMarkdown);
    return { doc, markdown: rawMarkdown, hydrated: false, matchedBlocks: doc.blocks.length };
  }

  // Strip optional leading `<!-- zmt-source:v1 ... -->` comment if Agent copied it over
  const cleanedBody = rawMarkdown.replace(/^<!--\s*zmt-source:v1[\s\S]*?-->\s*/i, '');
  const sections = parseAnchorSectionList(cleanedBody);
  if (sections.length === 0) {
    const doc = parseZmtMarkdown(rawMarkdown);
    return { doc, markdown: rawMarkdown, hydrated: false, matchedBlocks: 0 };
  }

  const byId = new Map<string, string>();
  for (const s of sections) {
    if (s.content) byId.set(s.id, s.content);
  }

  const seenIds = new Set<string>();
  const mergedBlocks: TranslatedBlock[] = [];
  let matchedBlocks = 0;

  for (const mb of meta.blocks) {
    seenIds.add(mb.id);
    const translated = byId.get(mb.id);
    if (translated !== undefined) {
      matchedBlocks++;
    }
    mergedBlocks.push({
      id: mb.id,
      page: typeof mb.page === 'number' ? mb.page : 0,
      type: mb.type ?? 'text',
      ...(mb.bbox ? { bbox: mb.bbox } : {}),
      ...(mb.level !== undefined ? { level: mb.level } : {}),
      ...(mb.role ? { role: mb.role } : {}),
      src: mb.src ?? '',
      ...(Number.isSafeInteger(mb.sourceLength) ? { sourceLength: mb.sourceLength } : {}),
      translated: translated !== undefined ? translated : (mb.src ?? ''),
    });
  }

  // Preserve any extra anchored blocks added by the Agent
  for (const s of sections) {
    if (!seenIds.has(s.id) && s.content) {
      mergedBlocks.push({
        id: s.id,
        page: s.pageHint ?? (mergedBlocks.length > 0 ? mergedBlocks[mergedBlocks.length - 1].page : 0),
        type: 'text',
        src: '',
        translated: s.content,
      });
    }
  }

  // Only hydrate if at least one block ID matched the local index
  if (matchedBlocks === 0) {
    const doc = parseZmtMarkdown(rawMarkdown);
    return { doc, markdown: rawMarkdown, hydrated: false, matchedBlocks: 0 };
  }

  const { version: _v, coordSpace: _c, blocks: _b, ...metaWithoutBlocks } = meta;
  const serialized = serializeZmtMarkdown(
    { ...metaWithoutBlocks, createdAt: meta.createdAt || new Date().toISOString() },
    mergedBlocks
  );
  const doc = parseZmtMarkdown(serialized);
  return {
    doc,
    markdown: serialized,
    hydrated: true,
    matchedBlocks,
  };
}
