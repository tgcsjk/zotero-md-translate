import type { TranslatedBlock } from '../types.js';
import { computeTextMatchScore, normalizeText } from './matcher.js';

export interface SectionHeadingNumber {
  /** Normalized hierarchical path key, e.g. "ii.a", "1.2.3", "app.a" */
  fullKey: string;
  /** Raw leaf token, e.g. "A.", "1.2", "II." */
  raw: string;
  /** Remaining title text after stripping the numbering prefix */
  restTitle: string;
  kind: 'decimal' | 'roman' | 'upper_letter' | 'arabic' | 'lower_letter' | 'cn_chapter' | 'cn_major' | 'cn_sub' | 'appendix';
}

export interface HeadingCandidate {
  blockId: string;
  blockIndex: number;
  rawText: string;
  titleNorm: string;
  canonicalAlias?: string;
  numberInfo?: SectionHeadingNumber;
  level: number;
}

export interface TocMatchInput {
  text: string;
  depth?: number;
}

// Canonical bilingual aliases so translated TOC entries reliably match body headings
const SECTION_ALIASES: Array<{ key: string; re: RegExp }> = [
  { key: 'introduction', re: /^(?:introduction|background|引言|绪论|緒論)$/i },
  { key: 'methods', re: /^(?:methods?|methodology|materials?\s+and\s+methods?|研究方法|方法|实验方法)$/i },
  { key: 'results', re: /^(?:results?|实验结果|研究结果|结果)$/i },
  { key: 'discussion', re: /^(?:discussion|讨论|討論)$/i },
  { key: 'conclusion', re: /^(?:conclusions?(?:\s+and\s+(?:outlook|future\s+work|summary))?|summary(?:\s+and\s+(?:conclusions?|outlook))?|结论|結論|总结|總結|结语|结语与展望|结论与展望)$/i },
  { key: 'acknowledgments', re: /^(?:acknowledg(?:e)?ments?|致谢|致謝|鸣谢)$/i },
  { key: 'references', re: /^(?:references(?: cited)?|bibliography|literature cited|works cited|参考文献|參考文獻|引用文献)$/i },
  { key: 'appendix', re: /^(?:appendi(?:x|ces)|附录|附錄)$/i },
  { key: 'supplement', re: /^(?:supplementary(?:\s+materials?|\s+information)?|supporting\s+information|补充材料|支持信息)$/i },
  { key: 'funding', re: /^(?:funding|资助|基金资助)$/i },
  { key: 'outlook', re: /^(?:outlook|future\s+directions?|展望)$/i },
  { key: 'abstract', re: /^(?:abstract|summary|摘要|要旨)$/i },
];

function getCanonicalAlias(title: string): string | undefined {
  const cleaned = title.replace(/[:：.。]+$/, '').trim();
  for (const a of SECTION_ALIASES) {
    if (a.re.test(cleaned)) return a.key;
  }
  return undefined;
}

/**
 * Strips unified `(p. N)` / `（p. N）` / `(第 N 页)` or residual dot-leader page suffixes
 * from a TOC entry label before matching against body headings.
 */
export function stripTocPageSuffix(text: string): string {
  let s = text.trim();
  s = s.replace(/\s*[(（]\s*(?:p\.?\s*(?:\d{1,4}|[ivxlcdm]{1,6})|第\s*\d{1,4}\s*页)\s*[)）]\s*$/i, '');
  s = s.replace(/\s*(?:\.{2,}|(?:\.\s+){2,}\.?|·{2,}|…+|_+)\s*(?:\d{1,4}|[ivxlcdm]{1,6})?\s*$/i, '');
  return s.trim();
}

function normalizeTitleForMatch(text: string): string {
  // Normalize inline LaTeX markers gently so `$d$-wave` matches `d wave`
  const unMath = text
    .replace(/\$([^$]+)\$/g, ' $1 ')
    .replace(/\\(?:text|mathrm|mathbf|mathit|boldsymbol|bm)\{([^}]*)\}/g, '$1')
    .replace(/\\[a-zA-Z]+/g, ' ');
  return normalizeText(unMath);
}

function isStrictRoman(s: string): boolean {
  return /^(?:M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3}))$/.test(s) && s.length > 0;
}

export function parseSectionHeadingNumber(
  rawText: string,
  state?: { lastRoman?: string; lastUpper?: string; lastArabic?: string; hasRomanMode?: boolean }
): SectionHeadingNumber | undefined {
  const t = rawText.replace(/^#{1,6}\s+/, '').trim();
  const hasRomanMode = Boolean(state?.hasRomanMode);

  // Appendix A / Appendix A.1 / 附录 A
  const appMatch = t.match(/^(?:Appendix|附录|附錄)\s+([A-Z](?:\.\d+)*)\b[:.\s-]*(.*)$/i);
  if (appMatch) {
    const key = `app.${appMatch[1].toLowerCase()}`;
    return {
      fullKey: key,
      raw: `Appendix ${appMatch[1]}`,
      restTitle: appMatch[2].trim(),
      kind: 'appendix',
    };
  }

  // Decimal multi-level: 1.2, 1.2.3
  const decMatch = t.match(/^(\d+(?:\.\d+)+)\.?[)\s:、-]+(.+)$/);
  if (decMatch) {
    return {
      fullKey: decMatch[1],
      raw: decMatch[1],
      restTitle: decMatch[2].trim(),
      kind: 'decimal',
    };
  }

  // Chinese chapter / major / sub
  const cnChap = t.match(/^(第[一二三四五六七八九十百\d]+[章篇部])[、.\s:：]+(.+)$/);
  if (cnChap) {
    return { fullKey: cnChap[1], raw: cnChap[1], restTitle: cnChap[2].trim(), kind: 'cn_chapter' };
  }
  const cnMaj = t.match(/^([一二三四五六七八九十]+)[、.]\s*(.+)$/);
  if (cnMaj) {
    return { fullKey: cnMaj[1], raw: cnMaj[1] + '、', restTitle: cnMaj[2].trim(), kind: 'cn_major' };
  }
  const cnSub = t.match(/^[（(]([一二三四五六七八九十\d]+)[）)]\s*(.+)$/);
  if (cnSub) {
    return { fullKey: cnSub[1], raw: `（${cnSub[1]}）`, restTitle: cnSub[2].trim(), kind: 'cn_sub' };
  }

  // Roman top-level (APS/RMP: I., II., III., IV., ...)
  const romMatch = t.match(/^([IVXLCDM]+)\.\s+(.+)$/);
  if (romMatch && isStrictRoman(romMatch[1])) {
    const isLikelyRoman =
      romMatch[1].length >= 2 ||
      romMatch[1] === 'I' ||
      (!hasRomanMode && ['V', 'X'].includes(romMatch[1]));
    if (isLikelyRoman) {
      const key = romMatch[1].toLowerCase();
      if (state) {
        state.lastRoman = key;
        state.lastUpper = undefined;
        state.lastArabic = undefined;
        state.hasRomanMode = true;
      }
      return { fullKey: key, raw: `${romMatch[1]}.`, restTitle: romMatch[2].trim(), kind: 'roman' };
    }
  }

  // Uppercase letter subsection (APS: A., B., C.)
  const upMatch = t.match(/^([A-Z])\.\s+(.+)$/);
  if (upMatch && hasRomanMode) {
    const letter = upMatch[1].toLowerCase();
    const fullKey = state?.lastRoman ? `${state.lastRoman}.${letter}` : letter;
    if (state) {
      state.lastUpper = letter;
      state.lastArabic = undefined;
    }
    return { fullKey, raw: `${upMatch[1]}.`, restTitle: upMatch[2].trim(), kind: 'upper_letter' };
  }

  // Single arabic number: 1. Intro / 2 Method
  const arMatch = t.match(/^(\d+)([.)])?\s+(.+)$/);
  if (arMatch) {
    const n = Number(arMatch[1]);
    if (n > 0 && n <= 99 && (arMatch[2] || /^[\p{Lu}\p{Script=Han}$]/u.test(arMatch[3]))) {
      const numStr = arMatch[1];
      let fullKey = numStr;
      if (hasRomanMode && (state?.lastUpper || state?.lastRoman)) {
        fullKey = [state.lastRoman, state.lastUpper, numStr].filter(Boolean).join('.');
        if (state) state.lastArabic = numStr;
      }
      return {
        fullKey,
        raw: arMatch[2] ? `${numStr}${arMatch[2]}` : numStr,
        restTitle: arMatch[3].trim(),
        kind: 'arabic',
      };
    }
  }

  // Lowercase letter sub-subsection (APS: a., b., c.)
  const lowMatch = t.match(/^([a-z])\.\s+(.+)$/);
  if (lowMatch && hasRomanMode) {
    const letter = lowMatch[1];
    const fullKey = [state?.lastRoman, state?.lastUpper, state?.lastArabic, letter].filter(Boolean).join('.');
    return { fullKey, raw: `${letter}.`, restTitle: lowMatch[2].trim(), kind: 'lower_letter' };
  }

  return undefined;
}

function detectRomanMode(texts: string[]): boolean {
  return texts.some((t) => /^(?:#{1,6}\s+)?(?:I|II|III|IV)\.\s+/.test(t.trim()));
}

/**
 * Extracts navigable body heading candidates appearing after `afterIndex`.
 */
export function buildHeadingCandidates(
  blocks: Array<Pick<TranslatedBlock, 'id' | 'type' | 'level' | 'role' | 'translated' | 'src'>>,
  afterIndex: number
): HeadingCandidate[] {
  const slice = blocks.slice(Math.max(0, afterIndex));
  const rawTexts = slice.map((b) => (b.translated || b.src || '').trim());
  const state = {
    hasRomanMode: detectRomanMode(rawTexts),
    lastRoman: undefined as string | undefined,
    lastUpper: undefined as string | undefined,
    lastArabic: undefined as string | undefined,
  };

  const candidates: HeadingCandidate[] = [];
  for (let i = Math.max(0, afterIndex); i < blocks.length; i++) {
    const b = blocks[i];
    if (b.role === 'toc' || b.role === 'metadata' || b.role === 'reference') continue;
    const raw = (b.translated || b.src || '').replace(/^#{1,6}\s+/, '').trim();
    if (!raw || raw.length > 180) continue;

    const isHeading = b.type === 'heading';
    const isShortNumberedText =
      b.type === 'text' &&
      !raw.includes('\n') &&
      raw.length <= 120 &&
      /^(?:\d+(?:\.\d+)*|[IVXLCDM]+|[A-Z])[.)]\s+/.test(raw) &&
      !/[.!?。！？]$/.test(raw);
    const isKnownUnnumbered =
      b.type === 'text' &&
      raw.length <= 60 &&
      Boolean(getCanonicalAlias(raw));

    if (!isHeading && !isShortNumberedText && !isKnownUnnumbered) continue;

    const numInfo = parseSectionHeadingNumber(raw, state);
    const rest = numInfo ? numInfo.restTitle : raw;
    candidates.push({
      blockId: b.id,
      blockIndex: i,
      rawText: raw,
      titleNorm: normalizeTitleForMatch(rest),
      canonicalAlias: getCanonicalAlias(rest),
      numberInfo: numInfo,
      level: b.level ?? 2,
    });
  }
  return candidates;
}

/**
 * Matches parsed TOC entries against body heading candidates.
 * Returns an array of matched `blockId`s (or `null` when confidence is insufficient).
 */
export function matchTocEntriesToHeadings(
  entries: TocMatchInput[],
  candidates: HeadingCandidate[]
): Array<string | null> {
  if (entries.length === 0 || candidates.length === 0) {
    return entries.map(() => null);
  }

  const cleanedTexts = entries.map((e) => stripTocPageSuffix(e.text));
  const state = {
    hasRomanMode: detectRomanMode(cleanedTexts) || candidates.some((c) => c.numberInfo?.kind === 'roman'),
    lastRoman: undefined as string | undefined,
    lastUpper: undefined as string | undefined,
    lastArabic: undefined as string | undefined,
  };

  let lastMatchedIdx = -1;
  const results: Array<string | null> = [];

  for (let i = 0; i < entries.length; i++) {
    const clean = cleanedTexts[i];
    if (!clean) {
      results.push(null);
      continue;
    }

    const numInfo = parseSectionHeadingNumber(clean, state);
    const rest = numInfo ? numInfo.restTitle : clean;
    const titleNorm = normalizeTitleForMatch(rest);
    const alias = getCanonicalAlias(rest);

    let bestCand: HeadingCandidate | null = null;
    let bestCandPos = -1;
    let bestScore = 0;

    for (let ci = 0; ci < candidates.length; ci++) {
      const cand = candidates[ci];
      let score = 0;

      // Signal 1: Exact hierarchical section number match (distinguishes II.A vs III.A)
      const exactFullNum =
        Boolean(numInfo?.fullKey && cand.numberInfo?.fullKey && numInfo.fullKey === cand.numberInfo.fullKey);
      const exactRawNum =
        Boolean(numInfo?.raw && cand.numberInfo?.raw && numInfo.raw.toLowerCase() === cand.numberInfo.raw.toLowerCase());

      // Signal 2: Text similarity / bilingual canonical alias
      const textSim = titleNorm && cand.titleNorm ? computeTextMatchScore(titleNorm, cand.titleNorm) : 0;
      const aliasHit = Boolean(alias && cand.canonicalAlias && alias === cand.canonicalAlias);

      if (exactFullNum) {
        score = 0.72 + 0.25 * Math.max(textSim, aliasHit ? 1 : 0);
      } else if (aliasHit) {
        score = 0.88;
      } else if (textSim >= 0.78) {
        // Avoid matching numbered entries with conflicting top-level section numbers
        if (numInfo && cand.numberInfo && numInfo.kind === cand.numberInfo.kind && !exactFullNum && !exactRawNum) {
          score = textSim * 0.65;
        } else {
          score = textSim * 0.94;
        }
      } else if (exactRawNum && textSim >= 0.45 && (!numInfo || numInfo.kind !== 'upper_letter')) {
        score = 0.68 + 0.2 * textSim;
      }

      if (score <= 0) continue;

      // Signal 3: Monotonic order tie-breaker
      if (ci > lastMatchedIdx) {
        score += 0.08;
      } else if (ci < lastMatchedIdx) {
        score -= 0.05;
      }

      if (score > bestScore) {
        bestScore = score;
        bestCand = cand;
        bestCandPos = ci;
      }
    }

    const MIN_CONFIDENCE = 0.68;
    if (bestCand && bestScore >= MIN_CONFIDENCE) {
      results.push(bestCand.blockId);
      if (bestCandPos > lastMatchedIdx) lastMatchedIdx = bestCandPos;
    } else {
      results.push(null);
    }
  }

  return results;
}
