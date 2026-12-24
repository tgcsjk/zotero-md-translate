import {
  redactDiagnostic,
  inferProviderFromBaseUrl,
  isLlmProviderId,
  isReasoningEffort,
  type LlmProviderId,
  type ReasoningEffort,
} from '@zmt/core';

export const PREF_PREFIX = 'extensions.zotero.zmt.';

export type ParserProvider = 'mineru' | 'pdfjs';
export type MinerUDownloadMode = 'ask' | 'auto' | 'zotero';
export type CopyMode = 'plain' | 'markdown';

export const MIN_LLM_TIMEOUT_SEC = 15;
export const MAX_LLM_TIMEOUT_SEC = 1800;
export const DEFAULT_LLM_TIMEOUT_SEC = 120;

export interface LlmProviderProfile {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}

export type LlmProviderProfileMap = Partial<Record<LlmProviderId, LlmProviderProfile>>;

export interface PluginConfig {
  parserProvider: ParserProvider;
  mineruBaseUrl: string;
  mineruApiToken: string;
  mineruModelVersion: string;
  mineruDownloadMode: MinerUDownloadMode;
  cacheMinerU: boolean;
  llmProvider: LlmProviderId;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  reasoningEffort: ReasoningEffort;
  llmTimeoutSec: number;
  targetLang: string;
  translationMode: 'auto' | 'small';
  translationPrompt: string;
  agentPromptTemplate: string;
  filterNonContent: boolean;
  filterCoverPage: boolean;
  autoFollowSelection: boolean;
  copyMode: CopyMode;
  splitRatio: number;
  enableLocalApi: boolean;
  localApiToken: string;
}

export const PREF_DEFAULTS = {
  parserProvider: 'mineru',
  mineruBaseUrl: 'https://mineru.net',
  mineruApiToken: '',
  mineruModelVersion: 'vlm',
  mineruDownloadMode: 'ask',
  cacheMinerU: true,
  llmProvider: '',
  llmProviderProfiles: '{}',
  llmBaseUrl: 'https://api.openai.com/v1',
  llmApiKey: '',
  llmModel: 'gpt-4o-mini',
  reasoningEffort: 'minimal',
  llmTimeoutSec: String(DEFAULT_LLM_TIMEOUT_SEC),
  targetLang: 'zh-CN',
  translationMode: 'auto',
  translationPrompt: '',
  agentPromptTemplate: '',
  filterNonContent: true,
  filterCoverPage: true,
  autoFollowSelection: true,
  copyMode: 'plain',
  splitRatio: '0.46',
  enableLocalApi: true,
  localApiToken: '',
} as const;

export type PrefKey = keyof typeof PREF_DEFAULTS;

export function normalizeCopyMode(raw: unknown): CopyMode {
  return String(raw ?? '').trim().toLowerCase() === 'markdown' ? 'markdown' : 'plain';
}

export function clampTimeoutSec(raw: unknown): number {
  const num = Number(String(raw ?? '').trim());
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_LLM_TIMEOUT_SEC;
  return Math.min(MAX_LLM_TIMEOUT_SEC, Math.max(MIN_LLM_TIMEOUT_SEC, Math.round(num)));
}

export function resolveEffectiveProvider(savedProvider: unknown, baseUrl: string): LlmProviderId {
  if (isLlmProviderId(savedProvider)) return savedProvider;
  return inferProviderFromBaseUrl(baseUrl);
}

export function parseProviderProfiles(raw: unknown): LlmProviderProfileMap {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: LlmProviderProfileMap = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isLlmProviderId(key)) continue;
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      const profile: LlmProviderProfile = {};
      if (typeof entry.baseUrl === 'string') profile.baseUrl = entry.baseUrl;
      if (typeof entry.apiKey === 'string') profile.apiKey = entry.apiKey;
      if (typeof entry.model === 'string') profile.model = entry.model;
      out[key] = profile;
    }
    return out;
  } catch {
    return {};
  }
}

export function serializeProviderProfiles(profiles: LlmProviderProfileMap): string {
  const cleaned: LlmProviderProfileMap = {};
  for (const [key, value] of Object.entries(profiles)) {
    if (!isLlmProviderId(key) || !value) continue;
    cleaned[key] = {
      ...(typeof value.baseUrl === 'string' ? { baseUrl: value.baseUrl } : {}),
      ...(typeof value.apiKey === 'string' ? { apiKey: value.apiKey } : {}),
      ...(typeof value.model === 'string' ? { model: value.model } : {}),
    };
  }
  return JSON.stringify(cleaned);
}

export function getPref<T>(key: string, fallback: T): T {
  try {
    const val = Zotero.Prefs.get(PREF_PREFIX + key, true);
    if (val === undefined || val === null) return fallback;
    if (typeof val === 'string' && (val === 'undefined' || val === 'null')) {
      return fallback;
    }
    return val as T;
  } catch {
    return fallback;
  }
}

export function setPref(key: string, value: unknown): void {
  try {
    Zotero.Prefs.set(PREF_PREFIX + key, value, true);
    try {
      Services?.prefs?.savePrefFile?.(null);
    } catch {
      // Non-fatal: prefs are still updated in memory and flushed on exit
    }
  } catch (err) {
    Zotero.logError(new Error('无法保存插件设置，请检查 Zotero 权限。'));
  }
}

export function getProviderProfiles(): LlmProviderProfileMap {
  return parseProviderProfiles(getPref<string>('llmProviderProfiles', PREF_DEFAULTS.llmProviderProfiles));
}

export function saveProviderProfiles(profiles: LlmProviderProfileMap): void {
  setPref('llmProviderProfiles', serializeProviderProfiles(profiles));
}

export function safeDiagnostic(value: unknown): string {
  return redactDiagnostic(value, [
    getPref<string>('llmApiKey', ''), getPref<string>('mineruApiToken', ''), getPref<string>('localApiToken', ''),
    ...Object.values(getProviderProfiles()).map(p => p?.apiKey),
  ]);
}

export function getPluginConfig(): PluginConfig {
  const rawRatio = Number(getPref<string | number>('splitRatio', PREF_DEFAULTS.splitRatio));
  const splitRatio = Number.isFinite(rawRatio) ? Math.min(0.75, Math.max(0.22, rawRatio)) : 0.46;
  const provider = String(getPref<string>('parserProvider', PREF_DEFAULTS.parserProvider)).toLowerCase();
  const downloadMode = getPref<string>('mineruDownloadMode', PREF_DEFAULTS.mineruDownloadMode);
  const rawTargetLang = String(getPref<string>('targetLang', PREF_DEFAULTS.targetLang)).trim();
  const targetLang = !rawTargetLang || rawTargetLang.toLowerCase() === 'zh-cn' ? '简体中文' : rawTargetLang;
  const llmBaseUrl = String(getPref<string>('llmBaseUrl', PREF_DEFAULTS.llmBaseUrl)).trim();
  const rawLlmProvider = getPref<string>('llmProvider', PREF_DEFAULTS.llmProvider);
  const llmProvider = resolveEffectiveProvider(rawLlmProvider, llmBaseUrl);
  const rawReasoning = getPref<string>('reasoningEffort', PREF_DEFAULTS.reasoningEffort);
  const reasoningEffort: ReasoningEffort = isReasoningEffort(rawReasoning) ? rawReasoning : 'minimal';
  const llmTimeoutSec = clampTimeoutSec(getPref<string | number>('llmTimeoutSec', PREF_DEFAULTS.llmTimeoutSec));

  return {
    parserProvider: provider === 'pdfjs' ? 'pdfjs' : 'mineru',
    mineruBaseUrl: String(getPref<string>('mineruBaseUrl', PREF_DEFAULTS.mineruBaseUrl)).trim(),
    mineruApiToken: String(getPref<string>('mineruApiToken', PREF_DEFAULTS.mineruApiToken)).trim(),
    mineruModelVersion: String(getPref<string>('mineruModelVersion', PREF_DEFAULTS.mineruModelVersion)).trim() || PREF_DEFAULTS.mineruModelVersion,
    mineruDownloadMode: downloadMode === 'auto' || downloadMode === 'zotero' ? downloadMode : 'ask',
    cacheMinerU: Boolean(getPref<boolean>('cacheMinerU', PREF_DEFAULTS.cacheMinerU)),
    llmProvider,
    llmBaseUrl,
    llmApiKey: String(getPref<string>('llmApiKey', PREF_DEFAULTS.llmApiKey)).trim(),
    llmModel: String(getPref<string>('llmModel', PREF_DEFAULTS.llmModel)).trim() || PREF_DEFAULTS.llmModel,
    reasoningEffort,
    llmTimeoutSec,
    targetLang,
    translationMode: getPref<string>('translationMode', PREF_DEFAULTS.translationMode) === 'small' ? 'small' : 'auto',
    translationPrompt: String(getPref<string>('translationPrompt', PREF_DEFAULTS.translationPrompt)).trim(),
    agentPromptTemplate: String(getPref<string>('agentPromptTemplate', PREF_DEFAULTS.agentPromptTemplate)).trim(),
    filterNonContent: Boolean(getPref<boolean>('filterNonContent', PREF_DEFAULTS.filterNonContent)),
    filterCoverPage: Boolean(getPref<boolean>('filterCoverPage', PREF_DEFAULTS.filterCoverPage)),
    autoFollowSelection: Boolean(getPref<boolean>('autoFollowSelection', PREF_DEFAULTS.autoFollowSelection)),
    copyMode: normalizeCopyMode(getPref<string>('copyMode', PREF_DEFAULTS.copyMode)),
    splitRatio,
    enableLocalApi: Boolean(getPref<boolean>('enableLocalApi', PREF_DEFAULTS.enableLocalApi)),
    localApiToken: String(getPref<string>('localApiToken', PREF_DEFAULTS.localApiToken)).trim(),
  };
}
