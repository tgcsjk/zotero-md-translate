import { computeTextMatchScore, normalizeText } from '../align/matcher.js';
import type { BBox, SourceBlock } from '../types.js';

export interface RestructureOptions {
  firstContentPage: number;
  runningBlocks?: Set<SourceBlock>;
}

export interface RestructureResult {
  blocks: SourceBlock[];
  extractedContacts: number;
  hasDoi: boolean;
  hasPacs: boolean;
  mergedParagraphs: number;
  repairedTocEntries: number;
  droppedCaptionNoise: number;
  mergedCaptions: number;
  relocatedAffiliations: number;
}

export interface TocParsedEntry {
  depth: number;
  sectionNum?: string;
  title: string;
  pageLabel?: string;
  rawText: string;
  hasStructuredCue: boolean;
  x0?: number;
}

interface ExtractedMetaItem {
  value: string;
  source: SourceBlock;
}

interface AnnotatedBlock {
  block: SourceBlock;
  hadInterveningStrip: boolean;
  wasRunning?: boolean;
}

// --- Shared Regex Constants ---

const REFERENCES_RE =
  /^(?:(?:\d+(?:\.\d+)*|[ivxlcdm]+)[.)]?\s+)?(?:references(?: cited)?|literature cited|works cited|bibliography|références(?: bibliographiques)?|bibliographie|referencias(?: bibliográficas)?|referências|literaturverzeichnis|参考文献|參考文獻|引用文献|参考资料)\s*[:：.]?$/i;

const BODY_INTRO_RE =
  /^(?:(?:\d+(?:\.\d+)*|[ivxlcdm]+)[.)]?\s+)?(?:introduction|background|overview|引言|绪论|緒論)\s*[:：.]?$/i;

const ABSTRACT_HEADING_RE =
  /^(?:abstract|summary|résumé|resumen|resumo|摘\s*要|要旨)\s*[:：.—-]?$/i;

const ABSTRACT_INLINE_RE =
  /^(?:abstract|summary|résumé|resumen|resumo|摘\s*要|要旨)\s*[:：.—-]\s*/i;

const TOC_HEADING_RE = /^(?:table\s+of\s+contents|contents|目\s*录|目\s*錄)\s*[:：.]?$/i;

export const FRONT_DATE_RE =
  /^\(?(?:received|submitted|accepted|revised|published(?: online)?|available online|收稿日期|接收日期)[ :：].{0,220}\d{4}\s*[).。]?\s*$/i;

const FRONT_UI_BADGE_RE = /^(?:check\s+for\s+updates|crossmark)$/i;

const EMAIL_RE = /[\w.+%-]+@[\w.-]+\.[A-Za-z]{2,}/;

const CONTACT_LABEL_RE =
  /^(?:<sup>[\d,*†‡§¶✉\uFE0F\s]{1,12}<\/sup>\s*|[\\*†‡§¶✉\uFE0F]+[\s,]*|[a-z0-9]\)\s*){0,2}(?:e-?mail(?:\s+address(?:es)?)?|electronic\s+address(?:es)?|correspond(?:ing\s+author|ence)(?:\s+to)?|author\s+to\s+whom\s+correspondence\s+should\s+be\s+addressed|for\s+correspondence|通讯作者|通信作者|联系邮箱|电子邮箱|邮箱)\b/i;

const AUTHOR_FOOTNOTE_RE =
  /^(?:<sup>[\d,*†‡§¶✉\uFE0F\s]{1,12}<\/sup>\s*|[\\*†‡§¶✉\uFE0F]+[\s,]*|[a-z0-9]\)\s*){0,2}(?:present\s+address|current\s+address|permanent\s+address|also\s+at|on\s+leave\s+from|these\s+authors\s+contributed\s+equally|equal\s+contribution|orcid)\b/i;

const ORCID_RE = /(?:orcid\s*[:：]?\s*|https?:\/\/orcid\.org\/)\d{4}-\d{4}-\d{4}-[\dX]{4}/i;

const AFFILIATION_RE =
  /(?:^|[^\p{L}])(?:universit(?:y|ies|ät|é|à|eit)|universidad(?:e)?|institut(?:e|o)?|department|division of|school of|faculty of|laborator(?:y|ies|io)|hospital|college|academy of|(?:research|innovation|national|international|collaborative|state|key|joint)?\s*cent(?:er|re)\s+(?:for|of)|centro de|max[- ]planck|cnrs|cern|nist|nasa)(?!\p{L})|大学|大學|研究所|研究院|科学院|医院|醫院|学院|學院|研究中心|创新中心|重点实验室|实验室|中心/iu;

const AFFILIATION_GLOBAL_RE = new RegExp(AFFILIATION_RE.source, 'giu');

const PROSE_AFFILIATION_VETO_RE =
  /[。!?]|\b(?:we|our|this|is|are|was|were|has|have|shows?|using|investigat\w*|overview|reported|observed|measured|demonstrate\w*|conclude\w*|see\s+(?:ref|fig|eq|table|\[\d))/i;

const INLINE_SUP_SPLIT_RE =
  /(?<=[.;])\s+(?=(?:<sup>[\d,*†‡§¶✉\uFE0F\s]{1,12}<\/sup>|[¹²³⁴⁵⁶⁷⁸⁹⁰*†‡§¶✉\uFE0F]+)\s*(?=[A-Z\p{Script=Han}]|e-?mail|electronic|correspond))/giu;

const PUBLISHER_FOOTER_RE =
  /^(?:published\s+by\s+the\s+american\s+physical\s+society|©\s*\d{4}.{0,160}|\d{4}-[\dX]{4}\/\d{4}\/\d+\([^)]+\)\/\S+|all\s+rights\s+reserved\.?|this\s+article\s+is\s+licensed\s+under|licensee\s+mdpi|open\s+access\s+article\s+distributed)/i;

const DOI_CAPTURE_RE =
  /(?:(?:digital\s+object\s+identifier|doi)\s*[:：]?\s*|https?:\/\/(?:dx\.)?doi\.org\/)(10\.\d{4,9}\/\s*[^\s,;\]，。；：！？、）\u3400-\u9fff]+)/i;

const PACS_LABEL_ONLY_RE =
  /^(?:pacs\s*(?:number(?:\(s\)|s)?|nos?\.?|codes?)?|physics\s+and\s+astronomy\s+classification\s+scheme(?:\s*\(pacs\))?)\s*[:：]?\s*$/i;

const PACS_CODE_TOKEN = '\\d{2}\\s*\\.\\s*\\d{2}\\s*\\.\\s*[-+A-Za-z0-9]{1,4}';
const PACS_CAPTURE_RE = new RegExp(
  `(?:pacs\\s*(?:number(?:\\(s\\)|s)?|nos?\\.?|codes?)?|physics\\s+and\\s+astronomy\\s+classification\\s+scheme(?:\\s*\\(pacs\\))?)\\s*[:：]?\\s*(${PACS_CODE_TOKEN}(?:\\s*[,;]\\s*${PACS_CODE_TOKEN})*)\\.?`,
  'i'
);

const FIGURE_CAPTION_HEAD_RE =
  /^(?:(?:extended\s+data|supplementary|supplemental|supporting)\s+)?(?:fig(?:ure)?s?\.?|scheme|plate|chart)\s*(?:[A-Z]?\d+[a-z]?|[IVXLCDM]+)(?:\s*[:：.|—–\-]|\s+)|^(?:扩展数据|补充|附)?图\s*[A-Za-z]?\d+(?:\s*[:：.|—–\-]|\s|$)/i;

const TABLE_CAPTION_HEAD_RE =
  /^(?:(?:extended\s+data|supplementary|supplemental|supporting)\s+)?table\s*(?:[A-Z]?\d+[a-z]?|[IVXLCDM]+)(?:\s*[:：.|—–\-]|\s+)|^(?:扩展数据|补充|附)?表\s*[A-Za-z]?\d+(?:\s*[:：.|—–\-]|\s|$)/i;

const PACS_CODE_LIST_RE =
  /^\d{2}\s*\.\s*\d{2}\s*\.\s*[-+A-Za-z0-9]{1,3}(?:\s*[,;]\s*\d{2}\s*\.\s*\d{2}\s*\.\s*[-+A-Za-z0-9]{1,3})*[.]?\s*$/;

const PROSE_DOI_VETO_RE =
  /\b(?:available\s+at|data(?:set|base)?|code|software|repository|zenodo|figshare|github|supplemental|supplementary|supporting\s+information|archived|deposited|can\s+be\s+found|see\s+(?:also|ref)|downloaded\s+from)\b/i;

const PROSE_EMAIL_VETO_RE =
  /\b(?:data(?:set|base)?|available\s+(?:from|upon|at)|reasonable\s+request|upon\s+request|source\s+code|we\s+(?:collected|analyzed|used|thank)|our\s+(?:results|study|method))\b/i;

const UNNUMBERED_TOP_SECTION_RE =
  /^(?:acknowledg(?:e)?ments?|references(?: cited)?|bibliography|appendi(?:x|ces)(?:\s+[A-Z0-9]+)?|supplementary(?:\s+materials?)?|supporting\s+information|data\s+availability|author\s+contributions|funding|conflicts?\s+of\s+interest|conclusions?|summary|introduction|outlook|discussion|notation|nomenclature|glossary|list\s+of\s+(?:figures|tables|abbreviations|symbols)|index|notes?|致谢|致謝|参考文献|參考文獻|附录|附錄|补充材料|引言|绪论|结论|总结|讨论)(?=\s|[:：.—-]|$)/i;

const ABBREVIATIONS_END_RE =
  /(?:^|[\s(])(?:e\.g|i\.e|et\s+al|vs|figs?|eqs?|refs?|secs?|tabs?|chaps?|vols?|nos?|dr|prof|mr|mrs|ms|cf|approx|ca|etc|ibid|op\.\s*cit|st|jr|sr)\.\s*$/i;

const CONNECTOR_END_RE =
  /(?:^|\s)(?:of|in|to|for|with|by|from|at|on|as|and|or|nor|but|the|a|an|that|which|who|whom|whose|where|when|while|if|then|than|into|onto|upon|through|throughout|between|among|under|over|about|against|during|without|within|is|are|was|were|be|been|being|have|has|had|can|could|may|might|must|shall|should|will|would|its|their|our|your|his|her|this|these|those|such|very|more|most|less|both|each|every|all|any|some|no|not|also|via|per|whether|because|although|though|since|until|unless|whereas|given|using|including|regarding|following)\s*$/i;

const COMPOUND_HYPHEN_PREFIXES = new Set([
  'self', 'cross', 'two', 'three', 'four', 'five', 'well', 'first', 'second', 'third',
  'long', 'short', 'high', 'low', 'mean', 'tight', 'flat', 'spin', 'zero', 'half',
  'full', 'open', 'free', 'one', 'all', 'off', 'mid', 'co', 're', 'de', 'ex', 'non',
  'pre', 'post', 'sub', 'anti', 'semi', 'quasi', 'pseudo', 'multi', 'inter', 'intra',
]);

const STRUCTURAL_NEXT_START_RE =
  /^(?:(?:\d+(?:\.\d+)*|[IVXLCDM]+|[A-Z])[.)]\s+(?:[A-Z\u4e00-\u9fff])|#{1,6}\s+|[-*•+]\s+|\(\s*[a-z0-9ivx]+\s*\)\s|(?:fig(?:ure)?\.?\s*\d+\s*[:：.]\s*(?:\(|[A-Z\u4e00-\u9fff])|table\s*(?:\d+|[IVXLCDM]+)\s*[:：.])|theorem\s*\d+|lemma\s*\d+|proposition\s*\d+|corollary\s*\d+|definition\s*\d+|proof\b|remark\s*\d+|algorithm\s*\d+|参考文献|附录|图\s*\d+\s*[:：.]|表\s*\d+\s*[:：.]|第[一二三四五六七八九十\d]+[章节部分]|[一二三四五六七八九十]+[、.])/i;

const NON_PAGE_PRECEDING_WORD_RE =
  /\b(?:section|sec\.?|part|chapter|chap\.?|dimension|dim\.?|type|case|model|order|phase|spin|level|tier|stage|step|version|ver\.?|eq\.?|equation|fig\.?|figure|tab\.?|table|ref\.?|appendix|in|of|for|to|from|by|at|with|and|or|vs\.?|versus|as|the|a|an|on|over|under|between|into|modulo|rank|class|group|index|mode|band|layer|state|point|line|axis|limit|regime)\s*$/i;

const CHEMICAL_OR_CODE_GLUED_RE =
  /(?:^|[\s(])(?:H|CO|NO|SO|O|N|CH|NH|SiO|TiO|Al|Fe|Cu|Ni|Zn|Ga|La|Sr|Ba|Bi|MoS|WS|NbSe|AdS|CFT|GPT|LLaMA|Qwen|BERT|ResNet|VGG|SU|SO|SL|GL|Sp|Z|U|S|R|C|D|T|L|B|E|F|K|M|P|Q|V|W|X|Y)\d+$/i;

// --- Normalization Helpers ---

export function normalizeDoiText(raw: string): string | null {
  const m = raw.match(DOI_CAPTURE_RE);
  if (!m) return null;
  let id = m[1].replace(/^10\.(\d{4,9})\/\s+/, '10.$1/');
  // Clean accidental line breaks inside DOI
  id = id.replace(/[\r\n]+/g, '').trim();
  // Trim trailing sentence/enclosing punctuation (preserving balanced parens like S0010(99))
  while (id.length > 0 && /[.,;:\]]$/.test(id)) {
    id = id.slice(0, -1);
  }
  while (id.endsWith(')') && (id.match(/\)/g)?.length ?? 0) > (id.match(/\(/g)?.length ?? 0)) {
    id = id.slice(0, -1);
  }
  // Remove trailing punctuation left behind
  id = id.replace(/[.,;:]+$/, '');
  if (!/^10\.\d{4,9}\/\S+$/.test(id)) return null;
  return `DOI: ${id}`;
}

export function normalizePacsText(raw: string): string | null {
  let body = '';
  const m = raw.match(PACS_CAPTURE_RE);
  if (m) {
    body = m[1];
  } else if (PACS_CODE_LIST_RE.test(raw.trim())) {
    body = raw.trim();
  } else {
    return null;
  }

  // Stop if prose leaked after a semicolon or period + capital word
  body = body.replace(/\s*\.\s+[A-Z][a-z].*$/, '');
  // Normalize spaces around dots and hyphens inside PACS codes like "74. 20. -z" -> "74.20.-z"
  body = body
    .replace(/\s*\.\s*/g, '.')
    .replace(/\s*-\s*/g, '-')
    .replace(/\s*\+\s*/g, '+')
    .replace(/\s*[,;]\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  body = body.replace(/[.,;\s]+$/, '');

  // Extract valid PACS codes (e.g. 74.20.-z, 03.65.Vf, 71.10.Pm)
  const codes = body.match(/\d{2}\.\d{2}\.[-+A-Za-z0-9]{1,3}/g);
  if (!codes || codes.length === 0) return null;
  return `PACS numbers: ${codes.join(', ')}`;
}

function normalizeContactKey(line: string): string {
  return line
    .replace(/<\/?(?:sup|sub|i|em|b|strong)>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function cleanLineWhitespace(line: string): string {
  return line.replace(/[ \t]+/g, ' ').trim();
}

function isLikelyAuthorEmailLine(
  line: string,
  block: SourceBlock,
  firstContentPage: number,
  isRunning: boolean
): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 280) return false;
  if (!EMAIL_RE.test(trimmed)) return false;
  if (PROSE_EMAIL_VETO_RE.test(trimmed)) return false;

  const isBottom = Boolean(block.bbox && block.bbox[1] >= 740);
  const isFrontPage = block.page <= firstContentPage + 1;
  const hasLabel = CONTACT_LABEL_RE.test(trimmed);
  const isFootnoteLike = block.type === 'footnote' || block.role === 'metadata' || isRunning;

  if (hasLabel || isFootnoteLike || isBottom || isFrontPage) return true;
  // Standalone email line anywhere outside references
  if (/^[\\*†‡§¶,\s]*[\w.+%-]+@[\w.-]+\.[A-Za-z]{2,}[.,;]?$/i.test(trimmed)) return true;
  return false;
}

function isLikelyAuthorNoteLine(
  line: string,
  block: SourceBlock,
  isBeforeBody: boolean
): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 260) return false;
  const isBottom = Boolean(block.bbox && block.bbox[1] >= 740);
  const isFootnoteLike = block.type === 'footnote' || block.role === 'metadata';
  if (ORCID_RE.test(trimmed) && (isBeforeBody || isBottom || isFootnoteLike)) return true;
  if (AUTHOR_FOOTNOTE_RE.test(trimmed) && (isBeforeBody || isBottom || isFootnoteLike)) return true;
  return false;
}

function stripInlineSpan(line: string, pattern: RegExp): string {
  const match = pattern.exec(line);
  if (!match) return line;
  // Preserve punctuation and signs on either side (in particular negative values).
  const left = line.slice(0, match.index).trimEnd();
  const right = line.slice(match.index + match[0].length).trimStart();
  return [left, right].filter(Boolean).join(' ');
}

function looksLikeCopyrightRemainder(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return (
    PUBLISHER_FOOTER_RE.test(t) ||
    /^(?:©|c\)\s*\d{4}|published\s+by|american\s+physical\s+society|issn|isbn|received\b|accepted\b|revised\b|published\b|vol\.?\s*\d+|pp\.?\s*\d+)/i.test(
      t
    ) ||
    /^[©\d\s.,;:\-/()]+$/.test(t)
  );
}

// Detect real References section start (ignore a "References" word inside the first 25% of blocks
// if it's followed by Introduction, e.g. inside a TOC or edge-case snippet).
function findRealReferencesStart(blocks: SourceBlock[]): number {
  const earlyThreshold = Math.max(4, Math.floor(blocks.length * 0.25));
  for (let i = 0; i < blocks.length; i++) {
    const t = blocks[i].src.trim();
    if (!REFERENCES_RE.test(t)) continue;
    if (i < earlyThreshold) {
      const lookahead = blocks.slice(i + 1, i + 4);
      if (lookahead.some((b) => BODY_INTRO_RE.test(b.src.trim()))) {
        continue;
      }
    }
    return i;
  }
  return blocks.length;
}

function isBodyStartBlock(block: SourceBlock): boolean {
  const t = block.src.trim();
  return (
    ABSTRACT_HEADING_RE.test(t) ||
    ABSTRACT_INLINE_RE.test(t) ||
    BODY_INTRO_RE.test(t) ||
    TOC_HEADING_RE.test(t)
  );
}

function leadingSupNumber(src: string): number | null {
  const t = src.trim();
  const supTag = t.match(/^<sup>\s*(\d{1,2})\s*<\/sup>/i);
  if (supTag) return Number(supTag[1]);
  const uniMap: Record<string, string> = {
    '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4',
    '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
  };
  const uniMatch = t.match(/^([⁰¹²³⁴⁵⁶⁷⁸⁹]{1,2})/);
  if (uniMatch) {
    return Number(uniMatch[1].split('').map((c) => uniMap[c]).join(''));
  }
  const numMatch = t.match(/^(\d{1,2})[.)]?\s+/);
  if (numMatch) return Number(numMatch[1]);
  return null;
}

export function isAffiliationLike(src: string): boolean {
  const t = src.trim();
  if (!t || t.length > 4000) return false;
  if (!AFFILIATION_RE.test(t)) return false;
  if (PROSE_AFFILIATION_VETO_RE.test(t)) return false;
  if (ABSTRACT_INLINE_RE.test(t) || /\babstract\s*[:：.—-]/i.test(t)) return false;

  if (t.length >= 460) {
    const supMatches = t.match(/<sup>[\d,*†‡§¶✉\uFE0F\s]{1,12}<\/sup>|[¹²³⁴⁵⁶⁷⁸⁹⁰]+/gu) ?? [];
    const affMatches = t.match(AFFILIATION_GLOBAL_RE) ?? [];
    const lineCount = t.split(/\r?\n/).filter((l) => l.trim()).length;
    if (supMatches.length < 2 && affMatches.length < 2 && lineCount < 2) {
      return false;
    }
  }

  const hasLeadingMarker =
    /^(?:<sup>[\d,*†‡§¶a-z\s]{1,12}<\/sup>|[¹²³⁴⁵⁶⁷⁸⁹⁰*†‡]+|\d+[.)]?\s+)/iu.test(t);
  if (/[a-z]\.$/i.test(t) && !/,/.test(t) && !hasLeadingMarker) return false;
  return true;
}

export function isSequentialAffiliationContinuation(
  prev: SourceBlock | undefined,
  cur: SourceBlock
): boolean {
  if (!prev || prev.page !== cur.page) return false;
  const t = cur.src.trim();
  if (!t || t.length >= 280) return false;
  if (
    PROSE_AFFILIATION_VETO_RE.test(t) ||
    CONTACT_LABEL_RE.test(t) ||
    AUTHOR_FOOTNOTE_RE.test(t) ||
    EMAIL_RE.test(t) ||
    FRONT_DATE_RE.test(t)
  ) {
    return false;
  }
  const curNum = leadingSupNumber(t);
  if (curNum === null) return false;
  const prevNum = leadingSupNumber(prev.src);
  const followsPrev =
    (prevNum !== null && curNum === prevNum + 1) || prev.role === 'affiliation';
  if (!followsPrev) return false;
  return /,/.test(t) || AFFILIATION_RE.test(t);
}

export function isBylineLike(src: string, nearAffiliation: boolean): boolean {
  const t = src.trim();
  if (!t || t.length > 2000 || /[!?。]|[a-z]{3,}\.\s+[A-Z]/.test(t)) return false;
  if (/^(?:authors?\s*[:：]|作者[：:])/i.test(t)) return true;

  // Hard vetoes before checking superscript marks (prevents affiliation/email footnotes from posing as authors)
  if (isAffiliationLike(t) || AFFILIATION_RE.test(t)) return false;
  if (/^(?:<sup>[\d,*†‡§¶✉\uFE0F ]{1,12}<\/sup>|[¹²³⁴⁵⁶⁷⁸⁹⁰*†‡§¶✉\uFE0F]+)\s*/u.test(t)) {
    return false;
  }
  if (
    CONTACT_LABEL_RE.test(t) ||
    AUTHOR_FOOTNOTE_RE.test(t) ||
    FRONT_DATE_RE.test(t) ||
    EMAIL_RE.test(t)
  ) {
    return false;
  }

  const marks = t.match(/<sup>[\d,*†‡§¶✉\uFE0F ]{1,12}<\/sup>|[\p{L}][¹²³⁴⁵⁶⁷⁸⁹*†‡✉\d]+/gu);
  if (t.length > 650) {
    return Boolean(marks && marks.length >= 3 && /[,，、]/.test(t));
  }
  if (marks && (nearAffiliation || (marks.length > 1 && /[,，、]/.test(t)))) return true;
  const names = t.split(/\s*(?:\b(?:and|und|et|y)\b|&|,|;|、|，)\s*/i).filter(Boolean);
  if (names.length < 2 && !nearAffiliation) return false;
  return (
    names.length > 0 &&
    names.every((name) => {
      if (/^[\p{Script=Han}]{2,5}$/u.test(name)) return true;
      const parts = name.trim().split(/\s+/);
      return (
        parts.length >= 2 &&
        parts.length <= 6 &&
        parts.every((p) => /^(?:\p{Lu}[\p{L}.'’\-]*|van|de|der|von|da|del|di)$/u.test(p))
      );
    })
  );
}

function splitInlineSuperscriptItems(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  const parts = trimmed.split(INLINE_SUP_SPLIT_RE).map((p) => p.trim()).filter(Boolean);
  return parts.length >= 2 ? parts : [trimmed];
}

function isFigureSublabelLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (FIGURE_CAPTION_HEAD_RE.test(t) || TABLE_CAPTION_HEAD_RE.test(t)) return false;

  // Pure subpanel labels: a, C, (a), a), [a], (i)-(vii), a, b, a–c
  if (/^[(\[]?[A-Za-z][)\].]?$/.test(t)) return true;
  if (/^[(\[](?:i{1,3}|iv|v|vi{0,2})[)\]]$/i.test(t)) return true;
  if (/^[(\[]?[A-Za-z]\s*[,/&–—-]\s*[A-Za-z][)\]]?$/.test(t)) return true;

  // Pure OCR artifacts / single-stroke glyphs / 1-2 bare digits
  if (/^(?:\d{1,2}|[一丨丶丿乙—–\-_|｜/\\「」『』\[\](){}.,:;•·~+*=<>°′″]+)$/.test(t)) {
    return true;
  }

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

function isContextualPlotTagLine(line: string): boolean {
  const t = line.trim();
  if (isFigureSublabelLine(t)) return true;
  // Short alphanumeric device/panel code, e.g. T2, SC1
  if (/^[A-Za-z]{1,3}[-_]?\d{1,3}[A-Za-z]?$/.test(t)) return true;
  // Bare scale-bar measurement, e.g. 10 μm, 3 nm, 0.5 T
  if (/^\d+(?:\.\d+)?\s*(?:nm|μm|µm|um|mm|cm|pm|Å|mK|K|T|mT|V|mV|eV|meV|GHz|MHz|kHz|Hz)$/i.test(t)) {
    return true;
  }
  // Short axis equation, e.g. D/ε0 = 1.015V/nm
  if (
    t.length <= 32 &&
    /^[A-Za-zΔδεαβγθφμνρσΩ][A-Za-z0-9_/\\^()₀-₉⁰-⁹.\s]{0,12}\s*[=≈<>]\s*[-+]?\d[\d.,eE×x^−\-]*\s*[A-Za-zμµΩÅ/%·\-]{0,10}$/u.test(
      t
    )
  ) {
    return true;
  }
  return false;
}

export function cleanFigureCaptionText(src: string, pageHasSubstantiveCaption: boolean): string {
  const lines = src.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return '';
  const kept = lines.filter((line) => !isFigureSublabelLine(line));
  if (kept.length === 0) return '';
  const hasHeader = kept.some(
    (l) => FIGURE_CAPTION_HEAD_RE.test(l) || TABLE_CAPTION_HEAD_RE.test(l)
  );
  if (pageHasSubstantiveCaption && !hasHeader && kept.every((l) => isContextualPlotTagLine(l))) {
    return '';
  }
  return kept.join('\n');
}

function isCaptionSubpanelContinuation(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/^[a-z]/.test(t)) return true;
  if (/^\$[^$]/.test(t)) return true;
  if (/^[,;)\]]/.test(t)) return true;
  if (/^(?:[a-z](?:\s*[,–—-]\s*[a-z])?\s*[,.)]|\([a-z]\))\s+/.test(t)) return true;
  return false;
}

function unionBBox(a: BBox, b: BBox): BBox {
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
  ];
}

// --- Math-Safe Masking Helper ---

function maskMathSpans(input: string): { masked: string; restore: (s: string) => string } {
  const tokens: string[] = [];
  const masked = input.replace(/\$\$[\s\S]*?\$\$|\$(?!\s)(?:\\.|[^$\\])+(?<!\s)\$/g, (m) => {
    const idx = tokens.length;
    tokens.push(m);
    return `\uE000M${idx}\uE001`;
  });
  const restore = (s: string) =>
    s.replace(/\uE000M(\d+)\uE001/g, (_m, n: string) => tokens[Number(n)] ?? '');
  return { masked, restore };
}

// --- TOC Parsing & Repair Helpers ---

interface SectionPrefixInfo {
  num: string;
  depth: number;
  kind: 'decimal' | 'roman' | 'upper_letter' | 'arabic' | 'lower_letter' | 'cn_chapter' | 'cn_major' | 'cn_sub' | 'appendix';
  rest: string;
  topNumeric?: number;
}

function romanToInt(roman: string): number {
  const map: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  const upper = roman.toUpperCase();
  let total = 0;
  for (let i = 0; i < upper.length; i++) {
    const cur = map[upper[i]] ?? 0;
    const next = map[upper[i + 1]] ?? 0;
    total += cur < next ? -cur : cur;
  }
  return total;
}

function isStrictRoman(s: string): boolean {
  return /^(?:M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3}))$/.test(s) && s.length > 0;
}

function parseTocSectionPrefix(
  raw: string,
  hasSeenRomanTop: boolean
): SectionPrefixInfo | null {
  const t = raw.trim();
  // Appendix A / Appendix A.1 / 附录一
  const appMatch = t.match(/^(Appendix\s+[A-Z](?:\.\d+)*)\b[:.\s-]*(.*)$/i);
  if (appMatch) {
    const dotParts = appMatch[1].match(/\./g)?.length ?? 0;
    return { num: appMatch[1].trim(), depth: dotParts, kind: 'appendix', rest: appMatch[2].trim() };
  }
  // Multi-level decimal: 1.2, 1.2.3, 1.2.3.4
  const decMatch = t.match(/^(\d+(?:\.\d+)+)\.?[)\s:、-]+(.+)$/);
  if (decMatch) {
    const parts = decMatch[1].split('.');
    return {
      num: decMatch[1],
      depth: Math.min(3, parts.length - 1),
      kind: 'decimal',
      rest: decMatch[2].trim(),
      topNumeric: Number(parts[0]),
    };
  }
  // Chinese chapter / major / sub
  const cnChap = t.match(/^(第[一二三四五六七八九十百\d]+[章篇部])[、.\s:：]+(.+)$/);
  if (cnChap) {
    return { num: cnChap[1], depth: 0, kind: 'cn_chapter', rest: cnChap[2].trim() };
  }
  const cnMaj = t.match(/^([一二三四五六七八九十]+)[、.]\s*(.+)$/);
  if (cnMaj) {
    return { num: cnMaj[1] + '、', depth: 0, kind: 'cn_major', rest: cnMaj[2].trim() };
  }
  const cnSub = t.match(/^([（(][一二三四五六七八九十\d]+[）)])\s*(.+)$/);
  if (cnSub) {
    return { num: cnSub[1], depth: 1, kind: 'cn_sub', rest: cnSub[2].trim() };
  }
  // Uppercase Roman numeral (APS/RMP style: I., II., III., IV.)
  const romMatch = t.match(/^([IVXLCDM]+)\.\s+(.+)$/);
  if (romMatch && isStrictRoman(romMatch[1])) {
    // Disambiguate single "I." vs "A."/"C."/"D." etc.: I, II, III, IV, V, X...
    // Single letter C/D/L/M after seeing Roman top is treated as uppercase letter subsection
    if (!hasSeenRomanTop || ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII', 'XIII', 'XIV', 'XV'].includes(romMatch[1])) {
      // Wait: if we already saw Roman top AND it's single 'V' or 'X', only treat as Roman if valid in sequence
      if (romMatch[1].length >= 2 || romMatch[1] === 'I' || !hasSeenRomanTop) {
        return {
          num: `${romMatch[1]}.`,
          depth: 0,
          kind: 'roman',
          rest: romMatch[2].trim(),
          topNumeric: romanToInt(romMatch[1]),
        };
      }
    }
  }
  // Single uppercase letter (APS subsection: A., B., C.)
  const upMatch = t.match(/^([A-Z])\.\s+(.+)$/);
  if (upMatch && hasSeenRomanTop) {
    return { num: `${upMatch[1]}.`, depth: 1, kind: 'upper_letter', rest: upMatch[2].trim() };
  }
  // Single arabic number: 1. Intro / 1 Intro / 2) Method
  const arMatch = t.match(/^(\d+)([.)])?\s+(.+)$/);
  if (arMatch) {
    const n = Number(arMatch[1]);
    if (n > 0 && n <= 99 && (arMatch[2] || /^[A-Z\u4e00-\u9fff\uE000]/.test(arMatch[3]))) {
      return {
        num: arMatch[2] ? `${arMatch[1]}${arMatch[2]}` : arMatch[1],
        depth: hasSeenRomanTop ? 2 : 0,
        kind: 'arabic',
        rest: arMatch[3].trim(),
        topNumeric: n,
      };
    }
  }
  // Single lowercase letter (APS sub-subsection: a., b., c.)
  const lowMatch = t.match(/^([a-z])\.\s+(.+)$/);
  if (lowMatch && hasSeenRomanTop) {
    return { num: `${lowMatch[1]}.`, depth: 3, kind: 'lower_letter', rest: lowMatch[2].trim() };
  }
  return null;
}

function decodeBasicHtmlEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function extractLinesFromTableBlock(src: string): Array<{ text: string; pageHint?: string }> {
  const results: Array<{ text: string; pageHint?: string }> = [];
  if (/<table\b/i.test(src)) {
    const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(src))) {
      const cells: string[] = [];
      const cellRe = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rm[1]))) {
        const cleaned = decodeBasicHtmlEntities(cm[1].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ''))
          .replace(/\s+/g, ' ')
          .trim();
        if (cleaned) cells.push(cleaned);
      }
      if (cells.length === 0) continue;
      if (cells.length >= 2 && /^(?:\d{1,4}|[ivxlcdm]{1,5})$/i.test(cells[cells.length - 1])) {
        const pageHint = cells.pop()!;
        results.push({ text: cells.join(' '), pageHint });
      } else {
        results.push({ text: cells.join(' ') });
      }
    }
    return results;
  }
  // Markdown pipe table
  const lines = src.split(/\r?\n/);
  for (const rawLine of lines) {
    const t = rawLine.trim();
    if (!t) continue;
    if (/^\|[\s:|-]+\|$/.test(t)) continue;
    if (t.startsWith('|') && t.endsWith('|')) {
      const cells = t
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim())
        .filter(Boolean);
      if (cells.length === 0) continue;
      if (cells.length >= 2 && /^(?:\d{1,4}|[ivxlcdm]{1,5})$/i.test(cells[cells.length - 1])) {
        const pageHint = cells.pop()!;
        results.push({ text: cells.join(' '), pageHint });
      } else {
        results.push({ text: cells.join(' ') });
      }
    } else {
      results.push({ text: t });
    }
  }
  return results;
}

function splitInlineGluedTocLine(line: string): string[] {
  const { masked, restore } = maskMathSpans(line.trim());
  if (masked.length < 18) return [line.trim()];

  // Insert newline before clear section starts that appear after a page number or dot leader
  const splitPattern =
    /(?:(?:\.{2,}|(?:\.\s+){2,}\.?|·{2,}|…+)\s*(?:\d{1,4}|[ivxlcdm]{1,5})?|\s+\d{1,4})\s+(?=(?:\d+(?:\.\d+)+\.?|[IVXLCDM]+\.|[A-Z]\.|\d+\.)\s+(?:[A-Z\u4e00-\u9fff\uE000])|(?:Appendix\s+[A-Z]\b|References\b|Acknowledgments?\b|参考文献|附录|致谢))/g;

  const chunks: string[] = [];
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = splitPattern.exec(masked)) !== null) {
    const endOfPrev = m.index + m[0].trimEnd().length;
    const part = restore(masked.slice(lastIdx, endOfPrev)).trim();
    if (part) chunks.push(part);
    lastIdx = m.index + m[0].length;
  }
  const tail = restore(masked.slice(lastIdx)).trim();
  if (tail) chunks.push(tail);
  return chunks.length > 0 ? chunks : [line.trim()];
}

function extractTrailingPageAndClean(
  rawTitle: string,
  allowWeakPageHeuristic: boolean
): { title: string; pageLabel?: string; hadDotLeader: boolean; hadUnifiedPage: boolean } {
  const { masked, restore } = maskMathSpans(rawTitle.trim());
  let working = masked;
  let pageLabel: string | undefined;
  let hadDotLeader = false;
  let hadUnifiedPage = false;

  // Strip leading Markdown bullet if re-running on already-formatted TOC
  working = working.replace(/^[-*+]\s+/, '').trim();

  // Case 1: already unified `(p. 12)` or `（p. 12）` or `(第 12 页)` (idempotency!)
  const unifiedMatch = working.match(/^(.*?)\s*[(（]\s*(?:p\.?\s*(\d{1,4}|[ivxlcdm]{1,6})|第\s*(\d{1,4})\s*页)\s*[)）]\s*$/i);
  if (unifiedMatch && unifiedMatch[1].trim()) {
    working = unifiedMatch[1].trim();
    pageLabel = (unifiedMatch[2] || unifiedMatch[3]).trim();
    hadUnifiedPage = true;
  } else {
    // Case 2: dot leaders / underscores followed by optional page number
    const dotMatch = working.match(
      /^(.*?)\s*(?:\.{2,}|(?:\.\s+){2,}\.?|·{2,}|(?:·\s+){2,}·?|…+|_+)\s*(\d{1,4}|[ivxlcdm]{1,6})?\s*$/i
    );
    if (dotMatch && dotMatch[1].trim()) {
      hadDotLeader = true;
      working = dotMatch[1].trim();
      if (dotMatch[2]) pageLabel = dotMatch[2].trim();
    } else {
      // Case 3: multi-space or tab separated trailing page number
      const wideMatch = working.match(/^(.*?)(?:\t+|\s{2,})(\d{1,4}|[ivxlcdm]{1,5})\s*$/i);
      if (wideMatch && wideMatch[1].trim()) {
        const num = Number(wideMatch[2]);
        if (!Number.isFinite(num) || num < 1900) {
          working = wideMatch[1].trim();
          pageLabel = wideMatch[2].trim();
        }
      } else if (allowWeakPageHeuristic) {
        // Case 4: single-space trailing page token (when most entries clearly carry page numbers)
        const singleMatch = working.match(/^(.*?\S)\s+(\d{1,4})\s*$/);
        if (singleMatch && singleMatch[1].trim()) {
          const before = singleMatch[1].trim();
          const num = Number(singleMatch[2]);
          if (num > 0 && num < 1900 && !NON_PAGE_PRECEDING_WORD_RE.test(before)) {
            working = before;
            pageLabel = singleMatch[2];
          }
        } else {
          // Case 5: glued trailing page digits like "Introduction2" or "研究背景12"
          const gluedMatch = working.match(/^(.*[a-z\u4e00-\u9fff])(\d{1,3})$/);
          if (gluedMatch && !CHEMICAL_OR_CODE_GLUED_RE.test(working)) {
            const num = Number(gluedMatch[2]);
            if (num > 0 && num <= 500) {
              working = gluedMatch[1].trim();
              pageLabel = gluedMatch[2];
            }
          }
        }
      }
    }
  }

  // Clean stray remaining inline dot leaders
  working = working.replace(/\s*(?:\.{3,}|(?:\.\s+){2,}\.?|·{3,}|…+)\s*/g, ' ');
  working = working.replace(/\s+/g, ' ').trim();
  return { title: restore(working), pageLabel, hadDotLeader, hadUnifiedPage };
}

function hasTrailingPageCandidate(rawLine: string): boolean {
  const { masked } = maskMathSpans(rawLine.trim());
  if (/[(（]\s*(?:p\.?\s*\d{1,4}|第\s*\d{1,4}\s*页)\s*[)）]\s*$/i.test(masked)) return true;
  if (/(?:\.{2,}|(?:\.\s+){2,}\.?|·{2,}|…+|_+)\s*(?:\d{1,4}|[ivxlcdm]{1,6})?\s*$/i.test(masked)) return true;
  if (/(?:\t+|\s{2,})\d{1,4}\s*$/.test(masked)) return true;
  const single = masked.match(/^(.*?\S)\s+(\d{1,4})\s*$/);
  if (single) {
    const n = Number(single[2]);
    if (n > 0 && n < 1900 && !NON_PAGE_PRECEDING_WORD_RE.test(single[1])) return true;
  }
  return false;
}

export function parseTocEntries(
  rawLines: Array<{ text: string; pageHint?: string; x0?: number }>
): TocParsedEntry[] {
  // Step A: unpack inline-glued entries while preserving raw indentation clues
  const expanded: Array<{ text: string; pageHint?: string; x0?: number; leadingSpaces: number }> = [];
  for (const item of rawLines) {
    const leadingSpaces = (item.text.match(/^(\s*)/)?.[1].replace(/\t/g, '  ').length) ?? 0;
    const trimmed = item.text.trim();
    if (!trimmed) continue;
    const parts = splitInlineGluedTocLine(trimmed);
    for (let i = 0; i < parts.length; i++) {
      expanded.push({
        text: parts[i],
        pageHint: i === parts.length - 1 ? item.pageHint : undefined,
        x0: item.x0,
        leadingSpaces: i === 0 ? leadingSpaces : 0,
      });
    }
  }
  if (expanded.length === 0) return [];

  // Pre-detect if Roman top-level sections appear in this TOC
  const hasRomanTop = expanded.some((e) => {
    const clean = e.text.replace(/^[-*+]\s+/, '').trim();
    const m = clean.match(/^([IVXLCDM]+)\.\s+/);
    return Boolean(m && isStrictRoman(m[1]) && (m[1] === 'I' || m[1] === 'II' || m[1] === 'III' || m[1] === 'IV'));
  });

  // Step B: stitch wrapped multi-line TOC titles (continuation line lacks prefix/top-section name)
  const stitched: Array<{ text: string; pageHint?: string; x0?: number; leadingSpaces: number }> = [];
  for (const item of expanded) {
    const cleanCur = item.text.replace(/^[-*+]\s+/, '').trim();
    if (!cleanCur) continue;
    const isBullet = /^[-*+]\s+/.test(item.text);
    const startsPrefix = Boolean(parseTocSectionPrefix(cleanCur, hasRomanTop));
    const startsTopName = UNNUMBERED_TOP_SECTION_RE.test(cleanCur);
    const prev = stitched[stitched.length - 1];

    const prevHasCompletePage =
      prev && (Boolean(prev.pageHint) || hasTrailingPageCandidate(prev.text));
    const curHasPage = Boolean(item.pageHint) || hasTrailingPageCandidate(cleanCur);

    if (
      prev &&
      !isBullet &&
      !startsPrefix &&
      !startsTopName &&
      !prevHasCompletePage &&
      (curHasPage || /^[a-z($—–]/.test(cleanCur) || /[-‐\u00AD]$/.test(prev.text))
    ) {
      prev.text = mergeCrossPageText(prev.text, cleanCur);
      if (item.pageHint) prev.pageHint = item.pageHint;
    } else {
      stitched.push({ ...item });
    }
  }

  // Decide whether single-space/glued trailing page numbers are reliable for this TOC
  const pageCandidateCount = stitched.filter(
    (s) => Boolean(s.pageHint) || hasTrailingPageCandidate(s.text)
  ).length;
  const allowWeakPageHeuristic = stitched.length >= 2 && pageCandidateCount / stitched.length >= 0.5;

  // Step C: clean titles, extract page numbers, compute raw hierarchy depth
  const entries: TocParsedEntry[] = [];
  const x0Values: number[] = [];

  for (const s of stitched) {
    const cleaned = extractTrailingPageAndClean(s.text, allowWeakPageHeuristic);
    if (!cleaned.title) continue;
    const pageLabel = cleaned.pageLabel ?? s.pageHint;
    const prefix = parseTocSectionPrefix(cleaned.title, hasRomanTop);
    const isUnnumberedTop = UNNUMBERED_TOP_SECTION_RE.test(cleaned.title);

    let depth = 0;
    if (s.leadingSpaces >= 2) {
      depth = Math.min(3, Math.floor(s.leadingSpaces / 2));
    } else if (prefix) {
      depth = prefix.depth;
    } else if (isUnnumberedTop) {
      depth = 0;
    }

    if (s.x0 !== undefined) x0Values.push(s.x0);

    const hasStructuredCue =
      Boolean(prefix) ||
      Boolean(pageLabel) ||
      cleaned.hadDotLeader ||
      cleaned.hadUnifiedPage ||
      isUnnumberedTop;

    entries.push({
      depth,
      sectionNum: prefix?.num,
      title: cleaned.title,
      ...(pageLabel ? { pageLabel } : {}),
      rawText: s.text,
      hasStructuredCue,
      x0: s.x0,
    });
  }

  // Optional bbox x0 indentation clustering when entries lack numbering/leading-space cues
  const hasExplicitDepth = entries.some((e) => e.depth > 0);
  if (!hasExplicitDepth && x0Values.length >= 2) {
    const minX0 = Math.min(...x0Values);
    const maxX0 = Math.max(...x0Values);
    if (maxX0 - minX0 >= 18) {
      const sorted = [...new Set(x0Values.map((v) => Math.round(v / 12) * 12))].sort((a, b) => a - b);
      if (sorted.length >= 2 && sorted.length <= 4) {
        for (const e of entries) {
          if (e.x0 === undefined) continue;
          const bucket = Math.round(e.x0 / 12) * 12;
          const idx = sorted.indexOf(bucket);
          if (idx >= 0) e.depth = Math.min(3, idx);
        }
      }
    }
  }

  // Clamp depth jumps so nested Markdown lists remain valid (never skip > +1 level)
  for (let i = 0; i < entries.length; i++) {
    if (i === 0) {
      entries[i].depth = 0;
    } else if (entries[i].depth > entries[i - 1].depth + 1) {
      entries[i].depth = entries[i - 1].depth + 1;
    }
  }

  return entries;
}

function formatTocListLines(entries: TocParsedEntry[]): string[] {
  return entries.map((e) => {
    const indent = '  '.repeat(Math.max(0, Math.min(3, e.depth)));
    const pageSuffix = e.pageLabel ? ` (p. ${e.pageLabel})` : '';
    return `${indent}- ${e.title}${pageSuffix}`;
  });
}

function chunkTocEntries(entries: TocParsedEntry[], maxChars = 3500): TocParsedEntry[][] {
  const fullText = formatTocListLines(entries).join('\n');
  if (fullText.length <= maxChars) return [entries];

  const chunks: TocParsedEntry[][] = [];
  let current: TocParsedEntry[] = [];
  let currentLen = 0;

  for (const entry of entries) {
    const lineLen = formatTocListLines([entry])[0].length + 1;
    if (current.length > 0 && currentLen + lineLen > maxChars && entry.depth === 0) {
      chunks.push(current);
      current = [];
      currentLen = 0;
    }
    current.push(entry);
    currentLen += lineLen;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

// --- Cross-Page Paragraph Merging Helpers ---

export function mergeCrossPageText(prev: string, next: string): string {
  const a = prev.trimEnd();
  const b = next.trimStart();
  if (!a) return b;
  if (!b) return a;

  // Hyphenated word split across line/page boundary
  const hyphenMatch = a.match(/([A-Za-z]+)([\-\u00AD\u2010])$/);
  if (hyphenMatch && /^[a-z]/.test(b)) {
    const stem = hyphenMatch[1].toLowerCase();
    const hyph = hyphenMatch[2];
    // Preserve hyphen for soft/explicit compound prefixes unless soft hyphen (\u00AD)
    if (hyph !== '\u00AD' && COMPOUND_HYPHEN_PREFIXES.has(stem)) {
      return `${a.slice(0, -1)}-${b}`;
    }
    return `${a.slice(0, -1)}${b}`;
  }

  // No space between CJK characters
  if (/[\u3000-\u9fff\uff00-\uffef]$/.test(a) && /^[\u3000-\u9fff\uff00-\uffef]/.test(b)) {
    return `${a}${b}`;
  }

  // No extra space before closing punctuation
  if (/^[,.;:!?)\]]/.test(b)) {
    return `${a}${b}`;
  }

  return `${a} ${b}`;
}

function hasUnclosedDelimiter(text: string): boolean {
  // Ignore math delimiters except odd standalone inline `$`
  const noDisplay = text.replace(/\$\$[\s\S]*?\$\$/g, '');
  let parens = 0;
  let brackets = 0;
  let dollarCount = 0;
  for (let i = 0; i < noDisplay.length; i++) {
    const ch = noDisplay[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '(') parens++;
    else if (ch === ')' && parens > 0) parens--;
    else if (ch === '[') brackets++;
    else if (ch === ']' && brackets > 0) brackets--;
    else if (ch === '$') dollarCount++;
  }
  return parens > 0 || brackets > 0 || dollarCount % 2 === 1;
}

function endsWithTerminalSentence(text: string): boolean {
  const trimmed = text.trimEnd();
  if (!trimmed) return true;
  if (ABBREVIATIONS_END_RE.test(trimmed)) return false;
  // Trailing citation bracket/superscript after period, e.g. "word. [12]" or "word.<sup>1</sup>"
  const stripped = trimmed
    .replace(/(?:<sup>[^<]{1,12}<\/sup>|\[\s*\d+(?:\s*[-–,]\s*\d+)*\s*\]|["'”’)\]])+$/g, '')
    .trimEnd();
  if (ABBREVIATIONS_END_RE.test(stripped)) return false;
  return /[.!?。！？]$/.test(stripped);
}

function shouldMergeParagraphs(prev: SourceBlock, next: SourceBlock): boolean {
  const a = prev.src.trim();
  const b = next.src.trim();
  if (!a || !b) return false;

  // Hard vetoes
  if (STRUCTURAL_NEXT_START_RE.test(b)) return false;
  if (/^(?:(?:第[一二三四五六七八九十\d]+[章节]|[一二三四五六七八九十\d]+[、.．])\s*)?(?:引言|绪论|摘要|研究背景|(?:研究|实验|计算|数值)?方法|实验结果|结果与讨论|讨论|结果|结论|总结与展望|参考文献|致谢|附录)\s*[:：]?$/.test(b)) return false;
  if (/^(?:\||<table\b)/i.test(b) || /^(?:\||<table\b)/i.test(a)) return false;
  if (endsWithTerminalSentence(a)) return false;
  if (/[:：]\s*$/.test(a) && /^[A-Z\u4e00-\u9fff•\-*]/.test(b)) return false;

  // Positive signal L1: hyphenated word split
  if (/[A-Za-z][\-\u00AD\u2010]$/.test(a) && /^[a-z]/.test(b)) return true;

  // Positive signal L2: lowercase start, inline math, closing/continuing punct, inline citation continuation
  if (/^[a-z]/.test(b)) return true;
  if (/^\$[^$]/.test(b)) return true;
  if (/^[,;)\]]/.test(b)) return true;
  if (/^\[\d+(?:[-–,]\s*\d+)*\][,.;:\s]/.test(b)) return true;

  // Positive signal L3: unclosed paren / bracket / inline math delimiter
  if (hasUnclosedDelimiter(a)) return true;

  // Positive signal L4: trailing comma / semicolon / dash / English connector/function word / abbreviation
  if (/[,;—–]\s*$/.test(a)) return true;
  if (ABBREVIATIONS_END_RE.test(a)) return true;
  if (CONNECTOR_END_RE.test(a)) return true;

  // Positive signal L5: previous block ends with a lowercase English word (no terminal punctuation)
  // and is either a substantial body sentence or introduces a short trailing clause (e.g., before an equation).
  if (/(?:^|[\s\-–—(])[a-z]{2,}$/.test(a)) {
    if (a.length >= 45 || (/[,;:]\s*$/.test(b) && b.length <= 120)) {
      return true;
    }
  }

  // CJK natural continuation (no terminal punctuation)
  if (
    /[\u4e00-\u9fff\u3040-\u30ff，、；—（【「《]$/.test(a) &&
    /^[\u4e00-\u9fff\u3040-\u30ff$a-z）)】」》]/.test(b)
  ) {
    return true;
  }

  return false;
}

function isTwoColumnWrap(prev: SourceBlock, next: SourceBlock): boolean {
  if (!prev.bbox || !next.bbox) return false;
  return prev.bbox[2] <= 540 && next.bbox[0] >= 460 && prev.bbox[3] > next.bbox[1] + 150;
}

function isFloatingIntervening(b: SourceBlock): boolean {
  if (b.type === 'figure_caption' || b.type === 'table') return true;
  if (b.type === 'footnote' && (!b.bbox || b.bbox[1] >= 700)) return true;
  if (b.type === 'text' && !b.role) {
    const t = b.src.trim();
    if (FIGURE_CAPTION_HEAD_RE.test(t) || TABLE_CAPTION_HEAD_RE.test(t)) return true;
  }
  return false;
}

// --- Main 4-Stage Pipeline ---

function ensureUniqueIds(blocks: SourceBlock[], syntheticBlocks: Set<SourceBlock>): SourceBlock[] {
  const seen = new Set<string>();
  for (const b of blocks) {
    if (!syntheticBlocks.has(b) && b.id) seen.add(b.id);
  }
  return blocks.map((b) => {
    if (!syntheticBlocks.has(b)) return b;
    let id = b.id || 'b';
    if (!seen.has(id)) {
      seen.add(id);
      return b;
    }
    let n = 1;
    while (seen.has(`${id}_${n}`)) n++;
    const uniqueId = `${id}_${n}`;
    seen.add(uniqueId);
    return { ...b, id: uniqueId };
  });
}

export function restructureDocumentBlocks(
  blocks: SourceBlock[],
  options: RestructureOptions
): RestructureResult {
  if (blocks.length === 0) {
    return {
      blocks: [],
      extractedContacts: 0,
      hasDoi: false,
      hasPacs: false,
      mergedParagraphs: 0,
      repairedTocEntries: 0,
      droppedCaptionNoise: 0,
      mergedCaptions: 0,
      relocatedAffiliations: 0,
    };
  }

  const firstContentPage = options.firstContentPage;
  const running = options.runningBlocks ?? new Set<SourceBlock>();
  const refsStartIdx = findRealReferencesStart(blocks);

  // Pre-scan pages that carry at least one substantive figure caption (for Tier-2 plot-tag filtering)
  const pagesWithSubstantiveCaption = new Set<number>();
  for (const b of blocks) {
    if (b.type !== 'figure_caption') continue;
    if (running.has(b) || b.role === 'running') continue;
    const lines = b.src.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const hasSubstantive = lines.some((l) => {
      if (FIGURE_CAPTION_HEAD_RE.test(l) || TABLE_CAPTION_HEAD_RE.test(l)) return true;
      if (isFigureSublabelLine(l) || l.length < 24) return false;
      const wordCount = l.split(/\s+/).filter((w) => /[A-Za-z]{2,}/.test(w)).length;
      const cjkCount = (l.match(/[\u4e00-\u9fff]/g) ?? []).length;
      return wordCount >= 2 || cjkCount >= 6;
    });
    if (hasSubstantive) pagesWithSubstantiveCaption.add(b.page);
  }

  // =========================================================================
  // Stage 1: Metadata Extraction, Line-Level Footnote Stripping & Noise Drop
  // =========================================================================
  const contactItems: ExtractedMetaItem[] = [];
  const contactSeen = new Set<string>();
  let contactHadLinePeel = false;
  const relocatedAffItems: ExtractedMetaItem[] = [];
  const affSeen = new Set<string>();
  const frontDateItems: ExtractedMetaItem[] = [];
  const dateSeen = new Set<string>();
  let dateHadLinePeel = false;
  let doiItem: ExtractedMetaItem | undefined;
  let pacsItem: ExtractedMetaItem | undefined;
  let droppedCaptionNoise = 0;
  let relocatedAffiliations = 0;
  const syntheticBlocks = new Set<SourceBlock>();

  const pushContact = (line: string, source: SourceBlock) => {
    const cleaned = cleanLineWhitespace(line);
    if (!cleaned) return;
    const key = normalizeContactKey(cleaned);
    if (contactSeen.has(key)) return;
    contactSeen.add(key);
    contactItems.push({ value: cleaned, source });
  };

  const pushRelocatedAff = (line: string, source: SourceBlock) => {
    const cleaned = cleanLineWhitespace(line);
    if (!cleaned) return;
    const key = normalizeContactKey(cleaned);
    if (affSeen.has(key)) return;
    affSeen.add(key);
    relocatedAffItems.push({ value: cleaned, source });
  };

  const pushFrontDate = (line: string, source: SourceBlock) => {
    const cleaned = cleanLineWhitespace(line);
    if (!cleaned) return;
    const key = normalizeContactKey(cleaned);
    if (dateSeen.has(key)) return;
    dateSeen.add(key);
    frontDateItems.push({ value: cleaned, source });
  };

  const stage1: AnnotatedBlock[] = [];
  let pendingStrip = false;
  let sawBodyStart = false;
  let pacsRemainder: string | undefined;

  for (let i = 0; i < blocks.length; i++) {
    const b = pacsRemainder !== undefined ? { ...blocks[i], src: pacsRemainder } : blocks[i];
    pacsRemainder = undefined;
    if (!b.src.trim()) continue;
    const isRun = running.has(blocks[i]) || b.role === 'running';
    const isRefArea = i >= refsStartIdx || b.role === 'reference';
    const text = b.src.trim();

    if (
      isBodyStartBlock(b) ||
      (!isRun &&
        !isRefArea &&
        b.type === 'text' &&
        !b.role &&
        text.length > 120 &&
        !isAffiliationLike(text) &&
        !isBylineLike(text, false) &&
        !FRONT_DATE_RE.test(text))
    ) {
      sawBodyStart = true;
    }

    // Drop front-matter publisher UI badges (e.g. "Check for updates")
    if (
      !isRefArea &&
      b.page === firstContentPage &&
      !sawBodyStart &&
      b.type !== 'heading' &&
      FRONT_UI_BADGE_RE.test(text)
    ) {
      pendingStrip = true;
      continue;
    }

    // Clean figure_caption blocks (remove orphan panel labels and strip glued leading/trailing labels)
    if (b.type === 'figure_caption') {
      if (isRun) {
        pendingStrip = true;
        continue;
      }
      const cleaned = cleanFigureCaptionText(b.src, pagesWithSubstantiveCaption.has(b.page));
      if (!cleaned) {
        droppedCaptionNoise++;
        pendingStrip = true;
        continue;
      }
      const updatedCap: SourceBlock = cleaned !== text ? { ...b, src: cleaned } : b;
      stage1.push({ block: updatedCap, hadInterveningStrip: pendingStrip });
      pendingStrip = false;
      continue;
    }

    // Non-text structural blocks pass straight through (unless flagged running)
    if (b.type === 'equation' || b.type === 'code' || b.type === 'table') {
      if (isRun) {
        pendingStrip = true;
        continue;
      }
      stage1.push({ block: b, hadInterveningStrip: pendingStrip });
      pendingStrip = false;
      continue;
    }

    // Never extract metadata from References area
    if (isRefArea) {
      if (isRun) {
        pendingStrip = true;
        continue;
      }
      stage1.push({ block: b, hadInterveningStrip: pendingStrip });
      pendingStrip = false;
      continue;
    }

    // Relocate misplaced page-bottom affiliation footnotes (Nature / Science / PNAS style)
    if (
      !isRun &&
      b.type !== 'heading' &&
      b.page === firstContentPage &&
      (sawBodyStart || Boolean(b.bbox && b.bbox[1] >= 740)) &&
      (b.role === 'affiliation' || isAffiliationLike(text))
    ) {
      const rawLines = b.src.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const parts = rawLines.flatMap((l) => splitInlineSuperscriptItems(l));
      for (const item of parts) {
        if (
          isLikelyAuthorEmailLine(item, b, firstContentPage, false) ||
          isLikelyAuthorNoteLine(item, b, true)
        ) {
          pushContact(item, b);
          contactHadLinePeel = true;
        } else {
          pushRelocatedAff(item, b);
        }
      }
      relocatedAffiliations++;
      pendingStrip = true;
      continue;
    }

    // Handle split 2-block PACS: ["PACS numbers:", "74.20.-z, 74.25.-q"]
    if (!pacsItem && PACS_LABEL_ONLY_RE.test(text) && i + 1 < blocks.length) {
      const nextText = blocks[i + 1].src.trim();
      const match = PACS_CAPTURE_RE.exec(text + ' ' + nextText);
      const combined = match?.index === 0 ? normalizePacsText(match[0]) : null;
      if (combined && match) {
        pacsItem = { value: combined, source: b };
        pacsRemainder = nextText.slice(match[0].length - text.length - 1).trimStart();
        pendingStrip = true;
        continue;
      }
    }

    // Inspect line-by-line so emails/DOI/PACS/dates glued to prose or affiliation are cleanly peeled off
    const lines = b.src.split(/\r?\n/);
    const keptLines: string[] = [];
    let peeledAny = false;

    const canExtractDoiPacs =
      b.page <= firstContentPage + 1 ||
      b.role === 'metadata' ||
      /^(?:doi|digital\s+object\s+identifier|pacs)\b/i.test(text) ||
      Boolean(b.bbox && b.bbox[1] >= 740 && b.page <= firstContentPage + 1);

    const canExtractFrontDate =
      !isRun && b.page === firstContentPage && !sawBodyStart && i < 20 && b.type !== 'heading';

    for (let li = 0; li < lines.length; li++) {
      let line = lines[li].trim();
      if (!line) continue;

      let consumed = false;

      // 1a. Extract DOI (guard against prose referencing external datasets)
      if (!doiItem && canExtractDoiPacs && DOI_CAPTURE_RE.test(line)) {
        const startsWithMeta = /^(?:doi|digital\s+object\s+identifier|https?:\/\/(?:dx\.)?doi\.org\/|©|10\.\d)/i.test(line);
        if (startsWithMeta && !PROSE_DOI_VETO_RE.test(line) && DOI_CAPTURE_RE.exec(line)?.index === 0) {
          const doi = normalizeDoiText(line);
          if (doi) {
            doiItem = { value: doi, source: b };
            peeledAny = true;
            line = stripInlineSpan(line, DOI_CAPTURE_RE);
            if (!line || looksLikeCopyrightRemainder(line)) {
              consumed = true;
            }
          }
        }
      }

      // 1b. Extract PACS numbers (may sit on the same line as DOI)
      if (!consumed && !pacsItem && canExtractDoiPacs && PACS_CAPTURE_RE.test(line)) {
        const pacs = normalizePacsText(line);
        if (pacs) {
          pacsItem = { value: pacs, source: b };
          peeledAny = true;
          line = stripInlineSpan(line, PACS_CAPTURE_RE);
          if (!line || looksLikeCopyrightRemainder(line)) {
            consumed = true;
          }
        }
      }

      // 1c. Extract front-matter publication dates (Received / Accepted / Published online)
      if (!consumed && canExtractFrontDate && FRONT_DATE_RE.test(line)) {
        pushFrontDate(line, b);
        if (lines.length > 1) dateHadLinePeel = true;
        peeledAny = true;
        consumed = true;
      }

      // 1d. Extract author emails / correspondence / author-note footnotes
      if (!consumed) {
        if (isLikelyAuthorEmailLine(line, b, firstContentPage, isRun)) {
          pushContact(line, b);
          if (lines.length > 1) contactHadLinePeel = true;
          peeledAny = true;
          consumed = true;
        } else if (isLikelyAuthorNoteLine(line, b, !sawBodyStart)) {
          pushContact(line, b);
          if (lines.length > 1) contactHadLinePeel = true;
          peeledAny = true;
          consumed = true;
        }
      }

      if (!consumed && line) {
        keptLines.push(line);
      }
    }

    // Drop pure running headers/footers and page-bottom publisher copyright footers
    const remainingText = keptLines.join('\n').trim();
    const isBottomCopyright =
      Boolean(remainingText) &&
      remainingText.length <= 260 &&
      PUBLISHER_FOOTER_RE.test(remainingText) &&
      (b.page === firstContentPage || Boolean(b.bbox && b.bbox[1] >= 840));

    if (isRun || !remainingText || isBottomCopyright) {
      pendingStrip = true;
      continue;
    }

    const updatedBlock: SourceBlock =
      peeledAny && remainingText !== b.src.trim()
        ? { ...b, src: remainingText }
        : b;

    stage1.push({ block: updatedBlock, hadInterveningStrip: pendingStrip });
    pendingStrip = peeledAny && b.type === 'footnote';
  }

  // =========================================================================
  // Stage 2: TOC Detection, Format Repair & Body Heading Promotion
  // =========================================================================
  let repairedTocEntries = 0;
  let stage2: AnnotatedBlock[] = [];
  let tocHandled = false;
  let parsedTocForPromotion: TocParsedEntry[] = [];
  let tocEndStage2Idx = -1;

  for (let i = 0; i < stage1.length; i++) {
    const cur = stage1[i];
    const text = cur.block.src.trim();
    const inFrontRegion = i < 40 && cur.block.page <= firstContentPage + 5;

    if (!tocHandled && inFrontRegion && TOC_HEADING_RE.test(text)) {
      // Collect subsequent candidate blocks that belong to the TOC
      const rawTocBlocks: SourceBlock[] = [];
      const rawLines: Array<{ text: string; pageHint?: string; x0?: number }> = [];
      const seenEntryKeys = new Set<string>();
      let seenReferencesInToc = false;
      let endIdx = i + 1;
      let seenTopNumber = 0;
      let maxSeenTop = 0;

      const recordEntryKeys = (lines: string[]) => {
        for (const l of lines) {
          for (const part of splitInlineGluedTocLine(l)) {
            const cleaned = extractTrailingPageAndClean(part, true).title;
            const norm = normalizeText(cleaned);
            if (norm) seenEntryKeys.add(norm);
            if (REFERENCES_RE.test(cleaned)) seenReferencesInToc = true;
            const p = parseTocSectionPrefix(cleaned, maxSeenTop >= 2);
            if (p && p.depth === 0 && p.topNumeric !== undefined && p.topNumeric > maxSeenTop) {
              maxSeenTop = p.topNumeric;
            }
          }
        }
      };

      while (endIdx < stage1.length) {
        const cand = stage1[endIdx].block;
        const ct = cand.src.trim();
        if (!ct) {
          endIdx++;
          continue;
        }
        if (cand.type === 'equation' || cand.type === 'code' || cand.type === 'figure_caption') {
          break;
        }
        if (cand.page > cur.block.page + 4) {
          break;
        }

        const ctFirstLine = ct.split(/\r?\n/)[0].trim();
        const ctCleaned = extractTrailingPageAndClean(ctFirstLine, true).title;
        const ctNorm = normalizeText(ctCleaned);
        const ctHasPage = hasTrailingPageCandidate(ctFirstLine);
        const nextBlock = stage1[endIdx + 1]?.block;

        // Hard stop: exact repeat of a section title already listed in this TOC (real body heading started!)
        if (
          rawLines.length >= 1 &&
          ctNorm &&
          seenEntryKeys.has(ctNorm) &&
          !ctHasPage &&
          (cand.type === 'heading' || cand.page > cur.block.page || !/\.{2,}|·{2,}/.test(ct))
        ) {
          break;
        }

        // Hard stop: after a `References` entry in TOC, any Intro/heading starts the real body
        if (seenReferencesInToc && (cand.type === 'heading' || BODY_INTRO_RE.test(ctCleaned)) && !ctHasPage) {
          break;
        }

        // Stop if a heading is immediately followed by a substantive or sentence-like body paragraph
        if (cand.type === 'heading' && nextBlock && nextBlock.type === 'text') {
          const nt = nextBlock.src.trim();
          const ntHasTocCue =
            hasTrailingPageCandidate(nt) ||
            Boolean(parseTocSectionPrefix(nt, maxSeenTop >= 2)) ||
            UNNUMBERED_TOP_SECTION_RE.test(nt) ||
            /\.{3,}|·{3,}/.test(nt);
          if (!ntHasTocCue && (nt.length >= 60 || /[.!?。！？]\s*$/.test(nt))) {
            break;
          }
        }

        // Stop if numbering clearly resets back to section 1 / I / Introduction after a later section
        const maybePrefix = parseTocSectionPrefix(ctFirstLine, maxSeenTop >= 2);
        if (maybePrefix && maybePrefix.depth === 0 && maybePrefix.topNumeric !== undefined) {
          if (maxSeenTop >= 2 && maybePrefix.topNumeric === 1 && rawLines.length >= 2) {
            break;
          }
          seenTopNumber = maybePrefix.topNumeric;
          if (seenTopNumber > maxSeenTop) maxSeenTop = seenTopNumber;
        } else if (
          rawLines.length >= 2 &&
          BODY_INTRO_RE.test(ct) &&
          !ctHasPage &&
          nextBlock &&
          nextBlock.type === 'text' &&
          !hasTrailingPageCandidate(nextBlock.src)
        ) {
          break;
        }

        // Stop on plain prose sentences without TOC cues (no section prefix, no dot leader, no page number)
        if (
          cand.type === 'text' &&
          !/\n/.test(ct) &&
          !maybePrefix &&
          !UNNUMBERED_TOP_SECTION_RE.test(ct) &&
          !ctHasPage &&
          !/\.{3,}|·{3,}/.test(ct) &&
          /[.!?。！？]\s*$/.test(ct) &&
          !splitInlineGluedTocLine(ct).some((p) => hasTrailingPageCandidate(p))
        ) {
          break;
        }

        // Stop on long multi-sentence prose without TOC markers
        if (
          cand.type === 'text' &&
          ct.length >= 160 &&
          !/\.{3,}|·{3,}/.test(ct) &&
          /[a-z]{3,}\.\s+[A-Z]|[\u4e00-\u9fff].{15,}[。！？]/.test(ct) &&
          !splitInlineGluedTocLine(ct).some((p) => hasTrailingPageCandidate(p))
        ) {
          break;
        }

        // Stop if a non-TOC section heading says References followed immediately by body/refs
        if (cand.type === 'heading' && REFERENCES_RE.test(ct) && !ctHasPage) {
          break;
        }

        // Single-line TOC candidate heading without any section/page/top-name cue after we already collected entries
        if (
          rawLines.length >= 2 &&
          cand.type === 'heading' &&
          !maybePrefix &&
          !UNNUMBERED_TOP_SECTION_RE.test(ct) &&
          !ctHasPage
        ) {
          break;
        }

        rawTocBlocks.push(cand);
        if (cand.type === 'table' || /<table\b/i.test(ct) || /^\|.+\|\s*\r?\n\|[\s:|-]+\|/m.test(ct)) {
          const tableRows = extractLinesFromTableBlock(ct);
          for (const row of tableRows) {
            rawLines.push({ text: row.text, pageHint: row.pageHint, x0: cand.bbox?.[0] });
          }
          recordEntryKeys(tableRows.map((r) => r.text));
        } else {
          const lines = ct.split(/\r?\n/);
          for (const l of lines) {
            if (l.trim()) rawLines.push({ text: l, x0: cand.bbox?.[0] });
          }
          recordEntryKeys(lines.filter((l) => l.trim()));
        }
        endIdx++;
      }

      const parsed = parseTocEntries(rawLines);
      const structuredCount = parsed.filter((e) => e.hasStructuredCue).length;

      if (parsed.length >= 2 && structuredCount >= 2 && rawTocBlocks.length > 0) {
        tocHandled = true;
        repairedTocEntries = parsed.length;
        parsedTocForPromotion = parsed;

        // Emit normalized TOC heading
        stage2.push({
          block: {
            ...cur.block,
            type: 'heading',
            level: cur.block.level ?? 2,
            src: text,
          },
          hadInterveningStrip: cur.hadInterveningStrip,
        });

        // Emit consolidated nested Markdown list block(s)
        const chunks = chunkTocEntries(parsed);
        const firstRaw = rawTocBlocks[0];
        for (let ci = 0; ci < chunks.length; ci++) {
          const chunkId = ci === 0 ? firstRaw.id : `${firstRaw.id}_toc${ci + 1}`;
          const tocBlock: SourceBlock = {
            id: chunkId,
            page: firstRaw.page,
            type: 'list',
            role: 'toc',
            ...(firstRaw.bbox ? { bbox: firstRaw.bbox } : {}),
            src: formatTocListLines(chunks[ci]).join('\n'),
          };
          if (ci > 0) syntheticBlocks.add(tocBlock);
          stage2.push({
            block: tocBlock,
            hadInterveningStrip: false,
          });
        }
        tocEndStage2Idx = stage2.length;
        i = endIdx - 1;
        continue;
      }
    }

    stage2.push(cur);
  }

  // Optional high-confidence body heading promotion based on repaired TOC entries
  if (parsedTocForPromotion.length > 0 && tocEndStage2Idx >= 0) {
    const refsInStage2 = findRealReferencesStart(stage2.map((a) => a.block));
    for (let i = tocEndStage2Idx; i < refsInStage2; i++) {
      const b = stage2[i].block;
      if (b.type !== 'text' || b.role) continue;
      const t = b.src.trim();
      if (!t || t.length > 140 || /\n/.test(t) || endsWithTerminalSentence(t)) continue;
      const candPrefix = parseTocSectionPrefix(t, parsedTocForPromotion.some((e) => e.sectionNum && /^[IVXLCDM]+\.$/.test(e.sectionNum)));
      if (!candPrefix) continue;
      const candTitleNorm = normalizeText(candPrefix.rest);
      if (!candTitleNorm) continue;
      const matched = parsedTocForPromotion.find((e) => {
        if (!e.sectionNum || e.sectionNum.toLowerCase() !== candPrefix.num.toLowerCase()) return false;
        const entryRest = e.title.slice(e.sectionNum.length).trim();
        const entryNorm = normalizeText(entryRest);
        return entryNorm && computeTextMatchScore(candTitleNorm, entryNorm) >= 0.85;
      });
      if (matched) {
        stage2[i] = {
          ...stage2[i],
          block: {
            ...b,
            type: 'heading',
            level: Math.min(6, matched.depth + 2),
          },
        };
      }
    }
  }

  // =========================================================================
  // Stage 3a: Split Figure Caption Merging (runs across full doc, incl. post-Ref Extended Data)
  // =========================================================================
  let mergedCaptions = 0;
  const absorbedCaptionIndices = new Set<number>();
  const updatedCaptions = new Map<number, SourceBlock>();

  for (let i = 0; i < stage2.length; i++) {
    if (absorbedCaptionIndices.has(i)) continue;
    const startBlock = stage2[i].block;
    if (startBlock.role === 'reference') continue;
    if (startBlock.type !== 'figure_caption') continue;
    if (!FIGURE_CAPTION_HEAD_RE.test(startBlock.src.trim())) continue;

    let cur = startBlock;
    let hadInterveningNonCaption = false;
    let didMerge = false;

    for (let j = i + 1; j < stage2.length; j++) {
      if (absorbedCaptionIndices.has(j)) continue;
      const cand = stage2[j].block;
      if (cand.role === 'reference') break;
      if (cand.page > cur.page + 1) break;

      if (cand.type !== 'figure_caption') {
        if (cand.page > cur.page) break;
        hadInterveningNonCaption = true;
        continue;
      }

      const candText = cand.src.trim();
      if (FIGURE_CAPTION_HEAD_RE.test(candText) || TABLE_CAPTION_HEAD_RE.test(candText)) {
        break;
      }

      const shouldMerge =
        cand.page === cur.page
          ? !endsWithTerminalSentence(cur.src) ||
            !hadInterveningNonCaption ||
            isCaptionSubpanelContinuation(candText)
          : !endsWithTerminalSentence(cur.src) && shouldMergeParagraphs(cur, cand);

      if (!shouldMerge) break;

      cur = {
        ...cur,
        src: mergeCrossPageText(cur.src, cand.src),
        ...(cur.page === cand.page && cur.bbox && cand.bbox
          ? { bbox: unionBBox(cur.bbox, cand.bbox) }
          : {}),
      };
      absorbedCaptionIndices.add(j);
      mergedCaptions++;
      didMerge = true;
      hadInterveningNonCaption = false;
    }

    if (didMerge) {
      updatedCaptions.set(i, cur);
    }
  }

  const stage2b: AnnotatedBlock[] = [];
  let carryCaptionStrip = false;
  for (let i = 0; i < stage2.length; i++) {
    if (absorbedCaptionIndices.has(i)) {
      carryCaptionStrip = true;
      continue;
    }
    const ann = stage2[i];
    const block = updatedCaptions.get(i) ?? ann.block;
    stage2b.push({
      ...ann,
      block,
      hadInterveningStrip: ann.hadInterveningStrip || carryCaptionStrip,
    });
    carryCaptionStrip = false;
  }

  // =========================================================================
  // Stage 3b: Cross-Page & Cross-Column Natural Paragraph Merging
  // =========================================================================
  const refsInStage2 = findRealReferencesStart(stage2b.map((a) => a.block));
  const stage3: SourceBlock[] = [];
  let mergedParagraphs = 0;
  let inBodyForMerge = false;
  let idx = 0;

  while (idx < stage2b.length) {
    const curAnn = stage2b[idx];
    let cur = curAnn.block;

    if (isBodyStartBlock(cur)) inBodyForMerge = true;
    // Also enter body mode on first prose paragraph > 120 chars after affiliations
    if (
      !inBodyForMerge &&
      cur.type === 'text' &&
      !cur.role &&
      cur.src.trim().length > 120 &&
      !isAffiliationLike(cur.src.trim())
    ) {
      inBodyForMerge = true;
    }

    const canStartMerge =
      inBodyForMerge &&
      idx < refsInStage2 &&
      cur.type === 'text' &&
      !cur.role;

    if (!canStartMerge) {
      stage3.push(cur);
      idx++;
      continue;
    }

    let merged = cur;
    let lastFragment = cur;
    const deferredFloats: SourceBlock[] = [];
    let scan = idx + 1;

    while (scan < refsInStage2) {
      const skipped: SourceBlock[] = [];
      let hadStrip = false;
      let probe = scan;
      let steps = 0;

      while (probe < refsInStage2 && steps < 6) {
        const nextAnn = stage2b[probe];
        if (nextAnn.hadInterveningStrip) hadStrip = true;
        if (isFloatingIntervening(nextAnn.block)) {
          skipped.push(nextAnn.block);
          probe++;
          steps++;
          continue;
        }
        break;
      }

      if (probe >= refsInStage2) break;
      const nextAnn = stage2b[probe];
      const next = nextAnn.block;
      if (nextAnn.hadInterveningStrip) hadStrip = true;

      if (next.type !== 'text' || next.role) break;

      if (skipped.some(b => b.type === 'table')) break;
      const crossPage = next.page === lastFragment.page + 1;
      const samePageAllowed =
        next.page === lastFragment.page &&
        (hadStrip || skipped.length > 0 || isTwoColumnWrap(lastFragment, next));

      if (!crossPage && !samePageAllowed) break;
      if (!shouldMergeParagraphs(merged, next)) break;

      // Merge! Preserve starting block's id, page, and bbox for accurate PDF jump.
      merged = {
        ...merged,
        src: mergeCrossPageText(merged.src, next.src),
      };
      lastFragment = next;
      mergedParagraphs++;
      deferredFloats.push(...skipped);
      scan = probe + 1;
    }

    stage3.push(merged);
    if (deferredFloats.length > 0) {
      stage3.push(...deferredFloats);
    }
    idx = scan;
  }

  // =========================================================================
  // Stage 4: Unified Front-Matter Placement
  // Order: Title -> Authors -> Affiliations -> Contacts/Notes -> DOI/PACS -> Dates -> Abstract -> TOC -> Body
  // =========================================================================
  const finalBlocks = [...stage3];

  // Locate front-matter landmarks
  let titleIdx = -1;
  let lastAuthorIdx = -1;
  let lastAffiliationIdx = -1;
  let abstractHeadingIdx = -1;
  let abstractInlineIdx = -1;
  let tocStartIdx = -1;
  let introHeadingIdx = -1;
  let firstProseIdx = -1;

  const landmarkLimit = Math.min(finalBlocks.length, 30);
  for (let i = 0; i < landmarkLimit; i++) {
    const b = finalBlocks[i];
    const t = b.src.trim();

    if (b.page > firstContentPage + 2 && abstractHeadingIdx < 0 && abstractInlineIdx < 0) {
      break;
    }

    if (tocStartIdx < 0 && (b.role === 'toc' || TOC_HEADING_RE.test(t))) {
      tocStartIdx = i;
    }
    if (abstractHeadingIdx < 0 && ABSTRACT_HEADING_RE.test(t)) {
      abstractHeadingIdx = i;
    }
    if (abstractInlineIdx < 0 && ABSTRACT_INLINE_RE.test(t)) {
      abstractInlineIdx = i;
    }
    if (introHeadingIdx < 0 && BODY_INTRO_RE.test(t)) {
      introHeadingIdx = i;
    }
    if (
      firstProseIdx < 0 &&
      b.page === firstContentPage &&
      b.type === 'text' &&
      !b.role &&
      t.length > 120 &&
      !isAffiliationLike(t) &&
      !isBylineLike(t, false) &&
      !FRONT_DATE_RE.test(t)
    ) {
      firstProseIdx = i;
    }

    const beforeAbstract =
      (abstractHeadingIdx < 0 || i < abstractHeadingIdx) &&
      (abstractInlineIdx < 0 || i < abstractInlineIdx) &&
      (tocStartIdx < 0 || i < tocStartIdx) &&
      (introHeadingIdx < 0 || i < introHeadingIdx) &&
      (firstProseIdx < 0 || i < firstProseIdx);

    if (beforeAbstract && b.page === firstContentPage) {
      if (titleIdx < 0 && b.type === 'heading' && !FRONT_DATE_RE.test(t)) {
        titleIdx = i;
      } else if (
        b.role === 'affiliation' ||
        (i !== titleIdx &&
          (isAffiliationLike(t) ||
            isSequentialAffiliationContinuation(
              lastAffiliationIdx >= 0 ? finalBlocks[lastAffiliationIdx] : undefined,
              b
            )))
      ) {
        lastAffiliationIdx = i;
      } else if (
        b.role === 'author' ||
        (i !== titleIdx && lastAffiliationIdx < 0 && isBylineLike(t, true))
      ) {
        lastAuthorIdx = i;
      }
    }
  }

  const shiftLandmarks = (at: number) => {
    if (abstractHeadingIdx >= at) abstractHeadingIdx += 1;
    if (abstractInlineIdx >= at) abstractInlineIdx += 1;
    if (tocStartIdx >= at) tocStartIdx += 1;
    if (introHeadingIdx >= at) introHeadingIdx += 1;
    if (firstProseIdx >= at) firstProseIdx += 1;
  };

  const frontInsertFallback = (): number => {
    if (lastAffiliationIdx >= 0) return lastAffiliationIdx + 1;
    if (lastAuthorIdx >= 0) return lastAuthorIdx + 1;
    if (abstractHeadingIdx >= 0) return abstractHeadingIdx;
    if (abstractInlineIdx >= 0) return abstractInlineIdx;
    if (firstProseIdx >= 0) return firstProseIdx;
    if (tocStartIdx >= 0) return tocStartIdx;
    if (introHeadingIdx >= 0) return introHeadingIdx;
    if (titleIdx >= 0) return titleIdx + 1;
    return 0;
  };

  // 4.1 Insert relocated page-bottom affiliations (after existing affiliations/authors, before abstract)
  if (relocatedAffItems.length > 0) {
    const insertAt = frontInsertFallback();
    const srcBlock = relocatedAffItems[0].source;
    const affBlock: SourceBlock = {
      id: srcBlock.id,
      page: srcBlock.page,
      type: 'text',
      role: 'affiliation',
      ...(srcBlock.bbox ? { bbox: srcBlock.bbox } : {}),
      src: relocatedAffItems.map((a) => a.value).join('  \n'),
    };
    syntheticBlocks.add(affBlock);
    finalBlocks.splice(insertAt, 0, affBlock);
    lastAffiliationIdx = insertAt;
    shiftLandmarks(insertAt);
  }

  // 4.2 Insert author contact / note block (after affiliations/authors, before DOI & Abstract)
  let lastContactIdx = -1;
  if (contactItems.length > 0) {
    const insertAt = frontInsertFallback();
    const srcBlock = contactItems[0].source;
    const origIdx = blocks.indexOf(srcBlock);
    const keepUnmodified =
      contactItems.length === 1 &&
      !contactHadLinePeel &&
      !srcBlock.role &&
      origIdx === insertAt &&
      srcBlock.src.trim() === contactItems[0].value;

    const contactBlock: SourceBlock = keepUnmodified
      ? srcBlock
      : {
          id: srcBlock.id,
          page: srcBlock.page,
          type: 'text',
          role: 'metadata',
          ...(srcBlock.bbox ? { bbox: srcBlock.bbox } : {}),
          src: contactItems.map((c) => c.value).join('  \n'),
        };

    if (!keepUnmodified) syntheticBlocks.add(contactBlock);
    finalBlocks.splice(insertAt, 0, contactBlock);
    lastContactIdx = insertAt;
    shiftLandmarks(insertAt);
  }

  // 4.3 Insert DOI / PACS block (right after contact / affiliations / authors, before Dates & Abstract)
  let lastDoiIdx = -1;
  if (doiItem || pacsItem) {
    const lines: string[] = [];
    if (doiItem) lines.push(doiItem.value);
    if (pacsItem) lines.push(pacsItem.value);
    const metaSource = (doiItem ?? pacsItem)!.source;
    const metaBlock: SourceBlock = {
      id: metaSource.id,
      page: metaSource.page,
      type: 'text',
      role: 'metadata',
      ...(metaSource.bbox ? { bbox: metaSource.bbox } : {}),
      src: lines.join('  \n'),
    };

    const insertAt = lastContactIdx >= 0 ? lastContactIdx + 1 : frontInsertFallback();
    syntheticBlocks.add(metaBlock);
    finalBlocks.splice(insertAt, 0, metaBlock);
    lastDoiIdx = insertAt;
    shiftLandmarks(insertAt);
  }

  // 4.4 Insert front-matter dates (Received / Accepted / Published online) right after DOI, before Abstract
  if (frontDateItems.length > 0) {
    const insertAt =
      lastDoiIdx >= 0
        ? lastDoiIdx + 1
        : lastContactIdx >= 0
          ? lastContactIdx + 1
          : frontInsertFallback();
    const srcBlock = frontDateItems[0].source;
    const origIdx = blocks.indexOf(srcBlock);
    const keepUnmodified =
      frontDateItems.length === 1 &&
      !dateHadLinePeel &&
      !srcBlock.role &&
      origIdx === insertAt &&
      srcBlock.src.trim() === frontDateItems[0].value;

    const dateBlock: SourceBlock = keepUnmodified
      ? srcBlock
      : {
          id: srcBlock.id,
          page: srcBlock.page,
          type: 'text',
          role: 'metadata',
          ...(srcBlock.bbox ? { bbox: srcBlock.bbox } : {}),
          src: frontDateItems.map((d) => d.value).join('  \n'),
        };

    if (!keepUnmodified) syntheticBlocks.add(dateBlock);
    finalBlocks.splice(insertAt, 0, dateBlock);
    shiftLandmarks(insertAt);
  }

  return {
    blocks: ensureUniqueIds(finalBlocks, syntheticBlocks),
    extractedContacts: contactItems.length,
    hasDoi: Boolean(doiItem),
    hasPacs: Boolean(pacsItem),
    mergedParagraphs,
    repairedTocEntries,
    droppedCaptionNoise,
    mergedCaptions,
    relocatedAffiliations,
  };
}
