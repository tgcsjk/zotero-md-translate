import type { CoverPageDecision, PaperContext, SourceBlock } from '../types.js';
import { detectCoverPages } from './coverPage.js';
import {
  FRONT_DATE_RE,
  isAffiliationLike,
  isBylineLike,
  isSequentialAffiliationContinuation,
  restructureDocumentBlocks,
} from './documentRestructure.js';

const REFERENCES = /^(?:(?:\d+(?:\.\d+)*|[ivxlcdm]+)[.)]?\s+)?(?:references(?: cited)?|literature cited|works cited|bibliography|références(?: bibliographiques)?|bibliographie|referencias(?: bibliográficas)?|referências|literaturverzeichnis|参考文献|參考文獻|引用文献|参考资料)\s*[:：.]?$/i;
const BODY_START = /^(?:(?:\d+|[ivxlcdm]+)[.)]?\s+)?(?:(?:abstract|summary|résumé|resumen|resumo|introduction|keywords?|background)(?=\s|[:：.—-]|$)|摘\s*要|关键词|引言|绪论|緒論|要旨)/i;
const BACK_SECTION = /^(?:appendi(?:x|ces)|supplement(?:ary)?(?: materials?)?|supporting information|acknowledg(?:e)?ments?|author contributions|data availability|funding|conflicts? of interest|notes?)\b|^(?:附录|附錄|致谢|致謝|补充材料)/i;
const CONTACT = /^[\\*†‡,\s]*(?:(?:e-?mail(?: address)?|correspond(?:ing author|ence)(?: to)?|通讯作者)\s*[:：]?\s*)?[\w.+%-]+@[\w.-]+\.\w+[.,;]?$/i;
const IDENTIFIER = /^(?:(?:doi\s*[:：]?\s*|https?:\/\/(?:dx\.)?doi\.org\/)?10\.\d{4,9}\/\S+|(?:orcid\s*[:：]?\s*|https?:\/\/orcid\.org\/)?\d{4}-\d{4}-\d{4}-[\dX]{4}|pacs\s*(?:number(?:\(s\)|s)?|nos?\.?|codes?)?\s*[:：]?\s*\d{2}\.\d{2}\.[-+A-Za-z0-9]{1,4}.*)$/i;

function marginKey(block: SourceBlock): string | undefined {
  const { bbox, src, type } = block;
  if (!bbox || src.length > 170 || !['text', 'heading', 'other'].includes(type)) return;
  const edge = bbox[3] <= 95 ? 'top' : bbox[1] >= 905 ? 'bottom' : '';
  if (!edge || bbox[3] - bbox[1] > 46) return;
  // Only mask page counters at the edges, not figure numbers in a caption.
  const key = src.toLowerCase().replace(/\s+/g, ' ').trim().replace(/^\d+\s|\s\d+$/g, '#');
  return edge + ':' + key;
}

function runningBlocks(blocks: SourceBlock[], firstContentPage: number): Set<SourceBlock> {
  const result = new Set<SourceBlock>();
  const byMargin = new Map<string, SourceBlock[]>();
  for (const b of blocks) {
    if (b.role === 'running') {
      result.add(b);
      continue;
    }
    const key = marginKey(b);
    if (!key) continue;
    if (/^(?:[-–—]?\s*(?:page\s*)?\d+(?:\s*[-–—/]\s*\d+|\s+of\s+\d+)?\s*[-–—]?|第\s*\d+\s*页|©\s*\d{4}.{0,90}|\d{4}-[\dX]{4}[=/]\S+.*)$/i.test(b.src)) {
      result.add(b);
      continue;
    }
    const group = byMargin.get(key) ?? [];
    group.push(b);
    byMargin.set(key, group);
  }
  for (const group of byMargin.values()) {
    if (new Set(group.map((b) => b.page)).size < 2) continue;
    for (const b of group) {
      // A full article title may also be used as the short running title.
      if (b.page === firstContentPage && b.type === 'heading' && (b.level === 1 || b.bbox![1] >= 55)) continue;
      result.add(b);
    }
  }
  return result;
}

// Detect a numbered bibliography even when the PDF has no References heading.
// A leading citation in prose is not sufficient evidence.
function startsBibliography(blocks: SourceBlock[], index: number): boolean {
  const text = blocks[index].src;
  if (!/^(?:[-*]\s*)?(?:\[\s*1\s*\]|1[.)]\s)/.test(text)) return false;
  const excerpt = blocks.slice(index, index + 5).map((b) => b.src).join('\n').slice(0, 2400);
  const second = excerpt.search(/(?:\n|[.)]\s+)(?:[-*]\s*)?(?:\[\s*2\s*\]|2[.)]\s)/);
  if (second < 0) return false;
  const firstEntry = excerpt.slice(0, second);
  if (/\n(?:[-*]\s*)?(?:\[\s*1\s*\]|1[.)]\s)/.test(firstEntry)) return false;
  const publication = /\b(?:18|19|20)\d{2}[a-z]?\b|10\.\d{4,9}\/|arxiv:/i;
  return /(?:\p{Lu}\.\s*\p{Lu}|\p{L}{2,},|\(\d{4}\)|doi\b|arxiv:)/u.test(firstEntry) &&
    publication.test(firstEntry) && publication.test(excerpt.slice(second));
}

function identifyPreserved(blocks: SourceBlock[], firstContentPage: number): Set<SourceBlock> {
  const keep = new Set<SourceBlock>();
  let front = true;
  let bibliography = false;
  let lastAffBlock: SourceBlock | undefined;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const text = b.src.trim();
    if ((b.role && b.role !== 'toc') || b.type === 'equation' || b.type === 'code') {
      if (b.role === 'affiliation' && front) lastAffBlock = b;
      keep.add(b);
      continue;
    }
    if (b.type === 'figure_caption' || b.type === 'table') continue;
    if (bibliography && (b.type === 'heading' || BACK_SECTION.test(text) || BODY_START.test(text))) bibliography = false;
    if (REFERENCES.test(text) || startsBibliography(blocks, i)) bibliography = true;
    if (bibliography || IDENTIFIER.test(text) || CONTACT.test(text)) {
      keep.add(b);
      continue;
    }
    if (b.page !== firstContentPage || i >= 20 || BODY_START.test(text) ||
        /(?:\babstract\b|摘要|关键词|要旨)\s*[:：.—-]/i.test(text)) front = false;
    if (!front) continue;
    if (b.type === 'heading') {
      continue;
    }
    const next = blocks[i + 1];
    const nearAffiliation = !!next && (next.role === 'affiliation' || isAffiliationLike(next.src));
    // An unmarked first line may be a title about a hospital or university.
    const likelyTitle = i === 0 && !/^(?:authors?\s*[:：]|作者[：:])/i.test(text);
    const isAff =
      !likelyTitle &&
      (isAffiliationLike(text) || isSequentialAffiliationContinuation(lastAffBlock, b));
    if (FRONT_DATE_RE.test(text) || isAff || (!likelyTitle && isBylineLike(text, nearAffiliation))) {
      if (isAff) lastAffBlock = b;
      keep.add(b);
    } else if (text.length > 240 || /[。!?]$|[a-z]\.$/.test(text)) {
      front = false;
    }
  }
  return keep;
}

export interface TranslationPlanOptions {
  filterNonContent?: boolean;
  filterCoverPage?: boolean;
}

export interface TranslationPlan {
  visible: SourceBlock[];
  preserved: Set<SourceBlock>;
  pending: SourceBlock[];
  skippedCoverPages: CoverPageDecision[];
}

export function planTranslation(
  blocks: SourceBlock[],
  filter: boolean | TranslationPlanOptions = true
): TranslationPlan {
  const filterNonContent = typeof filter === 'boolean' ? filter : filter.filterNonContent ?? true;
  const filterCoverPage = typeof filter === 'boolean' ? filter : filter.filterCoverPage ?? true;

  const skippedCoverPages = filterCoverPage ? detectCoverPages(blocks) : [];
  const skippedPageSet = new Set(skippedCoverPages.map((d) => d.page));
  // Preserve every remaining block's original 0-based physical PDF page number (zero offset).
  const afterCover = skippedPageSet.size > 0
    ? blocks.filter((b) => !skippedPageSet.has(b.page))
    : blocks;
  const firstContentPage = afterCover[0]?.page ?? 0;

  const running = filterNonContent ? runningBlocks(afterCover, firstContentPage) : new Set<SourceBlock>();
  const visible = filterNonContent
    ? restructureDocumentBlocks(afterCover, { firstContentPage, runningBlocks: running }).blocks
    : afterCover;
  const visibleFirstPage = visible[0]?.page ?? firstContentPage;
  const preserved = filterNonContent
    ? identifyPreserved(visible, visibleFirstPage)
    : new Set(visible.filter((b) => b.type === 'equation' || b.type === 'code'));
  return {
    visible,
    preserved,
    pending: visible.filter((b) => !preserved.has(b)),
    skippedCoverPages,
  };
}

export function paperContext(paper: PaperContext | undefined, pending: SourceBlock[]): PaperContext {
  const clean = (value?: string) => value?.replace(/<\/?(?:i|em|sup|sub|b|strong)>/gi, '')
    .replace(/\s+/g, ' ').trim().slice(0, 360);
  const first = pending[0];
  const inferred = first && first.page <= 1 && first.type === 'heading' && !BODY_START.test(first.src)
    ? first.src : undefined;
  return { title: clean(paper?.title) || clean(inferred), journal: clean(paper?.journal) };
}
