import { normalizeText } from '../align/matcher.js';
import type { CoverPageDecision, SourceBlock } from '../types.js';

export interface CoverPageSignal {
  label: string;
  pattern: RegExp;
  weight: number;
}

export interface CoverPageRule {
  id: string;
  publisher: string;
  signals: readonly CoverPageSignal[];
  minScore: number;
  minMatchedSignals: number;
  /** Some repositories (e.g. ResearchGate/HAL) display a short abstract preview on the cover sheet. */
  allowAbstractPreview?: boolean;
}

/**
 * Declarative publisher cover-page rules.
 * To add a new publisher/repository cover sheet, append a new entry here.
 */
export const COVER_PAGE_RULES: readonly CoverPageRule[] = [
  {
    id: 'iopscience',
    publisher: 'IOPscience',
    minScore: 4,
    minMatchedSignals: 2,
    signals: [
      { label: 'IOPscience 标识', pattern: /\biopscience\b/i, weight: 2.5 },
      { label: 'IOP 下载 IP 声明', pattern: /this content was downloaded from\s+ip address\b/i, weight: 3 },
      { label: 'IOP 在线更新提示', pattern: /view the article online for updates and enhancements/i, weight: 3 },
      { label: 'IOP 推荐文章栏', pattern: /\byou may also like\b/i, weight: 2.5 },
      {
        label: 'IOP 本期目录/期刊首页链接',
        pattern: /view the table of contents for this issue|go to the journal homepage for more/i,
        weight: 2.5,
      },
      { label: 'IOP 下载详情', pattern: /\bdownload details\s*:/i, weight: 2.5 },
      { label: 'IOP 条款提示', pattern: /please note that terms and conditions apply/i, weight: 2 },
      { label: 'IOP 相关内容/近期引用', pattern: /\b(?:related content|recent citations)\b/i, weight: 1.5 },
      {
        label: 'IOP 录用稿声明',
        pattern: /\baccepted manuscript\b[\s\S]{0,160}\bversion of record\b/i,
        weight: 2.5,
      },
      { label: 'IOP 引用提示', pattern: /\bto cite this article\s*:/i, weight: 1.5 },
      { label: 'IOP Publishing 标识', pattern: /\biop publishing\b/i, weight: 1 },
    ],
  },
  {
    id: 'researchgate',
    publisher: 'ResearchGate',
    minScore: 5,
    minMatchedSignals: 2,
    allowAbstractPreview: true,
    signals: [
      {
        label: 'ResearchGate 统计提示',
        pattern: /see discussions,\s*stats,\s*and author profiles for this publication at/i,
        weight: 3.5,
      },
      { label: 'ResearchGate 链接', pattern: /researchgate\.net\/publication\//i, weight: 2.5 },
      { label: 'ResearchGate 上传声明', pattern: /all content following this page was uploaded by/i, weight: 3 },
      {
        label: 'ResearchGate 文件增强提示',
        pattern: /the user has requested enhancement of the downloaded file/i,
        weight: 3,
      },
      { label: 'ResearchGate 引用/阅读计数', pattern: /\bcitations\b[\s\S]{0,40}\breads\b/i, weight: 2 },
    ],
  },
  {
    id: 'jstor',
    publisher: 'JSTOR',
    minScore: 5,
    minMatchedSignals: 2,
    signals: [
      {
        label: 'JSTOR 使用条款声明',
        pattern: /your use of the jstor archive indicates your acceptance of the terms/i,
        weight: 3.5,
      },
      { label: 'JSTOR 机构介绍', pattern: /jstor is a not-for-profit service/i, weight: 3 },
      { label: 'JSTOR Stable URL', pattern: /stable url\s*:?\s*https?:\/\/(?:www\.)?jstor\.org\/stable\//i, weight: 2.5 },
      {
        label: 'JSTOR 数字化合作声明',
        pattern: /collaborating with jstor to digitize,\s*preserve/i,
        weight: 2.5,
      },
      { label: 'JSTOR 访问时间', pattern: /\baccessed\s*:\s*\d{1,2}[-/]\d{1,2}[-/]\d{4}/i, weight: 1.5 },
    ],
  },
  {
    id: 'tandf',
    publisher: 'Taylor & Francis',
    minScore: 5,
    minMatchedSignals: 2,
    signals: [
      { label: 'T&F 下载声明', pattern: /this article was downloaded by\s*:/i, weight: 3 },
      {
        label: 'T&F 访问条款',
        pattern: /full terms\s*&\s*conditions of access and use can be found at/i,
        weight: 3.5,
      },
      { label: 'T&F 域名', pattern: /\btandfonline\.com\//i, weight: 2 },
      { label: 'T&F 投稿引导', pattern: /submit your article to this journal/i, weight: 2.5 },
      { label: 'T&F 相关文章/Crossmark', pattern: /view related articles|view crossmark data/i, weight: 2 },
      { label: 'T&F 出版商信息', pattern: /publisher\s*:\s*taylor\s*&\s*francis/i, weight: 2 },
    ],
  },
  {
    id: 'hal',
    publisher: 'HAL Open Archive',
    minScore: 5,
    minMatchedSignals: 2,
    allowAbstractPreview: true,
    signals: [
      {
        label: 'HAL 开放档案声明',
        pattern: /hal is a multi-disciplinary open access archive|l['’]archive ouverte pluridisciplinaire hal/i,
        weight: 3.5,
      },
      { label: 'HAL ID', pattern: /\bhal id\s*:\s*hal-[a-z0-9]+/i, weight: 3 },
      { label: 'HAL 域名', pattern: /\b(?:hal\.archives-ouvertes\.fr|hal\.science)\b/i, weight: 2.5 },
      { label: 'HAL 提交时间', pattern: /\bsubmitted on\s+\d{1,2}\s+[a-z]+\s+\d{4}/i, weight: 1.5 },
    ],
  },
  {
    id: 'generic-download-cover',
    publisher: '学术平台下载封面页',
    minScore: 5,
    minMatchedSignals: 2,
    signals: [
      {
        label: '下载来源与 IP/时间追踪',
        pattern: /(?:downloaded|accessed)\s+from\b[\s\S]{0,120}(?:\bip address\b|\bon\s+\d{1,2}\s+[a-z]+\s+\d{4}|\b\d{4}[-/]\d{2}[-/]\d{2}\b)/i,
        weight: 3,
      },
      {
        label: '条款与版权声明页脚',
        pattern: /terms\s+(?:and|&)\s+conditions\s+(?:apply|of\s+(?:use|access))|all rights reserved[\s\S]{0,80}downloaded/i,
        weight: 2.5,
      },
      {
        label: '平台推荐列表',
        pattern: /\b(?:you may also like|recommended articles|related articles|view the table of contents)\b/i,
        weight: 2.5,
      },
      {
        label: '开放仓储封面说明',
        pattern: /open access (?:repository|archive)[\s\S]{0,100}(?:deposit|preprint|version of record)/i,
        weight: 2.5,
      },
    ],
  },
];

const BODY_SECTION_RE =
  /^(?:(?:\d+(?:\.\d+)*|[ivxlcdm]+)[.)]?\s+)(?:introduction|background|methods?|methodology|materials?\s+and\s+methods?|experimental(?:\s+section)?|results?(?:\s+and\s+discussion)?|discussion|conclusions?)\s*[:：.]?$/i;
const BODY_SECTION_CN_RE = /^(?:[一二三四五六七八九十]+[、.]|\d+[.、])\s*(?:引言|绪论|背景|研究方法|方法|实验|结果|讨论|结论)\s*$/;
const ABSTRACT_MARKER_RE = /(?:^|\n)\s*(?:abstract|summary|résumé|resumen|resumo|摘\s*要|要旨)(?=\s|[:：.—-]|$)/i;
const BOILERPLATE_RE =
  /downloaded from|download details|terms\s+(?:and|&)\s+conditions|all rights reserved|creative commons|cc\s+by|version of record|accepted manuscript|iopscience|iop publishing|researchgate|jstor|tandfonline|open access (?:repository|archive)|hal is a multi-disciplinary|you may also like|related content|view the article online|view the table of contents|submit your article|please note that|authorized licensed use/i;
const INLINE_CITATION_RE = /\[\s*\d+(?:\s*[-–,]\s*\d+)*\s*\]|\([A-Z][a-z]+(?:\s+et\s+al\.)?,?\s*(?:19|20)\d{2}[a-z]?\)/g;

function isBoilerplateBlock(text: string): boolean {
  return BOILERPLATE_RE.test(text);
}

function isLongAcademicProse(text: string, minLen: number): boolean {
  if (text.length < minLen || isBoilerplateBlock(text)) return false;
  // Must contain sentence punctuation typical of real prose
  return /[a-z]{3,}\.\s+[A-Z]|[\u4e00-\u9fff].{15,}[。！？]/.test(text);
}

function hasSubstantiveBodyVeto(page0Blocks: SourceBlock[], rule: CoverPageRule): boolean {
  let hasAbstract = false;
  let longProse220 = 0;
  let longProse240 = 0;
  let nonBoilerplateChars = 0;
  let citationCount = 0;
  let equationCount = 0;

  for (const b of page0Blocks) {
    const text = b.src.trim();
    if (!text) continue;
    if (rule.id === 'iopscience') {
      // A short Letter may carry the citation strip on its actual first page.
      // Look at individual lines too: some PDF extractors fold the strip into the body.
      if (/(?:^|\n)\s*(?:introduction|methods?|results?(?: and discussion)?|conclusions?|引言|绪论|研究方法|实验结果|结果与讨论|结论)\s*(?:$|\n|[:：.—])/i.test(text)) return true;
      if (/(?:^|[.!?\n]\s*|\s)we\s+(?:find|observe|report|show|demonstrate|investigate|present|study|measure|derive|propose)\b[^\n]*[.!?]/i.test(text)
        || /(?:本文|我们|本研究|结果表明)[^\n]*[。！？]/.test(text)) return true;
      if (!isBoilerplateBlock(text) && isLongAcademicProse(text, 100)) return true;
    }
    if (b.type === 'equation') {
      equationCount++;
      continue;
    }
    if (b.type === 'heading') {
      if (BODY_SECTION_RE.test(text) || BODY_SECTION_CN_RE.test(text)) {
        return true;
      }
    } else if (BODY_SECTION_RE.test(text) || BODY_SECTION_CN_RE.test(text)) {
      return true;
    }

    if (ABSTRACT_MARKER_RE.test(text)) {
      hasAbstract = true;
    }

    if (!isBoilerplateBlock(text)) {
      nonBoilerplateChars += text.length;
      if (isLongAcademicProse(text, 220)) longProse220++;
      if (isLongAcademicProse(text, 240)) longProse240++;
      const cites = text.match(INLINE_CITATION_RE);
      if (cites) citationCount += cites.length;
    }
  }

  // Normal article first page with Abstract + substantial prose (unless rule explicitly allows abstract preview)
  if (!rule.allowAbstractPreview && hasAbstract && longProse220 >= 1) {
    return true;
  }
  // Two or more substantial body paragraphs on page 1 -> real paper page
  if (longProse240 >= 2) {
    return true;
  }
  // Long non-boilerplate body with citations or equations -> real paper page
  if (nonBoilerplateChars >= 1400 && (citationCount >= 2 || equationCount >= 1)) {
    return true;
  }

  return false;
}

function titleTokenOverlap(a: string, b: string): number {
  const tokensA = new Set(a.split(' ').filter((t) => t.length >= 2));
  const tokensB = new Set(b.split(' ').filter((t) => t.length >= 2));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let hits = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) hits++;
  }
  return hits / Math.min(tokensA.size, tokensB.size);
}

function hasPage2Corroboration(page0Blocks: SourceBlock[], page1Blocks: SourceBlock[]): boolean {
  if (page1Blocks.length === 0) return false;

  // Check if page 2 starts with Abstract / 1. Introduction
  const page1Head = page1Blocks.slice(0, 12);
  if (page1Head.some((b) => ABSTRACT_MARKER_RE.test(b.src) || BODY_SECTION_RE.test(b.src.trim()) || BODY_SECTION_CN_RE.test(b.src.trim()))) {
    return true;
  }

  // Check if a prominent title on page 1 repeats on page 2
  const page0Titles = page0Blocks
    .filter((b) => b.type === 'heading' || b.src.length <= 240)
    .map((b) => normalizeText(b.src))
    .filter((t) => t.length >= 18);

  if (page0Titles.length === 0) return false;
  const page1Norms = page1Head
    .map((b) => normalizeText(b.src))
    .filter((t) => t.length >= 18);

  for (const t0 of page0Titles) {
    for (const t1 of page1Norms) {
      if (t0 === t1 || t0.includes(t1) || t1.includes(t0) || titleTokenOverlap(t0, t1) >= 0.7) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Identifies publisher/repository cover pages (physical page 0) that should be
 * excluded from both translation and the generated `.zh.md` file.
 * Never modifies `block.page` of remaining blocks so PDF page indices stay zero-offset.
 */
export function detectCoverPages(
  blocks: SourceBlock[],
  rules: readonly CoverPageRule[] = COVER_PAGE_RULES
): CoverPageDecision[] {
  if (blocks.length === 0) return [];
  // Never drop page 0 on a single-page document
  if (!blocks.some((b) => b.page > 0)) return [];

  const page0Blocks = blocks.filter((b) => b.page === 0);
  if (page0Blocks.length === 0) return [];
  const page1Blocks = blocks.filter((b) => b.page === 1);

  const page0Text = page0Blocks.map((b) => b.src).join('\n');
  const corroborated = hasPage2Corroboration(page0Blocks, page1Blocks);

  let best: { rule: CoverPageRule; score: number; matchedSignals: string[] } | null = null;

  for (const rule of rules) {
    if (hasSubstantiveBodyVeto(page0Blocks, rule)) continue;

    let score = 0;
    const matchedSignals: string[] = [];
    for (const sig of rule.signals) {
      if (sig.pattern.test(page0Text)) {
        score += sig.weight;
        matchedSignals.push(sig.label);
      }
    }
    if (matchedSignals.length === 0) continue;
    if (corroborated) {
      score += 1.5;
    }

    if (score >= rule.minScore && matchedSignals.length >= rule.minMatchedSignals) {
      if (!best || score > best.score) {
        best = { rule, score, matchedSignals };
      }
    }
  }

  if (!best) return [];
  return [
    {
      page: 0,
      ruleId: best.rule.id,
      publisher: best.rule.publisher,
      matchedSignals: best.matchedSignals,
    },
  ];
}
