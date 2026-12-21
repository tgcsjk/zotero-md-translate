export const PREF_PREFIX = 'extensions.zotero.zmt.';

export type ParserProvider = 'mineru' | 'pdfjs';
export type MinerUDownloadMode = 'ask' | 'auto' | 'zotero';

export interface PluginConfig {
  parserProvider: ParserProvider;
  mineruBaseUrl: string;
  mineruApiToken: string;
  mineruModelVersion: string;
  mineruDownloadMode: MinerUDownloadMode;
  cacheMinerU: boolean;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  targetLang: string;
  translationMode: 'auto' | 'small';
  translationPrompt: string;
  filterNonContent: boolean;
  autoFollowSelection: boolean;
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
  llmBaseUrl: 'https://api.openai.com/v1',
  llmApiKey: '',
  llmModel: 'gpt-4o-mini',
  targetLang: 'zh-CN',
  translationMode: 'auto',
  translationPrompt: '',
  filterNonContent: true,
  autoFollowSelection: true,
  splitRatio: '0.46',
  enableLocalApi: true,
  localApiToken: '',
} as const;

export type PrefKey = keyof typeof PREF_DEFAULTS;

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
    Zotero.logError(err);
  }
}

export function getPluginConfig(): PluginConfig {
  const rawRatio = Number(getPref<string | number>('splitRatio', PREF_DEFAULTS.splitRatio));
  const splitRatio = Number.isFinite(rawRatio) ? Math.min(0.75, Math.max(0.22, rawRatio)) : 0.46;
  const provider = String(getPref<string>('parserProvider', PREF_DEFAULTS.parserProvider)).toLowerCase();
  const downloadMode = getPref<string>('mineruDownloadMode', PREF_DEFAULTS.mineruDownloadMode);
  const rawTargetLang = String(getPref<string>('targetLang', PREF_DEFAULTS.targetLang)).trim();
  const targetLang = !rawTargetLang || rawTargetLang.toLowerCase() === 'zh-cn' ? '简体中文' : rawTargetLang;

  return {
    parserProvider: provider === 'pdfjs' ? 'pdfjs' : 'mineru',
    mineruBaseUrl: String(getPref<string>('mineruBaseUrl', PREF_DEFAULTS.mineruBaseUrl)).trim() || PREF_DEFAULTS.mineruBaseUrl,
    mineruApiToken: String(getPref<string>('mineruApiToken', PREF_DEFAULTS.mineruApiToken)).trim(),
    mineruModelVersion: String(getPref<string>('mineruModelVersion', PREF_DEFAULTS.mineruModelVersion)).trim() || PREF_DEFAULTS.mineruModelVersion,
    mineruDownloadMode: downloadMode === 'auto' || downloadMode === 'zotero' ? downloadMode : 'ask',
    cacheMinerU: Boolean(getPref<boolean>('cacheMinerU', PREF_DEFAULTS.cacheMinerU)),
    llmBaseUrl: String(getPref<string>('llmBaseUrl', PREF_DEFAULTS.llmBaseUrl)).trim() || PREF_DEFAULTS.llmBaseUrl,
    llmApiKey: String(getPref<string>('llmApiKey', PREF_DEFAULTS.llmApiKey)).trim(),
    llmModel: String(getPref<string>('llmModel', PREF_DEFAULTS.llmModel)).trim() || PREF_DEFAULTS.llmModel,
    targetLang,
    translationMode: getPref<string>('translationMode', PREF_DEFAULTS.translationMode) === 'small' ? 'small' : 'auto',
    translationPrompt: String(getPref<string>('translationPrompt', PREF_DEFAULTS.translationPrompt)).trim(),
    filterNonContent: Boolean(getPref<boolean>('filterNonContent', PREF_DEFAULTS.filterNonContent)),
    autoFollowSelection: Boolean(getPref<boolean>('autoFollowSelection', PREF_DEFAULTS.autoFollowSelection)),
    splitRatio,
    enableLocalApi: Boolean(getPref<boolean>('enableLocalApi', PREF_DEFAULTS.enableLocalApi)),
    localApiToken: String(getPref<string>('localApiToken', PREF_DEFAULTS.localApiToken)).trim(),
  };
}
