import katex from 'katex';
import MarkdownIt from 'markdown-it';
import {
  buildHeadingCandidates,
  looksLikeBrokenLatexSnippet,
  matchTocEntriesToHeadings,
  type PdfJumpTarget,
  type TranslatedBlock,
  type ZmtDocument,
} from '@zmt/core';
import { writeTextToClipboard } from './clipboard';
import { KATEX_FONTFACE_CSS, KATEX_RULES_CSS, PANEL_CSS } from './generatedStyles';
import { safeDiagnostic, type CopyMode } from './prefs';
import { ReadingNavigation, type ReadingPosition } from './readingNavigation';
import { safeClearTimeout, safeSetTimeout } from './runtimeCompat';
import { installSafeHtmlTables } from './safeHtmlTable';
import { extractSelectionFormats, getSelectionRangeInContent } from './selectionCopy';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const FONTFACE_STYLE_ID = 'zmt-katex-fontfaces';

export type StepStage = 'prepare' | 'parsing' | 'translating' | 'saving' | 'done';

const STEP_ORDER: Array<'prepare' | 'parsing' | 'translating' | 'saving'> = [
  'prepare',
  'parsing',
  'translating',
  'saving',
];

const STEP_LABELS: Record<'prepare' | 'parsing' | 'translating' | 'saving', string> = {
  prepare: '准备',
  parsing: '解析 PDF',
  translating: '翻译段落',
  saving: '保存附件',
};

export interface AgentPromptReadyInfo {
  copied?: boolean;
  sourcePath: string;
  outputPath: string;
  blockCount: number;
  pendingCount: number;
  skippedCoverSummary?: string;
}

/** Display names and Zotero attachment keys only, never task or storage paths. */
export interface PanelFiles {
  pdfName: string;
  pdfKey: string;
  translationName?: string;
  translationKey?: string;
}

export interface PanelDocumentInfo {
  title?: string;
  filePath?: string;
  files?: PanelFiles;
}

export interface FormulaRepairItem {
  mathIndex: number;
  kind: 'inline' | 'block';
  tex: string;
  errorMessage: string;
}

export interface FormulaRepairTarget {
  blockId: string;
  mode: 'single-math' | 'raw-snippet';
  items?: FormulaRepairItem[];
  rawSnippet?: string;
  hintBefore?: string;
  hintAfter?: string;
}

export interface NoticeOptions {
  actionLabel?: string;
  onAction?: () => void;
  durationMs?: number;
  tone?: 'info' | 'warn' | 'error';
}

export interface PanelViewCallbacks {
  onRetranslate(refreshParse?: boolean): void;
  onStartTranslate(): void;
  onCopyAgentPrompt(refreshParse?: boolean, recopy?: boolean): void;
  onRefreshTranslation(): void;
  onOpenDirectory(): void;
  onCancel(): void;
  onOpenFile(): void;
  onOpenSettings(): void;
  onClose(): void;
  onToggleFollow(enabled: boolean): void;
  onJumpToBlock(target: PdfJumpTarget): void;
  getCopyMode?: () => CopyMode;
  onRetranslateBlocks?: (blockIds: string[]) => void;
  onRepairFormula?: (target: FormulaRepairTarget) => void;
  onUndoBlockChange?: (blockId: string) => void;
  canUndoBlock?: (blockId: string) => boolean;
  isBlockBusy?: (blockId: string) => boolean;
}

const TOC_HEADING_FALLBACK_RE = /^(?:#{1,6}\s+)?(?:table\s+of\s+contents|contents|目\s*录|目\s*錄)\s*[:：.]?$/i;

const EXTERNAL_FOCUS_TAGS = new Set([
  'input', 'textarea', 'select', 'iframe', 'browser',
  'tree', 'richlistbox', 'textbox', 'search-textbox', 'xul:textbox', 'xul:search-textbox',
]);

export interface CopyKeyEventLike {
  key?: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

/**
 * Recognizes plain `Ctrl+C` (Windows/Linux) or `Cmd+C` (macOS) without Shift/Alt/IME.
 * Intentionally rejects `Ctrl+Shift+C` / `Cmd+Shift+C` so Zotero Quick Copy stays untouched.
 */
export function isCopyShortcutEvent(e: CopyKeyEventLike, isMac: boolean): boolean {
  if (e.isComposing || e.altKey || e.shiftKey) return false;
  const isMod = isMac
    ? Boolean(e.metaKey) && !e.ctrlKey
    : Boolean(e.ctrlKey) && !e.metaKey;
  if (!isMod) return false;
  const key = (e.key || '').toLowerCase();
  const code = e.code || '';
  return key === 'c' || code === 'KeyC' || (!isMac && key === 'insert');
}

function detectIsMac(doc?: Document): boolean {
  try {
    const nav = doc?.defaultView?.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined);
    const plat = `${nav?.platform || ''} ${nav?.userAgent || ''}`;
    return /mac|darwin/i.test(plat);
  } catch {
    return false;
  }
}

function isEditableOrExternalElement(el: Element | null | undefined): boolean {
  if (!el) return false;
  const tag = (el.tagName || '').toLowerCase();
  if (EXTERNAL_FOCUS_TAGS.has(tag)) return true;
  if (typeof el.getAttribute === 'function') {
    const ce = el.getAttribute('contenteditable');
    if (ce !== null && ce.toLowerCase() !== 'false') return true;
  }
  return Boolean((el as HTMLElement).isContentEditable);
}

/**
 * Identifies indices of in-document TOC list blocks:
 * - Primary: `block.role === 'toc'`
 * - Fallback: `list` block immediately following a `Contents`/`Table of Contents`/`目录` heading
 *   (supports legacy or manually edited `.zh.md` files).
 */
export function detectTocBlockIndices(
  blocks: Array<Pick<TranslatedBlock, 'role' | 'type' | 'src' | 'translated'>>
): Set<number> {
  const result = new Set<number>();
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.role === 'toc') {
      result.add(i);
      continue;
    }
    if (b.type === 'heading' || TOC_HEADING_FALLBACK_RE.test((b.translated || b.src || '').trim())) {
      const headingText = (b.translated || b.src || '').trim();
      const srcText = (b.src || '').trim();
      if (TOC_HEADING_FALLBACK_RE.test(headingText) || TOC_HEADING_FALLBACK_RE.test(srcText)) {
        let j = i + 1;
        while (j < blocks.length && blocks[j].type === 'list') {
          result.add(j);
          j++;
        }
      }
    }
  }
  return result;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;');
}

export function validateKatexFormula(
  tex: string,
  displayMode: boolean
): { ok: boolean; error?: string } {
  try {
    katex.renderToString(tex, {
      displayMode,
      throwOnError: true,
      strict: false,
      trust: false,
    });
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}

interface MathRenderOutput {
  html: string;
  hasError: boolean;
  errorMessage: string;
}

function nextMathSeqFromEnv(env: unknown): number {
  if (env && typeof env === 'object') {
    const box = env as { zmtMathSeq?: number };
    if (typeof box.zmtMathSeq === 'number') {
      return box.zmtMathSeq++;
    }
    box.zmtMathSeq = 1;
    return 0;
  }
  return 0;
}

function installKatexPlugin(md: MarkdownIt): void {
  const renderMath = (tex: string, displayMode: boolean): MathRenderOutput => {
    try {
      const html = katex.renderToString(tex, {
        displayMode,
        throwOnError: true,
        strict: false,
        trust: false,
      });
      return { html, hasError: false, errorMessage: '' };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      try {
        const html = katex.renderToString(tex, {
          displayMode,
          throwOnError: false,
          errorColor: '#cc0000',
          strict: false,
          trust: false,
        });
        return { html, hasError: true, errorMessage };
      } catch {
        const escaped = md.utils.escapeHtml(tex);
        const html = displayMode
          ? `<div class="zmt-math-error">${escaped}</div>`
          : `<span class="zmt-math-error">${escaped}</span>`;
        return { html, hasError: true, errorMessage };
      }
    }
  };

  const renderMathWrapper = (
    tag: 'div' | 'span',
    kind: 'block' | 'inline',
    tex: string,
    mathIndex: number,
    rendered: MathRenderOutput
  ): string => {
    const baseCls = kind === 'block' ? 'zmt-math-block' : 'zmt-math-inline';
    const errCls = rendered.hasError ? ' zmt-math-has-error' : '';
    const errAttrs = rendered.hasError
      ? ` data-zmt-math-error="${escapeHtmlAttr(rendered.errorMessage)}" title="${escapeHtmlAttr(
          `公式渲染报错（右键可 AI 修复）：${rendered.errorMessage}`
        )}"`
      : '';
    return `<${tag} class="${baseCls}${errCls}" data-zmt-math="${kind}" data-zmt-math-index="${mathIndex}" data-zmt-tex="${escapeHtmlAttr(
      tex
    )}"${errAttrs}>${rendered.html}</${tag}>`;
  };

  md.block.ruler.after('blockquote', 'zmt_math_block', (state, startLine, endLine, silent) => {
    const startPos = state.bMarks[startLine] + state.tShift[startLine];
    const maxPos = state.eMarks[startLine];
    if (startPos + 2 > maxPos) return false;
    if (state.src.slice(startPos, startPos + 2) !== '$$') return false;

    const firstLineRest = state.src.slice(startPos + 2, maxPos).trim();
    if (firstLineRest.endsWith('$$') && firstLineRest.length >= 2) {
      if (silent) return true;
      const content = firstLineRest.slice(0, -2).trim();
      const token = state.push('zmt_math_block', 'math', 0);
      token.block = true;
      token.content = content;
      token.map = [startLine, startLine + 1];
      state.line = startLine + 1;
      return true;
    }

    let nextLine = startLine;
    let found = false;
    let lastContent = '';
    while (++nextLine < endLine) {
      const pos = state.bMarks[nextLine] + state.tShift[nextLine];
      const end = state.eMarks[nextLine];
      const lineText = state.src.slice(pos, end).trim();
      if (lineText.endsWith('$$')) {
        lastContent = lineText.slice(0, -2).trim();
        found = true;
        break;
      }
    }
    if (!found) return false;
    if (silent) return true;

    const middle = state.getLines(startLine + 1, nextLine, state.tShift[startLine], true);
    const full = [firstLineRest, middle.trimEnd(), lastContent].filter(Boolean).join('\n');
    const token = state.push('zmt_math_block', 'math', 0);
    token.block = true;
    token.content = full;
    token.map = [startLine, nextLine + 1];
    state.line = nextLine + 1;
    return true;
  });

  md.renderer.rules.zmt_math_block = (tokens, idx, _options, env) => {
    const tex = tokens[idx].content;
    const mathIndex = nextMathSeqFromEnv(env);
    return `${renderMathWrapper('div', 'block', tex, mathIndex, renderMath(tex, true))}\n`;
  };

  md.inline.ruler.after('escape', 'zmt_math_inline', (state, silent) => {
    const start = state.pos;
    if (state.src[start] !== '$') return false;
    const isDouble = state.src[start + 1] === '$';
    const delim = isDouble ? '$$' : '$';
    const contentStart = start + delim.length;
    if (contentStart >= state.posMax) return false;
    if (!isDouble && /\s/.test(state.src[contentStart])) return false;

    let pos = contentStart;
    while (pos < state.posMax) {
      if (state.src[pos] === '\\') {
        pos += 2;
        continue;
      }
      if (isDouble && state.src[pos] === '$' && state.src[pos + 1] === '$') {
        if (!silent) {
          const token = state.push('zmt_math_inline_display', 'math', 0);
          token.content = state.src.slice(contentStart, pos).trim();
        }
        state.pos = pos + 2;
        return true;
      }
      if (!isDouble && state.src[pos] === '$') {
        const prev = state.src[pos - 1];
        const next = state.src[pos + 1];
        if (!/\s/.test(prev) && !/\d/.test(next ?? '')) {
          if (!silent) {
            const token = state.push('zmt_math_inline', 'math', 0);
            token.content = state.src.slice(contentStart, pos);
          }
          state.pos = pos + 1;
          return true;
        }
      }
      pos++;
    }
    return false;
  });

  md.renderer.rules.zmt_math_inline = (tokens, idx, _options, env) => {
    const tex = tokens[idx].content;
    const mathIndex = nextMathSeqFromEnv(env);
    return renderMathWrapper('span', 'inline', tex, mathIndex, renderMath(tex, false));
  };
  md.renderer.rules.zmt_math_inline_display = (tokens, idx, _options, env) => {
    const tex = tokens[idx].content;
    const mathIndex = nextMathSeqFromEnv(env);
    return renderMathWrapper('div', 'block', tex, mathIndex, renderMath(tex, true));
  };
}

function installSafeSupSubPlugin(md: MarkdownIt): void {
  const SUP_SUB_RE = /^<(sup|sub)>([^<>]{1,64})<\/\1>/i;

  md.inline.ruler.after('escape', 'zmt_safe_sup_sub', (state, silent) => {
    const start = state.pos;
    if (state.src[start] !== '<') return false;
    const match = state.src.slice(start).match(SUP_SUB_RE);
    if (!match) return false;
    if (!silent) {
      const tag = match[1].toLowerCase();
      const token = state.push('zmt_safe_sup_sub', tag, 0);
      token.tag = tag;
      token.content = match[2];
    }
    state.pos = start + match[0].length;
    return true;
  });

  md.renderer.rules.zmt_safe_sup_sub = (tokens, idx) => {
    const tag = tokens[idx].tag === 'sub' ? 'sub' : 'sup';
    return `<${tag}>${md.utils.escapeHtml(tokens[idx].content)}</${tag}>`;
  };
}

const sharedMd = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: false,
  typographer: false,
});
installKatexPlugin(sharedMd);
installSafeSupSubPlugin(sharedMd);
installSafeHtmlTables(sharedMd);

const defaultValidateLink = sharedMd.validateLink;
const defaultImage = sharedMd.renderer.rules.image!;
sharedMd.validateLink = url => {
  const value = url.trim();
  if (!defaultValidateLink(value) || /[\u0000-\u001f\\]/.test(value)) return false;
  if (/^(?:https?:)?\/\//i.test(value)) return /^(?:https?:)?\/\/[^/@?#\s]+(?:[/?#]|$)/i.test(value);
  return !/^[a-z][\w+.-]*:/i.test(value) || /^(?:mailto:|data:image\/(?:gif|png|jpeg|webp);base64,)/i.test(value);
};
sharedMd.renderer.rules.image = (tokens, idx, options, env, renderer) => {
  const token = tokens[idx];
  const src = token.attrGet('src') ?? '';
  if (!/^(?:https?:)?\/\//i.test(src)) return defaultImage(tokens, idx, options, env, renderer);
  const alt = renderer.renderInlineAsText(token.children ?? [], options, env);
  const host = src.split('/')[2];
  const label = (alt ? alt + ' · ' : '') + '加载外部图片（' + host + '）';
  // Gecko's inert template parser removes form controls in a privileged document.
  return '<span class="zmt-load-image" data-zmt-image="' + escapeHtmlAttr(src) +
    '" data-alt="' + escapeHtmlAttr(alt) + '">' + escapeHtmlAttr(label) + '</span>';
};

function wireResources(article: HTMLElement): void {
  for (const placeholder of Array.from(article.querySelectorAll?.<HTMLElement>('span.zmt-load-image') ?? [])) {
    const button = article.ownerDocument.createElementNS(HTML_NS, 'button') as HTMLButtonElement;
    button.type = 'button';
    button.className = 'zmt-load-image';
    button.setAttribute('data-zmt-image', placeholder.getAttribute('data-zmt-image') ?? '');
    button.setAttribute('data-alt', placeholder.getAttribute('data-alt') ?? '');
    button.textContent = placeholder.textContent;
    placeholder.replaceWith(button);
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      const src = button.getAttribute('data-zmt-image') ?? '';
      if (!sharedMd.validateLink(src) || !/^(?:https?:)?\/\//i.test(src)) return;
      const img = article.ownerDocument.createElementNS(HTML_NS, 'img') as HTMLImageElement;
      img.alt = button.getAttribute('data-alt') ?? '';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => {
        button.textContent = '图片加载失败，点击重试';
        img.replaceWith(button);
      }, { once: true });
      button.replaceWith(img);
      img.src = src.startsWith('//') ? 'https:' + src : src;
    });
  }
  for (const link of Array.from(article.querySelectorAll?.<HTMLAnchorElement>('a[href]') ?? [])) {
    link.addEventListener('click', event => {
      event.preventDefault();
      const href = link.getAttribute('href') ?? '';
      if (href.startsWith('#')) {
        const root = article.parentElement;
        let target = href.slice(1);
        try { target = decodeURIComponent(target); } catch { return; }
        const match = Array.from(root?.querySelectorAll<HTMLElement>('[data-block-id], h1,h2,h3,h4,h5,h6') ?? [])
          .find(el => el.dataset.blockId === target || (el.tagName.toLowerCase().startsWith('h')
            && el.textContent?.trim().toLowerCase().replace(/\s+/g, '-') === target.toLowerCase()));
        match?.scrollIntoView({ block: 'center' });
      } else if (sharedMd.validateLink(href) && /^(?:(?:https?:)?\/\/|mailto:)/i.test(href)) {
        Zotero.launchURL?.(href.startsWith('//') ? 'https:' + href : href);
      }
    });
  }
}


export function renderMarkdownToHtml(markdown: string): string {
  return sharedMd.render(markdown, { zmtMathSeq: 0 });
}

/** Zotero's main document is XHTML. Parse generated HTML in an inert HTML
 * template so void elements, MathML and SVG use the correct parser and namespaces. */
export class MarkdownBlockRenderer {
  private template?: HTMLTemplateElement;

  public render(article: HTMLElement, markdown: string): boolean {
    try {
      const doc = article.ownerDocument;
      this.template ??= doc.implementation.createHTMLDocument('').createElement('template');
      this.template.innerHTML = sharedMd.render(markdown, { zmtMathSeq: 0 });
      article.replaceChildren(doc.importNode(this.template.content, true));
      wireResources(article);
      return true;
    } catch {
      // Only the preview degrades. Keep the model output intact for serialization.
      article.textContent = markdown;
      article.classList.add('zmt-block-plain');
      return false;
    }
  }
}

function ensureGlobalFontStyles(doc: Document): void {
  if (doc.getElementById(FONTFACE_STYLE_ID)) return;
  const styleEl = doc.createElementNS(HTML_NS, 'style') as HTMLStyleElement;
  styleEl.id = FONTFACE_STYLE_ID;
  styleEl.textContent = KATEX_FONTFACE_CSS;
  const target = doc.head || doc.documentElement;
  target?.appendChild(styleEl);
}

export function removeGlobalFontStyles(doc: Document): void {
  doc.getElementById(FONTFACE_STYLE_ID)?.remove();
}

function formatTimeNow(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export class MarkdownPanelView {
  private readonly hostEl: HTMLElement;
  private ownerDoc: Document;
  private readonly shadow: ShadowRoot;
  private readonly callbacks: PanelViewCallbacks;

  private readonly rootEl: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly badgeEl: HTMLElement;
  private readonly followCheckbox: HTMLInputElement;
  private readonly navigation: ReadingNavigation;
  private readonly logToggleBtn: HTMLButtonElement;
  private readonly retranslateBtn: HTMLButtonElement;
  private readonly openFileBtn: HTMLButtonElement;

  private readonly stepperWrapEl: HTMLElement;
  private readonly stepEls = new Map<string, HTMLElement>();
  private readonly progressBarEl: HTMLElement;
  private readonly progressTextEl: HTMLElement;
  private readonly cancelBtn: HTMLButtonElement;

  private readonly errorCardEl: HTMLElement;
  private readonly errorTitleEl: HTMLElement;
  private readonly errorMsgEl: HTMLElement;
  private readonly errorDetailWrapEl: HTMLElement;
  private readonly errorDetailEl: HTMLElement;
  private readonly copyErrorBtn: HTMLButtonElement;

  private readonly noticeEl: HTMLElement;
  private readonly agentCardEl: HTMLElement;
  private readonly agentMetaEl: HTMLElement;
  private readonly agentSourceEl: HTMLElement;
  private readonly agentOutputEl: HTMLElement;
  private readonly logPanelEl: HTMLElement;
  private readonly logLinesEl: HTMLElement;

  private readonly tocEl: HTMLElement;
  private readonly tocListEl: HTMLElement;
  private readonly contentEl: HTMLElement;
  private readonly contextMenuEl: HTMLElement;
  private readonly copyPlainBtn: HTMLButtonElement;
  private readonly copyMdBtn: HTMLButtonElement;
  private readonly contextDividerEl: HTMLElement;
  private readonly repairFormulaBtn: HTMLButtonElement;
  private readonly repairFormulaDescEl: HTMLElement;
  private readonly retranslateBlockBtn: HTMLButtonElement;
  private readonly retranslateBlockTitleEl: HTMLElement;
  private readonly retranslateBlockDescEl: HTMLElement;
  private readonly undoBlockBtn: HTMLButtonElement;
  private readonly blockRenderer = new MarkdownBlockRenderer();
  private readonly blockSources = new Map<string, string>();
  private readonly blockBusyState = new Map<string, { label: string; onCancel?: () => void }>();
  private readonly cleanupContextListeners: Array<() => void> = [];

  private currentBlocks: TranslatedBlock[] = [];
  private pendingCopyRange: Range | null = null;
  private pendingRetranslateIds: string[] = [];
  private pendingFormulaTarget: FormulaRepairTarget | null = null;
  private pendingUndoBlockId: string | null = null;
  private readonly retryBtn: HTMLButtonElement;
  private retryAction?: () => void;
  private readonly agentTitle: HTMLElement;
  private previewing = false;
  private displayedPath = '';
  private previewPosition?: ReadingPosition;
  private noticeTimer: unknown = null;
  private stepTimer: unknown = null;
  private errorCopyTimer: unknown = null;
  private destroyed = false;
  private activeStage: StepStage = 'prepare';
  private lastErrorText = '';
  private logEntries: string[] = [];

  constructor(hostEl: HTMLElement, callbacks: PanelViewCallbacks) {
    this.hostEl = hostEl;
    this.ownerDoc = hostEl.ownerDocument;
    this.callbacks = callbacks;

    ensureGlobalFontStyles(this.ownerDoc);

    this.shadow = hostEl.attachShadow({ mode: 'open' });

    const styleEl = this.ownerDoc.createElementNS(HTML_NS, 'style') as HTMLStyleElement;
    styleEl.textContent = `${KATEX_RULES_CSS}\n${PANEL_CSS}`;
    this.shadow.appendChild(styleEl);

    this.rootEl = this.el('div', 'zmt-root');
    this.shadow.appendChild(this.rootEl);

    // Header
    const header = this.el('header', 'zmt-header');
    this.rootEl.appendChild(header);

    const titleRow = this.el('div', 'zmt-title-row');
    this.titleEl = this.el('span', 'zmt-doc-title', 'Markdown 译文');
    this.badgeEl = this.el('span', 'zmt-meta-badge');
    this.badgeEl.hidden = true;
    titleRow.appendChild(this.titleEl);
    titleRow.appendChild(this.badgeEl);
    header.appendChild(titleRow);

    const toolbar = this.el('div', 'zmt-toolbar');
    const tocBtn = this.btn('目录', 'zmt-btn', '展开/收起目录大纲');
    const followLabel = this.el('label', 'zmt-toggle');
    followLabel.title = '在原 PDF 中划选文字后自动定位译文';
    this.followCheckbox = this.ownerDoc.createElementNS(HTML_NS, 'input') as HTMLInputElement;
    this.followCheckbox.type = 'checkbox';
    this.followCheckbox.checked = true;
    followLabel.appendChild(this.followCheckbox);
    followLabel.appendChild(this.el('span', '', '自动跟随'));

    const searchBox = this.el('div', 'zmt-search-box');
    const input = this.ownerDoc.createElementNS(HTML_NS, 'input') as HTMLInputElement;
    input.type = 'search';
    input.className = 'zmt-search';
    input.placeholder = '搜索译文…';
    input.setAttribute('aria-label', '搜索译文');
    input.title = '按段搜索 · Enter 下一段 · Shift+Enter 上一段 · Esc 清空';
    const count = this.el('span', 'zmt-search-count');
    count.hidden = true;
    count.setAttribute('role', 'status');
    count.title = '当前命中段 / 命中总段数';
    const searchPrev = this.btn('↑', 'zmt-btn zmt-search-prev', '上一命中段（Shift+Enter）');
    const searchNext = this.btn('↓', 'zmt-btn zmt-search-next', '下一命中段（Enter）');
    searchPrev.setAttribute('aria-label', '上一命中段');
    searchNext.setAttribute('aria-label', '下一命中段');
    searchPrev.hidden = searchNext.hidden = true;
    searchBox.append(input, count, searchPrev, searchNext);
    const back = this.btn('返回阅读处', 'zmt-btn zmt-reading-back', '返回第一次搜索或公式跳转前的阅读位置');

    const errors = this.el('div', 'zmt-math-nav');
    errors.hidden = true;
    errors.setAttribute('role', 'group');
    errors.setAttribute('aria-label', '错误公式导航');
    const prev = this.btn('上一处', 'zmt-btn zmt-btn-sm', '跳转到上一处错误公式');
    const next = this.btn('下一处', 'zmt-btn zmt-btn-sm', '跳转到下一处错误公式');
    prev.setAttribute('aria-label', prev.title);
    next.setAttribute('aria-label', next.title);
    const errorCount = this.el('span', 'zmt-math-count');
    errorCount.setAttribute('role', 'status');
    errors.append(this.el('span', '', '公式报错'), prev, errorCount, next);
    titleRow.appendChild(errors);

    const spacer = this.el('div', 'zmt-spacer');
    this.logToggleBtn = this.btn('日志', 'zmt-btn', '显示/隐藏翻译进度日志');
    const refreshBtn = this.btn('刷新', 'zmt-btn', '重新加载本地或外部 Agent 写入的 .zh.md 译文');
    this.retranslateBtn = this.btn('翻译 / 重译', 'zmt-btn', '优先复用 MinerU 解析缓存并重译，覆盖 .zh.md。按住 Shift 点击可强制重新解析');
    this.openFileBtn = this.btn('打开文件', 'zmt-btn', '用系统编辑器打开 .zh.md');
    this.openFileBtn.disabled = true;
    const settingsBtn = this.btn('设置', 'zmt-btn', '打开插件设置');
    const closeBtn = this.btn('✕', 'zmt-btn zmt-btn-close', '关闭分屏');

    toolbar.append(
      tocBtn,
      followLabel,
      searchBox,
      back,
      spacer,
      this.logToggleBtn,
      refreshBtn,
      this.retranslateBtn,
      this.openFileBtn,
      settingsBtn,
      closeBtn
    );
    header.appendChild(toolbar);

    // 4-step progress stepper
    this.stepperWrapEl = this.el('div', 'zmt-stepper-wrap');
    this.stepperWrapEl.hidden = true;
    const stepper = this.el('div', 'zmt-stepper');
    STEP_ORDER.forEach((key, idx) => {
      const step = this.el('div', 'zmt-step');
      const dot = this.el('span', 'zmt-step-dot', String(idx + 1));
      const label = this.el('span', 'zmt-step-label', STEP_LABELS[key]);
      step.append(dot, label);
      stepper.appendChild(step);
      this.stepEls.set(key, step);
    });
    const progressRow = this.el('div', 'zmt-progress-row');
    const barWrap = this.el('div', 'zmt-progress-bar-wrap');
    this.progressBarEl = this.el('div', 'zmt-progress-bar is-indeterminate');
    barWrap.appendChild(this.progressBarEl);
    this.cancelBtn = this.btn('取消', 'zmt-btn zmt-btn-sm zmt-btn-danger', '取消当前翻译任务');
    progressRow.append(barWrap, this.cancelBtn);
    this.progressTextEl = this.el('div', 'zmt-progress-text', '准备中...');
    this.stepperWrapEl.append(stepper, progressRow, this.progressTextEl);
    header.appendChild(this.stepperWrapEl);

    // Prominent Error Card
    this.errorCardEl = this.el('div', 'zmt-error-card');
    this.errorCardEl.hidden = true;
    const errHeader = this.el('div', 'zmt-error-header');
    this.errorTitleEl = this.el('div', 'zmt-error-title', '翻译失败');
    const errCloseBtn = this.btn('×', 'zmt-btn zmt-btn-sm', '关闭报错提示');
    errHeader.append(this.errorTitleEl, errCloseBtn);
    this.errorMsgEl = this.el('p', 'zmt-error-msg');
    this.errorDetailWrapEl = this.ownerDoc.createElementNS(HTML_NS, 'details') as HTMLElement;
    this.errorDetailWrapEl.className = 'zmt-error-detail';
    this.errorDetailWrapEl.hidden = true;
    const detailSummary = this.el('summary', '', '查看技术详情 / 堆栈');
    this.errorDetailEl = this.el('pre');
    this.errorDetailWrapEl.append(detailSummary, this.errorDetailEl);
    const errActions = this.el('div', 'zmt-error-actions');
    this.copyErrorBtn = this.btn('复制报错', 'zmt-btn zmt-btn-sm', '复制完整错误信息');
    const retryBtn = this.retryBtn = this.btn('重试', 'zmt-btn zmt-btn-sm zmt-btn-primary', '重试原操作');
    const errSettingsBtn = this.btn('打开设置', 'zmt-btn zmt-btn-sm', '检查 API Key 与配置');
    errActions.append(this.copyErrorBtn, retryBtn, errSettingsBtn);
    this.errorCardEl.append(errHeader, this.errorMsgEl, this.errorDetailWrapEl, errActions);
    header.appendChild(this.errorCardEl);

    // Info Notice
    this.noticeEl = this.el('div', 'zmt-notice');
    this.noticeEl.hidden = true;
    header.appendChild(this.noticeEl);

    // Agent Collaboration Ready Card
    this.agentCardEl = this.el('div', 'zmt-agent-card');
    this.agentCardEl.hidden = true;
    const agentHeader = this.el('div', 'zmt-agent-header');
    this.agentTitle = this.el('div', 'zmt-agent-title', 'Agent 提示词已生成');
    agentHeader.appendChild(this.agentTitle);
    const agentCloseBtn = this.btn('×', 'zmt-btn zmt-btn-sm', '关闭提示');
    agentHeader.appendChild(agentCloseBtn);
    this.agentMetaEl = this.el('div', 'zmt-agent-meta');
    const agentPaths = this.el('div', 'zmt-agent-paths');
    const srcRow = this.el('div', 'zmt-agent-path-row');
    srcRow.appendChild(this.el('span', 'zmt-agent-path-label', '源文件：'));
    this.agentSourceEl = this.el('code', 'zmt-agent-path-val');
    srcRow.appendChild(this.agentSourceEl);
    const outRow = this.el('div', 'zmt-agent-path-row');
    outRow.appendChild(this.el('span', 'zmt-agent-path-label', '目标路径：'));
    this.agentOutputEl = this.el('code', 'zmt-agent-path-val');
    outRow.appendChild(this.agentOutputEl);
    agentPaths.append(srcRow, outRow);
    const agentActions = this.el('div', 'zmt-agent-actions');
    const agentLoadBtn = this.btn('已写完，立即加载译文', 'zmt-btn zmt-btn-sm zmt-btn-primary', '扫描并补全定位索引后加载 .zh.md');
    const agentRecopyBtn = this.btn('重新复制提示词', 'zmt-btn zmt-btn-sm', '复用本次任务。Shift 点击重新解析并生成');
    const agentDirBtn = this.btn('打开输出目录', 'zmt-btn zmt-btn-sm', '在文件管理器中打开目标目录');
    agentActions.append(agentLoadBtn, agentRecopyBtn, agentDirBtn);
    this.agentCardEl.append(agentHeader, this.agentMetaEl, agentPaths, agentActions);
    header.appendChild(this.agentCardEl);

    // Live Log Drawer
    this.logPanelEl = this.el('div', 'zmt-log-panel');
    this.logPanelEl.hidden = true;
    const logHeader = this.el('div', 'zmt-log-header');
    const logTitle = this.el('span', '', '运行日志');
    const logClearBtn = this.btn('清空', 'zmt-btn zmt-btn-sm', '清空日志');
    logHeader.append(logTitle, logClearBtn);
    this.logLinesEl = this.el('div', 'zmt-log-lines');
    this.logPanelEl.append(logHeader, this.logLinesEl);
    header.appendChild(this.logPanelEl);

    // Body
    const body = this.el('div', 'zmt-body');
    this.tocEl = this.el('aside', 'zmt-toc');
    this.tocEl.hidden = true;
    this.tocEl.appendChild(this.el('div', 'zmt-toc-title', '目录大纲'));
    this.tocListEl = this.el('nav', 'zmt-toc-list');
    this.tocEl.appendChild(this.tocListEl);

    this.contentEl = this.el('main', 'zmt-content');
    this.contentEl.tabIndex = -1;
    this.navigation = new ReadingNavigation({
      content: this.contentEl, input, count, searchPrev, searchNext, back, errors, errorCount, prev, next,
    }, {
      capture: () => this.readingPosition(),
      restore: position => this.restoreReadingPosition(position),
    });
    this.renderEmptyState();

    body.append(this.tocEl, this.contentEl);
    this.rootEl.appendChild(body);

    // Custom context menu (dual-format copy + AI formula repair + partial retranslate + undo)
    this.contextMenuEl = this.el('div', 'zmt-context-menu');
    this.contextMenuEl.setAttribute('role', 'menu');
    this.contextMenuEl.hidden = true;

    this.copyPlainBtn = this.createMenuButton(
      '复制文字格式',
      '干净纯文本，适合文档与聊天框',
      () => this.copySelection('plain')
    );
    this.copyMdBtn = this.createMenuButton(
      '复制 MD 格式',
      '保留 Markdown 语法与 LaTeX 公式',
      () => this.copySelection('markdown')
    );
    this.contextDividerEl = this.el('div', 'zmt-context-divider');
    this.contextDividerEl.hidden = true;

    const repairParts = this.createMenuButtonWithRefs(
      'AI 修复公式',
      '修正红色报错公式并写回 .md',
      () => {
        const target = this.pendingFormulaTarget;
        this.hideContextMenu();
        if (target) this.callbacks.onRepairFormula?.(target);
      }
    );
    this.repairFormulaBtn = repairParts.button;
    this.repairFormulaDescEl = repairParts.descEl;
    this.repairFormulaBtn.hidden = true;

    const retranslateParts = this.createMenuButtonWithRefs(
      '重新翻译该段',
      '结合原文与前后文重译并写回 .md',
      () => {
        const ids = this.pendingRetranslateIds.slice();
        this.hideContextMenu();
        if (ids.length > 0) this.callbacks.onRetranslateBlocks?.(ids);
      }
    );
    this.retranslateBlockBtn = retranslateParts.button;
    this.retranslateBlockTitleEl = retranslateParts.titleEl;
    this.retranslateBlockDescEl = retranslateParts.descEl;
    this.retranslateBlockBtn.hidden = true;

    this.undoBlockBtn = this.createMenuButton(
      '撤销上次修改',
      '恢复该段修改前的本地内容',
      () => {
        const id = this.pendingUndoBlockId;
        this.hideContextMenu();
        if (id) this.callbacks.onUndoBlockChange?.(id);
      }
    );
    this.undoBlockBtn.hidden = true;

    this.contextMenuEl.append(
      this.copyPlainBtn,
      this.copyMdBtn,
      this.contextDividerEl,
      this.repairFormulaBtn,
      this.retranslateBlockBtn,
      this.undoBlockBtn
    );
    this.rootEl.appendChild(this.contextMenuEl);

    this.attachContextMenuHandlers();
    this.attachCopyShortcutHandlers();

    // Wire events
    tocBtn.addEventListener('click', () => {
      this.tocEl.hidden = !this.tocEl.hidden;
      tocBtn.classList.toggle('zmt-btn-active', !this.tocEl.hidden);
    });
    this.logToggleBtn.addEventListener('click', () => {
      this.setLogVisible(this.logPanelEl.hidden);
    });
    logClearBtn.addEventListener('click', () => {
      this.logEntries = [];
      this.logLinesEl.textContent = '';
    });
    refreshBtn.addEventListener('click', () => this.callbacks.onRefreshTranslation());
    this.retranslateBtn.addEventListener('click', (event) => this.callbacks.onRetranslate(event.shiftKey));
    agentCloseBtn.addEventListener('click', () => this.hideAgentPromptReady());
    agentLoadBtn.addEventListener('click', () => this.callbacks.onRefreshTranslation());
    agentRecopyBtn.addEventListener('click', (event) => this.callbacks.onCopyAgentPrompt(event.shiftKey, !event.shiftKey));
    agentDirBtn.addEventListener('click', () => this.callbacks.onOpenDirectory());
    this.openFileBtn.addEventListener('click', () => this.callbacks.onOpenFile());
    settingsBtn.addEventListener('click', () => this.callbacks.onOpenSettings());
    closeBtn.addEventListener('click', () => this.callbacks.onClose());
    this.cancelBtn.addEventListener('click', () => this.callbacks.onCancel());
    errCloseBtn.addEventListener('click', () => {
      this.errorCardEl.hidden = true;
    });
    retryBtn.addEventListener('click', () => {
      const retry = this.retryAction;
      this.retryAction = undefined;
      this.retryBtn.hidden = true;
      retry?.();
    });
    errSettingsBtn.addEventListener('click', () => this.callbacks.onOpenSettings());
    this.copyErrorBtn.addEventListener('click', () => this.copyErrorToClipboard());
    this.followCheckbox.addEventListener('change', () => {
      this.callbacks.onToggleFollow(this.followCheckbox.checked);
    });

    this.syncDarkThemeHint();
  }

  private syncDarkThemeHint(): void {
    try {
      const rootAttr = this.ownerDoc.documentElement.getAttribute('data-theme');
      const win = this.ownerDoc.defaultView;
      const prefersDark = Boolean(win?.matchMedia?.('(prefers-color-scheme: dark)').matches);
      this.rootEl.classList.toggle('zmt-dark', rootAttr === 'dark' || prefersDark);
    } catch {
      // ignore
    }
  }

  // Preserve the shadow tree, search cursors, progress and callbacks. Document-level
  // keyboard/clipboard listeners and live selection ranges belong to the old window.
  public prepareWindowMove(): () => void {
    const position = this.readingPosition();
    const scroll = this.contentEl.scrollTop;
    this.hideContextMenu();
    for (const cleanup of this.cleanupContextListeners.splice(0)) cleanup();
    return () => {
      this.ownerDoc = this.hostEl.ownerDocument;
      ensureGlobalFontStyles(this.ownerDoc);
      this.attachContextMenuHandlers();
      this.attachCopyShortcutHandlers();
      this.syncDarkThemeHint();
      if (position) this.restoreReadingPosition(position);
      else this.contentEl.scrollTop = scroll;
    };
  }

  private el(tag: string, className = '', text?: string): HTMLElement {
    const node = this.ownerDoc.createElementNS(HTML_NS, tag) as HTMLElement;
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  private btn(label: string, className: string, title?: string): HTMLButtonElement {
    const b = this.ownerDoc.createElementNS(HTML_NS, 'button') as HTMLButtonElement;
    b.type = 'button';
    b.className = className;
    b.textContent = label;
    if (title) b.title = title;
    return b;
  }

  private createMenuButtonWithRefs(
    title: string,
    desc: string,
    onClick: () => void
  ): { button: HTMLButtonElement; titleEl: HTMLElement; descEl: HTMLElement } {
    const b = this.ownerDoc.createElementNS(HTML_NS, 'button') as HTMLButtonElement;
    b.type = 'button';
    b.className = 'zmt-context-item';
    b.setAttribute('role', 'menuitem');
    const titleEl = this.el('span', 'zmt-context-title', title);
    const descEl = this.el('span', 'zmt-context-desc', desc);
    b.appendChild(titleEl);
    b.appendChild(descEl);
    // Keep text selection alive when pressing down on the menu item
    b.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    b.addEventListener('click', (e) => {
      if (b.disabled) return;
      e.preventDefault();
      e.stopPropagation();
      onClick();
    });
    return { button: b, titleEl, descEl };
  }

  private createMenuButton(title: string, desc: string, onClick: () => void): HTMLButtonElement {
    return this.createMenuButtonWithRefs(title, desc, onClick).button;
  }

  private hideContextMenu(): void {
    this.contextMenuEl.hidden = true;
    this.pendingCopyRange = null;
    this.pendingRetranslateIds = [];
    this.pendingFormulaTarget = null;
    this.pendingUndoBlockId = null;
  }

  private findErrorMathWrapper(event: MouseEvent): { wrapper: HTMLElement; article: HTMLElement } | null {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const startNode = (path[0] ?? event.target) as Node | null;
    let cur: Node | null = startNode;
    let errorWrapper: HTMLElement | null = null;
    let article: HTMLElement | null = null;

    while (cur && cur !== this.contentEl) {
      if (cur.nodeType === 1) {
        const el = cur as HTMLElement;
        if (!errorWrapper) {
          if (el.classList?.contains('zmt-math-has-error')) {
            errorWrapper = el;
          } else if (
            el.classList?.contains('katex-error') ||
            el.classList?.contains('zmt-math-error')
          ) {
            const parentMath = el.closest?.('[data-zmt-math]') as HTMLElement | null;
            errorWrapper = parentMath ?? el;
          }
        }
        if (el.classList?.contains('zmt-block') && el.dataset?.blockId) {
          article = el;
          break;
        }
      }
      cur = cur.parentNode;
    }

    if (errorWrapper && article && !article.classList.contains('zmt-block-pending')) {
      return { wrapper: errorWrapper, article };
    }
    return null;
  }

  private extractErrorItemFromWrapper(wrapper: HTMLElement): FormulaRepairItem | null {
    const mathAttr = wrapper.getAttribute('data-zmt-math');
    const kind: 'inline' | 'block' = mathAttr === 'block' ? 'block' : 'inline';
    const rawIdx = Number(wrapper.getAttribute('data-zmt-math-index'));
    const mathIndex = Number.isInteger(rawIdx) && rawIdx >= 0 ? rawIdx : 0;
    const tex = wrapper.getAttribute('data-zmt-tex') ?? wrapper.textContent ?? '';
    const errorMessage =
      wrapper.getAttribute('data-zmt-math-error') ??
      wrapper.getAttribute('title') ??
      'KaTeX 渲染语法错误';
    if (!tex.trim()) return null;
    return { mathIndex, kind, tex, errorMessage };
  }

  private collectRawSnippetCandidate(range: Range, article: HTMLElement): {
    rawSnippet: string;
    hintBefore?: string;
    hintAfter?: string;
  } | null {
    // Only consider text outside valid rendered KaTeX formulas so selecting a healthy formula never triggers repair.
    const rawText = range.toString().trim();
    if (!rawText || !looksLikeBrokenLatexSnippet(rawText)) return null;

    const startContainerEl =
      range.startContainer.nodeType === 1
        ? (range.startContainer as HTMLElement)
        : range.startContainer.parentElement;
    const endContainerEl =
      range.endContainer.nodeType === 1
        ? (range.endContainer as HTMLElement)
        : range.endContainer.parentElement;
    const startMath = startContainerEl?.closest?.('[data-zmt-math]') as HTMLElement | null;
    const endMath = endContainerEl?.closest?.('[data-zmt-math]') as HTMLElement | null;
    if (
      (startMath && !startMath.classList.contains('zmt-math-has-error')) ||
      (endMath && !endMath.classList.contains('zmt-math-has-error'))
    ) {
      return null;
    }

    const blockId = article.dataset?.blockId ?? '';
    const sourceMd = this.blockSources.get(blockId) ?? '';
    if (!sourceMd) return null;

    // Check if the selection matches sourceMd literally or via raw snippet text
    const trimmed = rawText.replace(/\r\n/g, '\n');
    let hintBefore: string | undefined;
    let hintAfter: string | undefined;
    try {
      const preRange = this.ownerDoc.createRange();
      preRange.selectNodeContents(article);
      preRange.setEnd(range.startContainer, range.startOffset);
      hintBefore = preRange.toString().slice(-32);
      const postRange = this.ownerDoc.createRange();
      postRange.selectNodeContents(article);
      postRange.setStart(range.endContainer, range.endOffset);
      hintAfter = postRange.toString().replace(/P\.\d+$/, '').slice(0, 32);
    } catch {
      // optional hints
    }

    if (sourceMd.includes(trimmed)) {
      return { rawSnippet: trimmed, hintBefore, hintAfter };
    }
    const { markdown } = extractSelectionFormats(range, this.contentEl, this.blockSources);
    const mdCandidate = markdown.trim();
    if (mdCandidate && looksLikeBrokenLatexSnippet(mdCandidate) && sourceMd.includes(mdCandidate)) {
      return { rawSnippet: mdCandidate, hintBefore, hintAfter };
    }
    return null;
  }

  private attachContextMenuHandlers(): void {
    const onContextMenu = (e: MouseEvent) => {
      const range = getSelectionRangeInContent(this.shadow, this.ownerDoc, this.contentEl);
      const directError = this.findErrorMathWrapper(e);

      if (!range && !directError) {
        this.hideContextMenu();
        return;
      }

      const showCopyGroup = Boolean(range);
      this.copyPlainBtn.hidden = !showCopyGroup;
      this.copyMdBtn.hidden = !showCopyGroup;
      this.pendingCopyRange = range ? range.cloneRange() : null;

      // Determine intersecting blocks when a selection exists
      const selectedArticles: HTMLElement[] = [];
      if (range) {
        const allArticles = Array.from(this.contentEl.querySelectorAll('.zmt-block')) as HTMLElement[];
        for (const art of allArticles) {
          if (art.classList?.contains('zmt-block-pending')) continue;
          try {
            if (range.intersectsNode(art)) selectedArticles.push(art);
          } catch {
            // ignore
          }
        }
      } else if (directError) {
        selectedArticles.push(directError.article);
      }

      if (this.previewing) selectedArticles.length = 0;

      // --- AI Formula Repair item ---
      let formulaTarget: FormulaRepairTarget | null = null;
      let formulaDesc = '修正红色报错公式并写回 .md';

      if (!this.previewing && this.callbacks.onRepairFormula) {
        if (directError) {
          const item = this.extractErrorItemFromWrapper(directError.wrapper);
          const blockId = directError.article.dataset?.blockId ?? '';
          if (item && blockId) {
            formulaTarget = { blockId, mode: 'single-math', items: [item] };
            formulaDesc = '修正红色报错公式并写回 .md';
          }
        }
        if (!formulaTarget && range && selectedArticles.length > 0) {
          // Check intersecting red error formulas
          for (const art of selectedArticles) {
            const blockId = art.dataset?.blockId ?? '';
            if (!blockId) continue;
            const errNodes = Array.from(art.querySelectorAll('.zmt-math-has-error')) as HTMLElement[];
            const hitItems: FormulaRepairItem[] = [];
            for (const en of errNodes) {
              try {
                if (range.intersectsNode(en)) {
                  const item = this.extractErrorItemFromWrapper(en);
                  if (item) hitItems.push(item);
                }
              } catch {
                // ignore
              }
            }
            if (hitItems.length > 0) {
              formulaTarget = { blockId, mode: 'single-math', items: hitItems };
              formulaDesc =
                hitItems.length === 1
                  ? '修正选中的红色报错公式并写回 .md'
                  : `修正该段中选中的 ${hitItems.length} 处报错公式`;
              break;
            }
          }
        }
        if (!formulaTarget && range && selectedArticles.length === 1) {
          const art = selectedArticles[0];
          const blockId = art.dataset?.blockId ?? '';
          if (blockId) {
            const rawCand = this.collectRawSnippetCandidate(range, art);
            if (rawCand) {
              formulaTarget = {
                blockId,
                mode: 'raw-snippet',
                rawSnippet: rawCand.rawSnippet,
                hintBefore: rawCand.hintBefore,
                hintAfter: rawCand.hintAfter,
              };
              formulaDesc = '修复选中片段中的公式定界符或 LaTeX 语法';
            }
          }
        }
      }

      if (formulaTarget) {
        const busy = Boolean(
          this.blockBusyState.has(formulaTarget.blockId) ||
          this.callbacks.isBlockBusy?.(formulaTarget.blockId)
        );
        this.pendingFormulaTarget = busy ? null : formulaTarget;
        this.repairFormulaBtn.hidden = false;
        this.repairFormulaBtn.disabled = busy;
        this.repairFormulaDescEl.textContent = busy ? '该段正在处理中，请稍候…' : formulaDesc;
      } else {
        this.pendingFormulaTarget = null;
        this.repairFormulaBtn.hidden = true;
      }

      // --- Retranslate Block(s) item ---
      const retranslatableIds = range
        ? selectedArticles
            .filter((art) => {
              const t = art.dataset?.blockType ?? '';
              return t !== 'equation' && t !== 'code';
            })
            .map((art) => art.dataset?.blockId ?? '')
            .filter(Boolean)
        : [];

      if (this.callbacks.onRetranslateBlocks && retranslatableIds.length > 0) {
        const tooMany = retranslatableIds.length > 8;
        const anyBusy = retranslatableIds.some(
          (id) => this.blockBusyState.has(id) || this.callbacks.isBlockBusy?.(id)
        );
        this.retranslateBlockBtn.hidden = false;
        this.retranslateBlockTitleEl.textContent =
          retranslatableIds.length === 1
            ? '重新翻译该段'
            : `重新翻译所选 ${retranslatableIds.length} 段`;
        if (tooMany) {
          this.retranslateBlockBtn.disabled = true;
          this.retranslateBlockDescEl.textContent = '单次最多局部重译 8 段，整篇请使用工具栏重译';
          this.pendingRetranslateIds = [];
        } else if (anyBusy) {
          this.retranslateBlockBtn.disabled = true;
          this.retranslateBlockDescEl.textContent = '所选段落正在处理中，请稍候…';
          this.pendingRetranslateIds = [];
        } else {
          this.retranslateBlockBtn.disabled = false;
          this.retranslateBlockDescEl.textContent = '结合原文与前后文重译并写回 .md';
          this.pendingRetranslateIds = retranslatableIds;
        }
      } else {
        this.retranslateBlockBtn.hidden = true;
        this.pendingRetranslateIds = [];
      }

      // --- Undo item (single block only) ---
      const undoCandidateId =
        selectedArticles.length === 1 ? selectedArticles[0].dataset?.blockId ?? '' : '';
      const canUndo =
        Boolean(undoCandidateId) &&
        Boolean(this.callbacks.onUndoBlockChange) &&
        Boolean(this.callbacks.canUndoBlock?.(undoCandidateId)) &&
        !this.blockBusyState.has(undoCandidateId) &&
        !this.callbacks.isBlockBusy?.(undoCandidateId);
      if (canUndo) {
        this.pendingUndoBlockId = undoCandidateId;
        this.undoBlockBtn.hidden = false;
      } else {
        this.pendingUndoBlockId = null;
        this.undoBlockBtn.hidden = true;
      }

      const showAiGroup =
        !this.repairFormulaBtn.hidden ||
        !this.retranslateBlockBtn.hidden ||
        !this.undoBlockBtn.hidden;
      if (!showCopyGroup && !showAiGroup) {
        this.hideContextMenu();
        return;
      }
      this.contextDividerEl.hidden = !(showCopyGroup && showAiGroup);

      e.preventDefault();
      e.stopPropagation();

      this.contextMenuEl.hidden = false;
      this.contextMenuEl.style.left = '0px';
      this.contextMenuEl.style.top = '0px';

      const win = this.ownerDoc.defaultView;
      const menuRect = this.contextMenuEl.getBoundingClientRect();
      const rootRect = this.rootEl.getBoundingClientRect();
      const menuW = menuRect.width || 240;
      const menuH = menuRect.height || 140;
      const viewW = win?.innerWidth || rootRect.right || 1200;
      const viewH = win?.innerHeight || rootRect.bottom || 800;

      const x = Math.max(8, Math.min(e.clientX, viewW - menuW - 8));
      const y = Math.max(8, Math.min(e.clientY, viewH - menuH - 8));
      this.contextMenuEl.style.left = `${x}px`;
      this.contextMenuEl.style.top = `${y}px`;
    };

    const onOutsidePointer = (e: Event) => {
      if (this.contextMenuEl.hidden) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (path.includes(this.contextMenuEl)) return;
      this.hideContextMenu();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !this.contextMenuEl.hidden) {
        this.hideContextMenu();
      }
    };

    const onDismiss = () => {
      if (!this.contextMenuEl.hidden) this.hideContextMenu();
    };

    this.contentEl.addEventListener('contextmenu', onContextMenu);
    this.shadow.addEventListener('mousedown', onOutsidePointer);
    this.ownerDoc.addEventListener('mousedown', onOutsidePointer);
    this.ownerDoc.addEventListener('keydown', onKeyDown);
    this.contentEl.addEventListener('scroll', onDismiss, { passive: true });
    const win = this.ownerDoc.defaultView;
    win?.addEventListener('blur', onDismiss);
    win?.addEventListener('resize', onDismiss);

    this.cleanupContextListeners.push(() => {
      this.contentEl.removeEventListener('contextmenu', onContextMenu);
      this.shadow.removeEventListener('mousedown', onOutsidePointer);
      this.ownerDoc.removeEventListener('mousedown', onOutsidePointer);
      this.ownerDoc.removeEventListener('keydown', onKeyDown);
      this.contentEl.removeEventListener('scroll', onDismiss);
      win?.removeEventListener('blur', onDismiss);
      win?.removeEventListener('resize', onDismiss);
    });
  }

  private copySelection(mode: 'plain' | 'markdown'): void {
    const range = this.pendingCopyRange ?? getSelectionRangeInContent(this.shadow, this.ownerDoc, this.contentEl);
    this.hideContextMenu();
    if (!range) {
      this.showNotice('未检测到有效选区');
      return;
    }
    const { plainText, markdown } = extractSelectionFormats(range, this.contentEl, this.blockSources);
    const text = mode === 'markdown' ? markdown : plainText;
    if (!text) {
      this.showNotice('选区内容为空，未复制');
      return;
    }
    const label = mode === 'markdown' ? '已复制 MD 格式' : '已复制文字格式';
    this.writeClipboardText(text, () => this.showNotice(`${label}（${text.length} 字符）`));
  }

  private writeClipboardText(text: string, onDone: () => void): void {
    void writeTextToClipboard(text, this.ownerDoc).then((ok) => {
      if (ok) onDone();
    });
  }

  private renderEmptyState(): void {
    this.blockSources.clear();
    this.contentEl.textContent = '';
    const empty = this.el('div', 'zmt-empty');
    empty.appendChild(this.el('p', '', '准备就绪：选择内置模型直接翻译，或复制提示词交给外部 AI Agent。'));
    const sub = this.el('p', 'zmt-empty-sub');
    sub.append('译文将以单文件 ');
    sub.appendChild(this.el('code', '', '.zh.md'));
    sub.append(' 附件保存在当前文献条目下，并支持 PDF 段落级双向定位。');
    empty.appendChild(sub);
    const actions = this.el('div', 'zmt-empty-actions');
    const startBtn = this.btn('立即翻译本篇', 'zmt-btn zmt-btn-primary');
    startBtn.addEventListener('click', () => this.callbacks.onStartTranslate());
    const agentBtn = this.btn('复制提示词给 Agent', 'zmt-btn');
    agentBtn.addEventListener('click', (event) => this.callbacks.onCopyAgentPrompt(event.shiftKey));
    const loadBtn = this.btn('加载本地译文', 'zmt-btn');
    loadBtn.addEventListener('click', () => this.callbacks.onRefreshTranslation());
    actions.append(startBtn, agentBtn, loadBtn);
    empty.appendChild(actions);
    this.contentEl.appendChild(empty);
  }

  public showAgentPromptReady(info: AgentPromptReadyInfo): void {
    this.agentTitle.textContent = info.copied ? '已复制 Agent 翻译提示词 ✓' : '提示词已生成，尚未复制';
    const parts = [`共 ${info.blockCount} 块（待译 ${info.pendingCount} 块）`];
    if (info.skippedCoverSummary) parts.push(info.skippedCoverSummary);
    parts.push('切回 Zotero 时会检测候选稿。未自动接收时，请确认写完后点击加载。');
    this.agentMetaEl.textContent = parts.join(' · ');
    this.agentSourceEl.textContent = info.sourcePath;
    this.agentSourceEl.title = info.sourcePath;
    this.agentOutputEl.textContent = info.outputPath;
    this.agentOutputEl.title = info.outputPath;
    this.agentCardEl.hidden = false;
  }

  public hideAgentPromptReady(): void {
    this.agentCardEl.hidden = true;
  }

  private setLogVisible(visible: boolean): void {
    this.logPanelEl.hidden = !visible;
    this.logToggleBtn.classList.toggle('zmt-btn-active', visible);
  }

  public setTitle(title: string, placeholder = false): void {
    // Loading may fail. Only replace a visible document's title with its body.
    if (placeholder && (this.displayedPath || this.previewing)) return;
    this.titleEl.textContent = title || 'Markdown 译文';
    this.titleEl.title = title || '';
  }

  public setMetaBadge(text: string, files?: PanelFiles): void {
    const label = (name: string, key?: string) => key ? `${name}（${key}）` : name;
    const details = [text];
    if (files) {
      details.push('PDF：' + label(files.pdfName, files.pdfKey));
      if (files.translationName) {
        details.push((this.previewing ? '候选稿：' : '正式译文：') + label(files.translationName, files.translationKey));
      }
    }
    this.badgeEl.textContent = text;
    this.badgeEl.title = details.join('\n');
    this.badgeEl.setAttribute('aria-label', details.join('，'));
    this.badgeEl.hidden = !text;
  }

  public setFollowState(enabled: boolean): void {
    this.followCheckbox.checked = enabled;
  }

  public startRun(configSummary: string): void {
    if (this.stepTimer) safeClearTimeout(this.stepTimer);
    this.retryAction = undefined;
    this.previewPosition = undefined;
    this.errorCardEl.hidden = true;
    this.lastErrorText = '';
    this.stepperWrapEl.hidden = false;
    this.cancelBtn.hidden = false;
    this.cancelBtn.disabled = false;
    this.retranslateBtn.disabled = true;
    this.setLogVisible(true);

    this.activeStage = 'prepare';
    this.updateStepperVisual('prepare', false);
    this.progressBarEl.classList.add('is-indeterminate');
    this.progressBarEl.style.width = '35%';
    this.progressTextEl.textContent = '正在准备翻译任务...';

    this.appendLog('info', `开始翻译：${configSummary}`);
  }

  private updateStepperVisual(stage: StepStage, isError: boolean): void {
    const activeIdx = stage === 'done' ? STEP_ORDER.length : STEP_ORDER.indexOf(stage);
    STEP_ORDER.forEach((key, idx) => {
      const el = this.stepEls.get(key);
      if (!el) return;
      el.classList.remove('is-active', 'is-done', 'is-error');
      const dot = el.querySelector('.zmt-step-dot');
      if (stage === 'done' || idx < activeIdx) {
        el.classList.add('is-done');
        if (dot) dot.textContent = '✓';
      } else if (idx === activeIdx) {
        if (isError) {
          el.classList.add('is-error');
          if (dot) dot.textContent = '!';
        } else {
          el.classList.add('is-active');
          if (dot) dot.textContent = String(idx + 1);
        }
      } else {
        if (dot) dot.textContent = String(idx + 1);
      }
    });
  }

  public setStep(stage: StepStage, message: string, current?: number, total?: number, ephemeral = false): void {
    this.stepperWrapEl.hidden = false;
    this.activeStage = stage;
    this.updateStepperVisual(stage, false);
    this.progressTextEl.textContent = message;

    if (typeof current === 'number' && typeof total === 'number' && total > 0) {
      const pct = Math.max(4, Math.min(100, Math.round((current / total) * 100)));
      this.progressBarEl.classList.remove('is-indeterminate');
      this.progressBarEl.style.width = `${pct}%`;
    } else if (stage === 'done') {
      this.progressBarEl.classList.remove('is-indeterminate');
      this.progressBarEl.style.width = '100%';
    } else {
      this.progressBarEl.classList.add('is-indeterminate');
    }

    if (!ephemeral) {
      this.appendLog('info', message);
    }
  }

  public finishRun(noticeMessage?: string): void {
    this.activeStage = 'done';
    this.updateStepperVisual('done', false);
    this.progressBarEl.classList.remove('is-indeterminate');
    this.progressBarEl.style.width = '100%';
    this.cancelBtn.hidden = true;
    this.retranslateBtn.disabled = false;
    if (noticeMessage) {
      this.progressTextEl.textContent = noticeMessage;
      this.appendLog('info', noticeMessage);
      this.showNotice(noticeMessage);
    }
    // Keep stepper briefly visible so user sees 4 green checkmarks, then collapse cleanly
    if (this.stepTimer) safeClearTimeout(this.stepTimer);
    this.stepTimer = safeSetTimeout(() => {
      if (this.activeStage === 'done') {
        this.stepperWrapEl.hidden = true;
      }
    }, 3500);
  }

  public cancelRun(message = '已取消翻译'): void {
    this.cancelBtn.hidden = true;
    this.retranslateBtn.disabled = false;
    this.progressBarEl.classList.remove('is-indeterminate');
    if (this.previewing) message += '。当前为未保存的只读预览。';
    this.progressTextEl.textContent = message;
    this.appendLog('warn', message);
    this.showNotice(message);
  }

  public showError(stageLabel: string, message: string, detail?: string, retry?: { label: string; run: () => void }): void {
    message = safeDiagnostic(message);
    detail = detail ? safeDiagnostic(detail) : undefined;
    this.retryAction = retry?.run;
    this.retryBtn.hidden = !retry;
    this.retryBtn.textContent = retry?.label ?? '重试';
    this.retranslateBtn.disabled = false;
    this.cancelBtn.hidden = true;
    this.progressBarEl.classList.remove('is-indeterminate');
    this.updateStepperVisual(this.activeStage, true);
    this.setLogVisible(true);

    const title = stageLabel ? `失败于「${stageLabel}」` : '翻译失败';
    this.errorTitleEl.textContent = title;
    this.errorMsgEl.textContent = message;

    const fullReport = [
      `[${formatTimeNow()}] ${title}`,
      message,
      detail ? `\n--- Detail ---\n${detail}` : '',
      this.logEntries.length > 0 ? `\n--- Recent Logs ---\n${this.logEntries.slice(-20).join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    this.lastErrorText = safeDiagnostic(fullReport);

    if (detail) {
      this.errorDetailEl.textContent = detail;
      this.errorDetailWrapEl.hidden = false;
    } else {
      this.errorDetailWrapEl.hidden = true;
    }

    this.errorCardEl.hidden = false;
    this.appendLog('error', `${title}：${message}`);
  }

  private copyErrorToClipboard(): void {
    const text = this.lastErrorText || this.errorMsgEl.textContent || '';
    if (!text) return;
    const done = () => {
      if (this.destroyed) return;
      this.copyErrorBtn.textContent = '已复制 ✓';
      if (this.errorCopyTimer) safeClearTimeout(this.errorCopyTimer);
      this.errorCopyTimer = safeSetTimeout(() => {
        this.copyErrorBtn.textContent = '复制报错';
      }, 1800);
    };
    this.writeClipboardText(text, done);
  }

  private fallbackCopy(text: string, onDone: () => void): void {
    try {
      const ta = this.ownerDoc.createElementNS(HTML_NS, 'textarea') as HTMLTextAreaElement;
      ta.value = text;
      ta.style.cssText = 'position: fixed; left: -9999px; top: 0;';
      this.ownerDoc.documentElement.appendChild(ta);
      ta.select();
      this.ownerDoc.execCommand?.('copy');
      ta.remove();
      onDone();
    } catch {
      // ignore
    }
  }

  public appendLog(level: 'info' | 'warn' | 'error', message: string): void {
    message = safeDiagnostic(message);
    const ts = formatTimeNow();
    const formatted = `[${ts}] [${level.toUpperCase()}] ${message}`;
    this.logEntries.push(formatted);
    if (this.logEntries.length > 200) {
      this.logEntries.shift();
      this.logLinesEl.firstChild?.remove();
    }

    const line = this.el('div', `zmt-log-line is-${level}`);
    const tsSpan = this.el('span', 'zmt-log-ts', `[${ts}]`);
    line.append(tsSpan, message);
    this.logLinesEl.appendChild(line);
    this.logLinesEl.scrollTop = this.logLinesEl.scrollHeight;
  }

  public showNotice(message: string, options?: NoticeOptions): void {
    if (this.destroyed) return;
    message = safeDiagnostic(message);
    this.noticeEl.textContent = '';
    this.noticeEl.classList.remove('is-warn', 'is-error');
    if (options?.tone === 'warn') this.noticeEl.classList.add('is-warn');
    else if (options?.tone === 'error') this.noticeEl.classList.add('is-error');

    const textSpan = this.el('span', 'zmt-notice-text', message);
    this.noticeEl.appendChild(textSpan);

    if (options?.actionLabel && options.onAction) {
      const actionBtn = this.btn(options.actionLabel, 'zmt-notice-action');
      const onAction = options.onAction;
      actionBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.noticeEl.hidden = true;
        if (this.noticeTimer) {
          safeClearTimeout(this.noticeTimer);
          this.noticeTimer = null;
        }
        onAction();
      });
      this.noticeEl.appendChild(actionBtn);
    }

    this.noticeEl.hidden = false;
    if (this.noticeTimer) safeClearTimeout(this.noticeTimer);
    const ms = options?.durationMs ?? (options?.actionLabel ? 12000 : 5000);
    this.noticeTimer = safeSetTimeout(() => {
      this.noticeEl.hidden = true;
    }, ms);
  }

  private readingPosition(): ReadingPosition | undefined {
    const top = this.contentEl.getBoundingClientRect?.().top ?? 0;
    for (const node of Array.from(this.contentEl.querySelectorAll<HTMLElement>('.zmt-block'))) {
      const rect = node.getBoundingClientRect?.();
      if (rect && rect.bottom > top && node.dataset.blockId) {
        return { id: node.dataset.blockId, offset: rect.top - top, scroll: this.contentEl.scrollTop };
      }
    }
    return undefined;
  }

  private restoreReadingPosition(position: ReadingPosition): void {
    const node = this.findBlockArticle(position.id);
    const content = this.contentEl;
    if (node) {
      content.scrollTop += node.getBoundingClientRect().top - content.getBoundingClientRect().top - position.offset;
    } else {
      content.scrollTop = Math.max(0, Math.min(position.scroll, content.scrollHeight - content.clientHeight));
    }
  }

  public showDocument(doc: ZmtDocument, info?: PanelDocumentInfo): void {
    const same = info?.filePath && this.displayedPath === info.filePath;
    // A temporary preview may reuse block IDs for completely different text.
    const position = same ? (this.previewing ? this.previewPosition : this.readingPosition()) : undefined;
    this.previewPosition = undefined;
    this.previewing = false;
    this.displayedPath = info?.filePath ?? '';
    this.retryAction = undefined;
    if (info?.title || doc.meta.title || doc.meta.sourceFile) {
      this.setTitle(info?.title || doc.meta.title || doc.meta.sourceFile || 'Markdown 译文');
    }
    const badgeParts: string[] = [`${doc.blocks.length} 段`];
    if (info?.filePath) badgeParts.unshift('正式译文');
    if (doc.meta.parser) badgeParts.push(doc.meta.parser);
    this.setMetaBadge(badgeParts.join(' · '), info?.files);
    this.errorCardEl.hidden = true;
    this.openFileBtn.disabled = !info?.filePath;
    try {
      this.renderBlocks(doc.blocks, false, !same);
      if (position) this.restoreReadingPosition(position);
      else if (!same) this.contentEl.scrollTop = 0;
    } catch {
      this.navigation.reset();
      // The attachment is already available. A broken view must not suggest retranslation.
      this.tocListEl.textContent = '';
      this.contentEl.replaceChildren(this.el('div', 'zmt-block-plain', doc.blocks.map((b) => b.translated).join('\n\n')));
      this.appendLog('warn', '译文已加载，排版失败，暂以纯文本显示。可打开 Markdown 文件查看。');
    }
  }

  public showPartialBlocks(blocks: TranslatedBlock[], title?: string, files?: PanelFiles): void {
    if (!this.previewing) this.previewPosition = this.readingPosition();
    // An unsuccessful preview can leave the previous body in place.
    this.renderBlocks(blocks, true);
    this.previewing = true;
    if (title) this.setTitle(title);
    this.openFileBtn.disabled = true;
    const kind = files?.translationName ? '候选稿' : '临时预览';
    this.setMetaBadge(`${kind}（只读） · ${blocks.length} 段`, files);
  }

  private isContentVisible(): boolean {
    if (!this.hostEl.isConnected) return false;
    if (typeof this.hostEl.getBoundingClientRect === 'function') {
      const rect = this.hostEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
    }
    return true;
  }

  private hasEditableOrExternalFocus(eventTarget?: EventTarget | null): boolean {
    const shadowActive = (this.shadow as ShadowRoot & { activeElement?: Element | null }).activeElement ?? null;
    if (shadowActive && !this.contentEl.contains(shadowActive) && shadowActive !== this.contentEl) {
      return true;
    }
    const docActive = this.ownerDoc.activeElement;
    if (docActive && docActive !== this.hostEl && docActive !== this.ownerDoc.body && docActive !== this.ownerDoc.documentElement) {
      if (isEditableOrExternalElement(docActive)) return true;
    }
    if (eventTarget && (eventTarget as Node).nodeType === 1) {
      const el = eventTarget as Element;
      if (el !== this.hostEl && isEditableOrExternalElement(el)) return true;
    }
    return false;
  }

  private attachCopyShortcutHandlers(): void {
    const isMac = detectIsMac(this.ownerDoc);

    const resolveCopySelection = (eventTarget?: EventTarget | null): { text: string; mode: CopyMode } | null => {
      if (!this.isContentVisible()) return null;
      if (this.hasEditableOrExternalFocus(eventTarget)) return null;
      const range = getSelectionRangeInContent(this.shadow, this.ownerDoc, this.contentEl);
      if (!range) return null;
      const mode: CopyMode = this.callbacks.getCopyMode?.() ?? 'plain';
      const { plainText, markdown } = extractSelectionFormats(range, this.contentEl, this.blockSources);
      const text = mode === 'markdown' ? markdown : plainText;
      if (!text) return null;
      return { text, mode };
    };

    // Only an explicit shortcut or one of the two context-menu commands writes
    // the clipboard. A bare copy event must never initiate an asynchronous write.
    const handled = new WeakSet<KeyboardEvent>();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isTrusted === false || e.defaultPrevented || handled.has(e) || !isCopyShortcutEvent(e, isMac)) return;
      const res = resolveCopySelection(e.target);
      if (!res) return;
      handled.add(e);
      e.preventDefault();
      e.stopPropagation();
      const label = res.mode === 'markdown' ? '已复制 MD 格式' : '已复制文字格式';
      this.writeClipboardText(res.text, () => this.showNotice(`${label}（${res.text.length} 字符）`));
    };

    // Keep native menu copying in the host. Synthetic events must not substitute
    // selected text, show a success notice, or modify the system clipboard.
    const onCopyEvent = (e: ClipboardEvent) => {
      if (!e.isTrusted || e.defaultPrevented || !e.clipboardData) return;
      const res = resolveCopySelection(e.target);
      if (!res) return;
      try {
        e.clipboardData.setData('text/plain', res.text);
        e.preventDefault();
        e.stopPropagation();
      } catch { /* Fall back to the host's native copy command. */ }
    };

    this.shadow.addEventListener('keydown', onKeyDown as EventListener, true);
    this.ownerDoc.addEventListener('keydown', onKeyDown, true);
    this.shadow.addEventListener('copy', onCopyEvent as EventListener, true);
    this.contentEl.addEventListener('copy', onCopyEvent as EventListener, true);

    this.cleanupContextListeners.push(() => {
      this.shadow.removeEventListener('keydown', onKeyDown as EventListener, true);
      this.ownerDoc.removeEventListener('keydown', onKeyDown, true);
      this.shadow.removeEventListener('copy', onCopyEvent as EventListener, true);
      this.contentEl.removeEventListener('copy', onCopyEvent as EventListener, true);
    });
  }

  private getOwnLiLabelText(li: Element): string {
    const parts: string[] = [];
    for (const child of Array.from(li.childNodes)) {
      if (child.nodeType === 1) {
        const t = ((child as Element).tagName || '').toLowerCase();
        if (t === 'ul' || t === 'ol') break;
      }
      parts.push(child.textContent ?? '');
    }
    return parts.join('').replace(/\s+/g, ' ').trim();
  }

  private collectTocListItems(article: Element): Array<{ li: Element; text: string; depth: number }> {
    const items: Array<{ li: Element; text: string; depth: number }> = [];
    const walk = (node: Element, depth: number) => {
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType !== 1) continue;
        const el = child as Element;
        const tag = (el.tagName || '').toLowerCase();
        if (tag === 'ul' || tag === 'ol') {
          walk(el, depth + 1);
        } else if (tag === 'li') {
          const text = this.getOwnLiLabelText(el);
          if (text) items.push({ li: el, text, depth: Math.max(0, depth - 1) });
          walk(el, depth);
        }
      }
    };
    walk(article, 0);
    return items;
  }

  private wrapTocLiWithJumpLink(li: Element, targetBlockId: string, targetTitle: string): void {
    if (li.querySelector(':scope > .zmt-toc-entry-link')) return;
    const nodesToWrap: Node[] = [];
    for (const child of Array.from(li.childNodes)) {
      if (child.nodeType === 1) {
        const t = ((child as Element).tagName || '').toLowerCase();
        if (t === 'ul' || t === 'ol') break;
      }
      nodesToWrap.push(child);
    }
    if (nodesToWrap.length === 0) return;

    const linkSpan = this.el('span', 'zmt-toc-entry-link');
    linkSpan.setAttribute('role', 'link');
    linkSpan.setAttribute('tabindex', '0');
    linkSpan.setAttribute('data-zmt-toc-target-block', targetBlockId);
    linkSpan.title = `跳转到正文章节：${targetTitle}`;

    const firstNode = nodesToWrap[0];
    li.insertBefore(linkSpan, firstNode);
    for (const n of nodesToWrap) {
      linkSpan.appendChild(n);
    }

    const triggerJump = (e: Event) => {
      // Allow users to drag-select text inside TOC entries without triggering a jump
      const activeRange = getSelectionRangeInContent(this.shadow, this.ownerDoc, this.contentEl);
      if (activeRange && !activeRange.collapsed) return;
      e.preventDefault();
      e.stopPropagation();
      this.highlightBlock(targetBlockId);
    };

    linkSpan.addEventListener('click', triggerJump);
    linkSpan.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        triggerJump(e);
      }
    });
  }

  private renderBlocks(blocks: TranslatedBlock[], isPartial: boolean, newFile = false): void {
    if (!this.contextMenuEl.hidden) this.hideContextMenu();
    if (newFile) this.navigation.reset();
    if (blocks.length === 0) {
      if (!isPartial) {
        this.currentBlocks = [];
        this.tocListEl.textContent = '';
        this.renderEmptyState();
        this.navigation.endPreview();
      }
      return;
    }
    if (isPartial) this.navigation.beginPreview();

    const prevScroll = this.contentEl.scrollTop;
    this.blockSources.clear();
    this.currentBlocks = blocks.slice();
    const frag = this.ownerDoc.createDocumentFragment();
    const tocFrag = this.ownerDoc.createDocumentFragment();
    const tocIndices = detectTocBlockIndices(blocks);
    const tocArticles: Element[] = [];
    let lastTocIdx = -1;
    let headingCount = 0;
    let plainCount = 0;

    for (let bi = 0; bi < blocks.length; bi++) {
      const block = blocks[bi];
      const isTocBlock = tocIndices.has(bi);
      if (isTocBlock && bi > lastTocIdx) lastTocIdx = bi;
      const article = this.el(
        'article',
        `zmt-block zmt-block-${block.type}${isTocBlock ? ' zmt-block-toc' : ''}`
      );
      article.dataset.blockId = block.id;
      article.dataset.blockType = block.type;
      article.dataset.page = String(block.page);

      const text = (block.translated || '').trim();
      if (!text) {
        if (isPartial) {
          article.classList.add('zmt-block-pending');
          article.textContent = '翻译中...';
        } else {
          continue;
        }
      } else {
        const mdSource =
          block.type === 'heading' && block.level && !/^#{1,6}\s/.test(text)
            ? `${'#'.repeat(Math.min(Math.max(block.level, 1), 6))} ${text}`
            : text;
        this.blockSources.set(block.id, mdSource);
        if (!this.blockRenderer.render(article, mdSource)) plainCount++;
        if (isTocBlock) tocArticles.push(article);
      }

      const pagePill = this.createPagePill(article, block);
      article.appendChild(pagePill);
      const busyInfo = this.blockBusyState.get(block.id);
      if (busyInfo) {
        this.applyBusyChip(article, busyInfo.label, busyInfo.onCancel);
      }
      frag.appendChild(article);

      if (block.type === 'heading' && text) {
        headingCount++;
        const cleanHeading = text.replace(/^#{1,6}\s+/, '').trim();
        const itemBtn = this.btn(cleanHeading, 'zmt-toc-item', cleanHeading);
        itemBtn.dataset.tocBlockId = block.id;
        const indent = Math.max(0, (block.level ?? 2) - 1) * 10;
        itemBtn.style.paddingLeft = `${6 + indent}px`;
        itemBtn.addEventListener('click', () => {
          this.highlightBlock(block.id);
          this.callbacks.onJumpToBlock({
            blockId: block.id,
            page: block.page,
            bbox: block.bbox,
            src: block.src,
          });
        });
        tocFrag.appendChild(itemBtn);
      }
    }

    // Wire in-document TOC entries to scroll/highlight right-side body headings (never PDF jump)
    if (tocArticles.length > 0 && lastTocIdx >= 0) {
      this.wireTocArticles(tocArticles, blocks, lastTocIdx);
    }

    this.contentEl.textContent = '';
    this.contentEl.appendChild(frag);
    if (!isPartial && plainCount) {
      this.appendLog('warn', `${plainCount} 个段落无法排版，已按纯文本显示。Markdown 附件保留完整译文。`);
    }
    if (isPartial && prevScroll > 0) {
      this.contentEl.scrollTop = prevScroll;
    }

    this.tocListEl.textContent = '';
    if (headingCount > 0) {
      this.tocListEl.appendChild(tocFrag);
    } else {
      const none = this.el('div', '', '暂无标题目录');
      none.style.cssText = 'font-size: 12px; color: var(--zmt-muted); padding: 4px 6px;';
      this.tocListEl.appendChild(none);
    }

    if (isPartial) this.navigation.refresh();
    else this.navigation.endPreview();
  }

  private createPagePill(article: HTMLElement, block: TranslatedBlock): HTMLButtonElement {
    const pagePill = this.btn(`P.${block.page + 1}`, 'zmt-page-pill', `定位到原 PDF 第 ${block.page + 1} 页对应段落`);
    pagePill.addEventListener('click', (e) => {
      e.stopPropagation();
      article.classList.remove('zmt-block-jump-pulse');
      void article.offsetWidth;
      article.classList.add('zmt-block-jump-pulse');
      this.callbacks.onJumpToBlock({
        blockId: block.id,
        page: block.page,
        bbox: block.bbox,
        src: block.src,
      });
    });
    return pagePill;
  }

  private wireTocArticles(tocArticles: Element[], blocks: TranslatedBlock[], lastTocIdx: number): void {
    const candidates = buildHeadingCandidates(blocks, lastTocIdx + 1);
    if (candidates.length === 0) return;
    const allItems = tocArticles.flatMap((art) => this.collectTocListItems(art));
    const targets = matchTocEntriesToHeadings(
      allItems.map((it) => ({ text: it.text, depth: it.depth })),
      candidates
    );
    const titleById = new Map(candidates.map((c) => [c.blockId, c.rawText]));
    for (let i = 0; i < allItems.length; i++) {
      const targetId = targets[i];
      if (!targetId) continue;
      this.wrapTocLiWithJumpLink(allItems[i].li, targetId, titleById.get(targetId) || allItems[i].text);
    }
  }

  private findBlockArticle(blockId: string): HTMLElement | null {
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(blockId)
      : blockId.replace(/"/g, '\\"');
    return this.contentEl.querySelector(`[data-block-id="${escaped}"]`) as HTMLElement | null;
  }

  private applyBusyChip(article: HTMLElement, label: string, onCancel?: () => void): void {
    article.classList.add('zmt-block-busy');
    let chip = article.querySelector('.zmt-block-status') as HTMLElement | null;
    if (!chip) {
      chip = this.el('div', 'zmt-block-status');
      article.appendChild(chip);
    }
    chip.textContent = '';
    const dot = this.el('span', 'zmt-block-status-dot');
    const txt = this.el('span', 'zmt-block-status-text', label);
    chip.append(dot, txt);
    if (onCancel) {
      const cancel = this.btn('取消', 'zmt-block-status-cancel', '取消该段操作');
      cancel.addEventListener('click', (e) => {
        e.stopPropagation();
        onCancel();
      });
      chip.appendChild(cancel);
    }
  }

  public setBlockBusy(blockId: string, label: string | null, onCancel?: () => void): void {
    if (label) {
      this.blockBusyState.set(blockId, { label, onCancel });
    } else {
      this.blockBusyState.delete(blockId);
    }
    const article = this.findBlockArticle(blockId);
    if (!article) return;
    if (label) {
      this.applyBusyChip(article, label, onCancel);
    } else {
      article.classList.remove('zmt-block-busy');
      article.querySelector('.zmt-block-status')?.remove();
    }
  }

  public updateBlock(block: TranslatedBlock, options?: { flash?: boolean }): boolean {
    const article = this.findBlockArticle(block.id);
    if (!article) return false;

    const position = this.readingPosition();
    const prevScrollTop = this.contentEl.scrollTop;
    const containerTop =
      typeof this.contentEl.getBoundingClientRect === 'function'
        ? this.contentEl.getBoundingClientRect().top
        : 0;
    const prevTopOffset =
      typeof article.getBoundingClientRect === 'function'
        ? article.getBoundingClientRect().top - containerTop
        : 0;

    const text = (block.translated || '').trim();
    const mdSource =
      block.type === 'heading' && block.level && !/^#{1,6}\s/.test(text)
        ? `${'#'.repeat(Math.min(Math.max(block.level, 1), 6))} ${text}`
        : text;
    this.blockSources.set(block.id, mdSource);

    const blockIdx = this.currentBlocks.findIndex((b) => b.id === block.id);
    if (blockIdx >= 0) {
      this.currentBlocks[blockIdx] = block;
    }

    article.dataset.blockType = block.type;
    article.dataset.page = String(block.page);
    article.classList.remove('zmt-block-plain', 'zmt-block-pending');
    this.blockRenderer.render(article, mdSource);
    article.appendChild(this.createPagePill(article, block));

    const busyInfo = this.blockBusyState.get(block.id);
    if (busyInfo) {
      this.applyBusyChip(article, busyInfo.label, busyInfo.onCancel);
    } else {
      article.classList.remove('zmt-block-busy');
    }

    // Sync sidebar TOC item if heading text changed
    if (block.type === 'heading' && text) {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(block.id)
        : block.id.replace(/"/g, '\\"');
      const tocItem = this.tocListEl.querySelector(`[data-toc-block-id="${escaped}"]`) as HTMLElement | null;
      if (tocItem) {
        const cleanHeading = text.replace(/^#{1,6}\s+/, '').trim();
        tocItem.textContent = cleanHeading;
        tocItem.title = cleanHeading;
      }
    }

    // Re-wire in-document TOC links if this block is a TOC block
    const tocIndices = detectTocBlockIndices(this.currentBlocks);
    if (blockIdx >= 0 && tocIndices.has(blockIdx)) {
      const lastTocIdx = Math.max(...Array.from(tocIndices));
      const tocArticles: Element[] = [];
      for (const idx of tocIndices) {
        const b = this.currentBlocks[idx];
        const el = b ? this.findBlockArticle(b.id) : null;
        if (el) tocArticles.push(el);
      }
      if (tocArticles.length > 0) {
        this.wireTocArticles(tocArticles, this.currentBlocks, lastTocIdx);
      }
    }

    this.navigation.refresh(article);
    // Compensate scroll position when edited block sits above the viewport edge
    if (typeof article.getBoundingClientRect === 'function') {
      const newTopOffset = article.getBoundingClientRect().top - containerTop;
      if (prevTopOffset < 0 && Math.abs(newTopOffset - prevTopOffset) > 1) {
        this.contentEl.scrollTop = Math.max(0, prevScrollTop + (newTopOffset - prevTopOffset));
      } else {
        this.contentEl.scrollTop = prevScrollTop;
      }
    } else {
      this.contentEl.scrollTop = prevScrollTop;
    }

    if (position && position.id !== block.id) {
      const visible = this.findBlockArticle(position.id);
      if (visible) this.contentEl.scrollTop += visible.getBoundingClientRect().top - containerTop - position.offset;
    }

    if (options?.flash !== false) {
      article.classList.remove('zmt-block-updated-flash');
      void article.offsetWidth;
      article.classList.add('zmt-block-updated-flash');
    }
    return true;
  }

  public highlightBlock(blockId: string): void {
    const target = this.findBlockArticle(blockId);
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.classList.remove('zmt-highlight-flash');
    void target.offsetWidth;
    target.classList.add('zmt-highlight-flash');
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.navigation.destroy();
    if (this.stepTimer) safeClearTimeout(this.stepTimer);
    if (this.errorCopyTimer) safeClearTimeout(this.errorCopyTimer);
    this.retryAction = undefined;
    if (this.noticeTimer) {
      safeClearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
    this.hideContextMenu();
    for (const cleanup of this.cleanupContextListeners) {
      cleanup();
    }
    this.cleanupContextListeners.length = 0;
    this.blockSources.clear();
    this.blockBusyState.clear();
    this.currentBlocks = [];
    this.hostEl.textContent = '';
  }
}
