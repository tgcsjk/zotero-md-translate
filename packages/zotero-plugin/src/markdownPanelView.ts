import katex from 'katex';
import MarkdownIt from 'markdown-it';
import type { TranslatedBlock, ZmtDocument } from '@zmt/core';
import { KATEX_FONTFACE_CSS, KATEX_RULES_CSS, PANEL_CSS } from './generatedStyles';
import { safeClearTimeout, safeSetTimeout } from './runtimeCompat';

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

export interface PanelViewCallbacks {
  onRetranslate(refreshParse?: boolean): void;
  onStartTranslate(): void;
  onCancel(): void;
  onOpenFile(): void;
  onOpenSettings(): void;
  onClose(): void;
  onToggleFollow(enabled: boolean): void;
  onJumpToPage(pageIndex: number): void;
}

function installKatexPlugin(md: MarkdownIt): void {
  const renderMath = (tex: string, displayMode: boolean): string => {
    try {
      return katex.renderToString(tex, {
        displayMode,
        throwOnError: false,
        strict: false,
        trust: false,
      });
    } catch {
      const escaped = md.utils.escapeHtml(tex);
      return displayMode
        ? `<div class="zmt-math-block zmt-math-error">${escaped}</div>`
        : `<span class="zmt-math-error">${escaped}</span>`;
    }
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

  md.renderer.rules.zmt_math_block = (tokens, idx) =>
    `<div class="zmt-math-block">${renderMath(tokens[idx].content, true)}</div>\n`;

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

  md.renderer.rules.zmt_math_inline = (tokens, idx) => renderMath(tokens[idx].content, false);
  md.renderer.rules.zmt_math_inline_display = (tokens, idx) =>
    `<div class="zmt-math-block">${renderMath(tokens[idx].content, true)}</div>`;
}

const sharedMd = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: false,
  typographer: false,
});
installKatexPlugin(sharedMd);

/** Zotero's main document is XHTML. Parse generated HTML in an inert HTML
 * template so void elements, MathML and SVG use the correct parser and namespaces. */
export class MarkdownBlockRenderer {
  private template?: HTMLTemplateElement;

  public render(article: HTMLElement, markdown: string): boolean {
    try {
      const doc = article.ownerDocument;
      this.template ??= doc.implementation.createHTMLDocument('').createElement('template');
      this.template.innerHTML = sharedMd.render(markdown);
      article.replaceChildren(doc.importNode(this.template.content, true));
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
  private readonly ownerDoc: Document;
  private readonly shadow: ShadowRoot;
  private readonly callbacks: PanelViewCallbacks;

  private readonly rootEl: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly badgeEl: HTMLElement;
  private readonly followCheckbox: HTMLInputElement;
  private readonly searchInput: HTMLInputElement;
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
  private readonly logPanelEl: HTMLElement;
  private readonly logLinesEl: HTMLElement;

  private readonly tocEl: HTMLElement;
  private readonly tocListEl: HTMLElement;
  private readonly contentEl: HTMLElement;
  private readonly blockRenderer = new MarkdownBlockRenderer();

  private noticeTimer: unknown = null;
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

    this.searchInput = this.ownerDoc.createElementNS(HTML_NS, 'input') as HTMLInputElement;
    this.searchInput.type = 'search';
    this.searchInput.className = 'zmt-search';
    this.searchInput.placeholder = '搜索译文...';

    const spacer = this.el('div', 'zmt-spacer');
    this.logToggleBtn = this.btn('日志', 'zmt-btn', '显示/隐藏翻译进度日志');
    this.retranslateBtn = this.btn('翻译 / 重译', 'zmt-btn', '优先复用 MinerU 解析缓存并重译，覆盖 .zh.md。按住 Shift 点击可强制重新解析');
    this.openFileBtn = this.btn('打开文件', 'zmt-btn', '用系统编辑器打开 .zh.md');
    const settingsBtn = this.btn('设置', 'zmt-btn', '打开插件设置');
    const closeBtn = this.btn('✕', 'zmt-btn zmt-btn-close', '关闭分屏');

    toolbar.append(
      tocBtn,
      followLabel,
      this.searchInput,
      spacer,
      this.logToggleBtn,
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
    const retryBtn = this.btn('重试', 'zmt-btn zmt-btn-sm zmt-btn-primary', '重新尝试翻译');
    const errSettingsBtn = this.btn('打开设置', 'zmt-btn zmt-btn-sm', '检查 API Key 与配置');
    errActions.append(this.copyErrorBtn, retryBtn, errSettingsBtn);
    this.errorCardEl.append(errHeader, this.errorMsgEl, this.errorDetailWrapEl, errActions);
    header.appendChild(this.errorCardEl);

    // Info Notice
    this.noticeEl = this.el('div', 'zmt-notice');
    this.noticeEl.hidden = true;
    header.appendChild(this.noticeEl);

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
    this.renderEmptyState();

    body.append(this.tocEl, this.contentEl);
    this.rootEl.appendChild(body);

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
    this.retranslateBtn.addEventListener('click', (event) => this.callbacks.onRetranslate(event.shiftKey));
    this.openFileBtn.addEventListener('click', () => this.callbacks.onOpenFile());
    settingsBtn.addEventListener('click', () => this.callbacks.onOpenSettings());
    closeBtn.addEventListener('click', () => this.callbacks.onClose());
    this.cancelBtn.addEventListener('click', () => this.callbacks.onCancel());
    errCloseBtn.addEventListener('click', () => {
      this.errorCardEl.hidden = true;
    });
    retryBtn.addEventListener('click', (event) => this.callbacks.onRetranslate(event.shiftKey));
    errSettingsBtn.addEventListener('click', () => this.callbacks.onOpenSettings());
    this.copyErrorBtn.addEventListener('click', () => this.copyErrorToClipboard());
    this.followCheckbox.addEventListener('change', () => {
      this.callbacks.onToggleFollow(this.followCheckbox.checked);
    });
    this.searchInput.addEventListener('input', () => {
      this.applySearch(this.searchInput.value.trim());
    });

    this.syncDarkThemeHint();
  }

  private syncDarkThemeHint(): void {
    try {
      const rootAttr = this.ownerDoc.documentElement.getAttribute('data-theme');
      const win = this.ownerDoc.defaultView;
      const prefersDark = Boolean(win?.matchMedia?.('(prefers-color-scheme: dark)').matches);
      if (rootAttr === 'dark' || prefersDark) {
        this.rootEl.classList.add('zmt-dark');
      }
    } catch {
      // ignore
    }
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

  private renderEmptyState(): void {
    this.contentEl.textContent = '';
    const empty = this.el('div', 'zmt-empty');
    empty.appendChild(this.el('p', '', '准备就绪：点击下方按钮开始生成本篇文献的 Markdown 译文。'));
    const sub = this.el('p', 'zmt-empty-sub');
    sub.append('译文将以单文件 ');
    sub.appendChild(this.el('code', '', '.zh.md'));
    sub.append(' 附件保存在当前文献条目下，并支持 PDF 划词双向定位。');
    empty.appendChild(sub);
    const startBtn = this.btn('立即翻译本篇', 'zmt-btn zmt-btn-primary');
    startBtn.addEventListener('click', () => this.callbacks.onStartTranslate());
    empty.appendChild(startBtn);
    this.contentEl.appendChild(empty);
  }

  private setLogVisible(visible: boolean): void {
    this.logPanelEl.hidden = !visible;
    this.logToggleBtn.classList.toggle('zmt-btn-active', visible);
  }

  public setTitle(title: string): void {
    this.titleEl.textContent = title || 'Markdown 译文';
    this.titleEl.title = title || '';
  }

  public setMetaBadge(text: string): void {
    this.badgeEl.textContent = text;
    this.badgeEl.hidden = !text;
  }

  public setFollowState(enabled: boolean): void {
    this.followCheckbox.checked = enabled;
  }

  public startRun(configSummary: string): void {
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

  public setStep(stage: StepStage, message: string, current?: number, total?: number): void {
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

    this.appendLog('info', message);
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
    safeSetTimeout(() => {
      if (this.activeStage === 'done') {
        this.stepperWrapEl.hidden = true;
      }
    }, 3500);
  }

  public cancelRun(message = '已取消翻译'): void {
    this.cancelBtn.hidden = true;
    this.retranslateBtn.disabled = false;
    this.progressBarEl.classList.remove('is-indeterminate');
    this.progressTextEl.textContent = message;
    this.appendLog('warn', message);
    this.showNotice(message);
  }

  public showError(stageLabel: string, message: string, detail?: string): void {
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
    this.lastErrorText = fullReport;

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
      this.copyErrorBtn.textContent = '已复制 ✓';
      safeSetTimeout(() => {
        this.copyErrorBtn.textContent = '复制报错';
      }, 1800);
    };
    const nav = this.ownerDoc.defaultView?.navigator;
    if (nav?.clipboard?.writeText) {
      nav.clipboard
        .writeText(text)
        .then(done)
        .catch(() => this.fallbackCopy(text, done));
    } else {
      this.fallbackCopy(text, done);
    }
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

  public showNotice(message: string): void {
    this.noticeEl.textContent = message;
    this.noticeEl.hidden = false;
    if (this.noticeTimer) safeClearTimeout(this.noticeTimer);
    this.noticeTimer = safeSetTimeout(() => {
      this.noticeEl.hidden = true;
    }, 5000);
  }

  public showDocument(doc: ZmtDocument, info?: { title?: string; filePath?: string }): void {
    if (info?.title || doc.meta.title || doc.meta.sourceFile) {
      this.setTitle(info?.title || doc.meta.title || doc.meta.sourceFile || 'Markdown 译文');
    }
    const badgeParts: string[] = [`${doc.blocks.length} 段`];
    if (doc.meta.parser) badgeParts.push(doc.meta.parser);
    this.setMetaBadge(badgeParts.join(' · '));
    this.errorCardEl.hidden = true;
    this.openFileBtn.disabled = !info?.filePath;
    try {
      this.renderBlocks(doc.blocks, false);
    } catch {
      // The attachment is already available. A broken view must not suggest retranslation.
      this.tocListEl.textContent = '';
      this.contentEl.replaceChildren(this.el('div', 'zmt-block-plain', doc.blocks.map((b) => b.translated).join('\n\n')));
      this.appendLog('warn', '译文已加载，排版失败，暂以纯文本显示。可打开 Markdown 文件查看。');
    }
  }

  public showPartialBlocks(blocks: TranslatedBlock[], title?: string): void {
    if (title) this.setTitle(title);
    this.renderBlocks(blocks, true);
  }

  private renderBlocks(blocks: TranslatedBlock[], isPartial: boolean): void {
    if (blocks.length === 0) {
      if (!isPartial) this.renderEmptyState();
      return;
    }

    const prevScroll = this.contentEl.scrollTop;
    const frag = this.ownerDoc.createDocumentFragment();
    const tocFrag = this.ownerDoc.createDocumentFragment();
    let headingCount = 0;
    let plainCount = 0;

    for (const block of blocks) {
      const article = this.el('article', `zmt-block zmt-block-${block.type}`);
      article.dataset.blockId = block.id;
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
        if (!this.blockRenderer.render(article, mdSource)) plainCount++;
      }

      const pagePill = this.btn(`P.${block.page + 1}`, 'zmt-page-pill', `跳回原 PDF 第 ${block.page + 1} 页`);
      pagePill.addEventListener('click', (e) => {
        e.stopPropagation();
        this.callbacks.onJumpToPage(block.page);
      });
      article.appendChild(pagePill);
      frag.appendChild(article);

      if (block.type === 'heading' && text) {
        headingCount++;
        const cleanHeading = text.replace(/^#{1,6}\s+/, '').trim();
        const itemBtn = this.btn(cleanHeading, 'zmt-toc-item', cleanHeading);
        const indent = Math.max(0, (block.level ?? 2) - 1) * 10;
        itemBtn.style.paddingLeft = `${6 + indent}px`;
        itemBtn.addEventListener('click', () => {
          this.highlightBlock(block.id);
          this.callbacks.onJumpToPage(block.page);
        });
        tocFrag.appendChild(itemBtn);
      }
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

    const q = this.searchInput.value.trim();
    if (q) this.applySearch(q);
  }

  public highlightBlock(blockId: string): void {
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(blockId)
      : blockId.replace(/"/g, '\\"');
    const target = this.contentEl.querySelector(`[data-block-id="${escaped}"]`) as HTMLElement | null;
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.classList.remove('zmt-highlight-flash');
    void target.offsetWidth;
    target.classList.add('zmt-highlight-flash');
  }

  private applySearch(query: string): void {
    const q = query.toLowerCase();
    const els = this.contentEl.querySelectorAll('.zmt-block');
    let firstHit: HTMLElement | null = null;
    els.forEach((node) => {
      const htmlEl = node as HTMLElement;
      if (!q) {
        htmlEl.classList.remove('zmt-block-search-hit');
        return;
      }
      const hit = (htmlEl.textContent || '').toLowerCase().includes(q);
      htmlEl.classList.toggle('zmt-block-search-hit', hit);
      if (hit && !firstHit) firstHit = htmlEl;
    });
    if (firstHit) {
      (firstHit as HTMLElement).scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  public destroy(): void {
    if (this.noticeTimer) {
      safeClearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
    this.hostEl.textContent = '';
  }
}
