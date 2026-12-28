import {
  DEFAULT_AGENT_PROMPT_TEMPLATE,
  getProviderPreset,
  inferProviderFromBaseUrl,
  isLlmProviderId,
  type LlmProviderId,
} from '@zmt/core';
import {
  clampTimeoutSec,
  getPref,
  getProviderProfiles,
  PREF_DEFAULTS,
  PREF_PREFIX,
  resolveEffectiveProvider,
  saveProviderProfiles,
  setPref,
  type LlmProviderProfileMap,
  type PrefKey,
} from './prefs';
import { clearMinerUCache } from './mineruCache';

// XUL menulists expose the same value property as HTML text controls.
type FormControl = Element & { value: string };

const LLM_PROFILE_KEYS = new Set<string>(['llmProvider', 'llmBaseUrl', 'llmApiKey', 'llmModel']);

function isKnownPrefKey(key: string): key is PrefKey {
  return Object.prototype.hasOwnProperty.call(PREF_DEFAULTS, key);
}

function isCheckbox(el: Element): el is HTMLInputElement {
  return el.tagName.toLowerCase().endsWith('input') && (el as HTMLInputElement).type === 'checkbox';
}

function readRawPref(key: string): unknown {
  try {
    return Zotero.Prefs.get(PREF_PREFIX + key, true);
  } catch {
    return undefined;
  }
}

function showSavedStatus(doc: Document, message: string): void {
  const statusEl = doc.getElementById('zmt-save-status');
  if (!statusEl) return;
  statusEl.textContent = message;
}

function updateProviderHints(doc: Document, providerId: LlmProviderId): void {
  const preset = getProviderPreset(providerId);
  const modelEl = doc.getElementById('zmt-llm-model') as HTMLInputElement | null;
  const keyEl = doc.getElementById('zmt-llm-api-key') as HTMLInputElement | null;
  const urlEl = doc.getElementById('zmt-llm-base-url') as HTMLInputElement | null;
  const hintEl = doc.getElementById('zmt-llm-provider-hint');

  if (modelEl && preset.modelPlaceholder) {
    modelEl.placeholder = preset.modelPlaceholder;
  }
  if (keyEl && preset.apiKeyPlaceholder) {
    keyEl.placeholder = preset.apiKeyPlaceholder;
  }
  if (urlEl && preset.defaultBaseUrl) {
    urlEl.placeholder = preset.defaultBaseUrl;
  }
  if (hintEl) {
    const baseTip = '各厂商的 Base URL、API Key 与模型名称会按厂商独立保存在本机，切换时自动恢复。';
    hintEl.textContent = preset.note ? `${preset.note} ${baseTip}` : baseTip;
  }
}

function origin(url: string) {
  try {
    const parsed = new URL(url);
    if (/^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password) return parsed.origin;
  } catch { /* allow a partially typed address */ }
  return '';
}

export function loadAndBind(doc?: Document): void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!targetDoc) return;

  const root = targetDoc.getElementById('zmt-prefs-root') as HTMLElement | null;
  if (!root) return;

  // Always hydrate latest values from Zotero prefs
  const controls = Array.from(root.querySelectorAll<FormControl>('[data-zmt-key]'));
  for (const el of controls) {
    const key = el.getAttribute('data-zmt-key') || '';
    if (!key || !isKnownPrefKey(key)) continue;

    const fallback = PREF_DEFAULTS[key];
    const raw = readRawPref(key);

    // Clean up poisoned literal "undefined" / "null" strings saved by earlier version
    if (typeof raw === 'string' && (raw === 'undefined' || raw === 'null')) {
      setPref(key, fallback);
    }

    const val = getPref<unknown>(key, fallback);
    if (isCheckbox(el)) {
      el.checked = Boolean(val);
    } else {
      el.value = val === undefined || val === null ? '' : String(val);
    }
  }

  const providerSelect = controls.find(el => el.getAttribute('data-zmt-key') === 'llmProvider');
  const urlInput = targetDoc.getElementById('zmt-llm-base-url') as HTMLInputElement | null;
  const keyInput = targetDoc.getElementById('zmt-llm-api-key') as HTMLInputElement | null;
  const modelInput = targetDoc.getElementById('zmt-llm-model') as HTMLInputElement | null;
  const timeoutInput = targetDoc.getElementById('zmt-llm-timeout') as HTMLInputElement | null;

  const currentBaseUrl = String(getPref<string>('llmBaseUrl', PREF_DEFAULTS.llmBaseUrl)).trim();
  const savedProvider = getPref<string>('llmProvider', PREF_DEFAULTS.llmProvider);
  const initialProvider = resolveEffectiveProvider(savedProvider, currentBaseUrl);
  root.dataset.zmtActiveProvider = initialProvider;
  const state = {
    get provider() { return root.dataset.zmtActiveProvider as LlmProviderId; },
    set provider(value: LlmProviderId) { root.dataset.zmtActiveProvider = value; },
  };
  let profiles: LlmProviderProfileMap = getProviderProfiles();

  // Seamless migration: archive existing single-provider settings if no profile saved yet
  if (!profiles[state.provider] && (currentBaseUrl || keyInput?.value || modelInput?.value)) {
    profiles = {
      ...profiles,
      [state.provider]: {
        baseUrl: currentBaseUrl,
        apiKey: String(keyInput?.value ?? '').trim(),
        model: String(modelInput?.value ?? '').trim(),
      },
    };
    saveProviderProfiles(profiles);
  }

  if (providerSelect) {
    providerSelect.value = state.provider;
  }
  updateProviderHints(targetDoc, state.provider);

  if (timeoutInput) {
    timeoutInput.value = String(clampTimeoutSec(timeoutInput.value));
  }

  // Bind listeners once per DOM instance
  if (root.dataset.zmtBound === '1') return;
  root.dataset.zmtBound = '1';

  const snapshotCurrentToProfile = (providerId: LlmProviderId) => {
    const saved = getProviderProfiles()[providerId];
    const value = urlInput?.value.trim() ?? '';
    if (!origin(value) || (saved?.baseUrl && origin(value) !== origin(saved.baseUrl))) return;
    profiles = {
      ...getProviderProfiles(),
      [providerId]: {
        baseUrl: String(urlInput?.value ?? '').trim(),
        apiKey: String(keyInput?.value ?? '').trim(),
        model: String(modelInput?.value ?? '').trim(),
      },
    };
    saveProviderProfiles(profiles);
  };

  const persistActiveLlmPrefs = () => {
    const lastUrl = getPref('llmBaseUrl', PREF_DEFAULTS.llmBaseUrl);
    if (!origin(lastUrl) || origin(lastUrl) !== origin(urlInput?.value ?? '')) setPref('llmApiKey', '');
    setPref('llmProvider', state.provider);
    if (urlInput) setPref('llmBaseUrl', String(urlInput.value ?? '').trim());
    if (keyInput) setPref('llmApiKey', String(keyInput.value ?? '').trim());
    if (modelInput) setPref('llmModel', String(modelInput.value ?? '').trim());
  };

  const saveControl = (el: FormControl, eventType: string) => {
    const key = el.getAttribute('data-zmt-key') || '';
    if (!key || !isKnownPrefKey(key)) return;
    if (LLM_PROFILE_KEYS.has(key)) return;

    if (key === 'llmTimeoutSec') {
      const raw = String(el.value ?? '').trim();
      if (eventType === 'input') {
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || raw === '') return;
        setPref(key, String(clampTimeoutSec(parsed)));
        showSavedStatus(targetDoc, '已自动保存 ✓');
        return;
      }
      const clamped = String(clampTimeoutSec(raw));
      el.value = clamped;
      setPref(key, clamped);
      showSavedStatus(targetDoc, '已自动保存 ✓');
      return;
    }

    if (key === 'mineruBaseUrl') {
      if (eventType === 'input') return;
      const next = origin(el.value.trim());
      if (!next || next !== origin(getPref('mineruBaseUrl', PREF_DEFAULTS.mineruBaseUrl))) {
        setPref('mineruApiToken', '');
        const token = targetDoc.getElementById('zmt-mineru-token') as HTMLInputElement | null;
        if (token) token.value = '';
      }
    }
    const value = isCheckbox(el) ? Boolean(el.checked) : String(el.value ?? '').trim();
    setPref(key, value);
    showSavedStatus(targetDoc, '已自动保存 ✓');
  };

  for (const el of controls) {
    const key = el.getAttribute('data-zmt-key') || '';
    if (LLM_PROFILE_KEYS.has(key)) continue;
    el.addEventListener('command', () => saveControl(el, 'command'));
    if (el.localName === 'menulist') continue;
    el.addEventListener('input', () => saveControl(el, 'input'));
    el.addEventListener('change', () => saveControl(el, 'change'));
    el.addEventListener('blur', () => saveControl(el, 'blur'));
  }

  // Provider switching: save old provider profile -> restore target profile or fill defaults
  if (providerSelect) {
    const onProviderChange = () => {
      const selected = providerSelect.value;
      if (!isLlmProviderId(selected) || selected === state.provider) return;

      // Save current fields under the previous provider before switching away
      snapshotCurrentToProfile(state.provider);

      state.provider = selected;
      const preset = getProviderPreset(selected);
      const saved = getProviderProfiles()[selected];

      const nextBaseUrl = saved?.baseUrl !== undefined ? saved.baseUrl : preset.defaultBaseUrl;
      const nextApiKey = saved?.apiKey !== undefined ? saved.apiKey : '';
      const nextModel = saved?.model !== undefined ? saved.model : preset.defaultModel;

      // If switching to Custom with no prior saved URL, preserve the URL user just saw for quick tweaking
      const finalBaseUrl =
        selected === 'custom' && saved?.baseUrl === undefined && urlInput?.value.trim()
          ? urlInput.value.trim()
          : nextBaseUrl;

      if (urlInput) urlInput.value = finalBaseUrl;
      if (keyInput) keyInput.value = nextApiKey;
      if (modelInput) modelInput.value = nextModel;

      updateProviderHints(targetDoc, state.provider);
      persistActiveLlmPrefs();
      snapshotCurrentToProfile(state.provider);
      showSavedStatus(targetDoc, `已切换至 ${preset.name}（本地配置已保存）✓`);
    };
    providerSelect.addEventListener('change', onProviderChange);
    providerSelect.addEventListener('command', onProviderChange);
  }

  // Do not bind intermediate keystrokes to any provider. Only restore a key
  // for the identical origin, including its scheme and effective port.
  if (urlInput) {
    const commitUrl = () => {
      const newUrl = urlInput.value.trim();
      const previous = getPref('llmBaseUrl', PREF_DEFAULTS.llmBaseUrl);
      if (newUrl === previous) return;
      const next = origin(newUrl);
      const changed = !next || next !== origin(previous);
      if (changed) {
        state.provider = next ? inferProviderFromBaseUrl(newUrl) : 'custom';
        const saved = getProviderProfiles()[state.provider];
        const match = !!next && next === origin(saved?.baseUrl ?? '');
        if (keyInput) keyInput.value = match ? saved?.apiKey ?? '' : '';
        if (modelInput && match && saved?.model) modelInput.value = saved.model;
        if (providerSelect) providerSelect.value = state.provider;
        updateProviderHints(targetDoc, state.provider);
      }
      persistActiveLlmPrefs();
      if (!changed) snapshotCurrentToProfile(state.provider);
      showSavedStatus(targetDoc, changed ? '服务地址已变化，请核对密钥和模型。' : '已自动保存 ✓');
    };
    urlInput.addEventListener('change', commitUrl);
    urlInput.addEventListener('blur', commitUrl);
  }

  // Editing API Key or Model Name: save to both active prefs and active provider profile
  for (const el of [keyInput, modelInput]) {
    if (!el) continue;
    const onFieldEdit = () => {
      persistActiveLlmPrefs();
      snapshotCurrentToProfile(state.provider);
      showSavedStatus(targetDoc, '已自动保存 ✓');
    };
    el.addEventListener('input', onFieldEdit);
    el.addEventListener('change', onFieldEdit);
    el.addEventListener('blur', onFieldEdit);
  }

  const clearCache = targetDoc.getElementById('zmt-clear-mineru-cache') as HTMLButtonElement | null;
  const cacheStatus = targetDoc.getElementById('zmt-cache-status');
  if (clearCache && cacheStatus) {
    clearCache.addEventListener('click', async () => {
      if (!targetDoc.defaultView?.confirm('清空本机所有 MinerU 解析缓存？PDF 和译文附件会保留。下次重译需要重新解析。')) return;
      clearCache.disabled = true;
      try {
        const count = await clearMinerUCache();
        cacheStatus.textContent = count ? '已清除 ' + count + ' 份缓存' : '没有解析缓存';
      } catch {
        cacheStatus.textContent = '缓存清理失败，请检查目录权限。';
      } finally {
        clearCache.disabled = false;
      }
    });
  }

  const agentTemplateEl = targetDoc.getElementById('zmt-agent-prompt-template') as HTMLTextAreaElement | null;
  const loadDefaultTemplateBtn = targetDoc.getElementById('zmt-load-default-agent-prompt') as HTMLButtonElement | null;
  const resetTemplateBtn = targetDoc.getElementById('zmt-reset-agent-prompt') as HTMLButtonElement | null;
  if (agentTemplateEl && loadDefaultTemplateBtn) {
    loadDefaultTemplateBtn.addEventListener('click', () => {
      agentTemplateEl.value = DEFAULT_AGENT_PROMPT_TEMPLATE;
      setPref('agentPromptTemplate', DEFAULT_AGENT_PROMPT_TEMPLATE);
      showSavedStatus(targetDoc, '已载入默认 Agent 模板 ✓');
    });
  }
  if (agentTemplateEl && resetTemplateBtn) {
    resetTemplateBtn.addEventListener('click', () => {
      agentTemplateEl.value = '';
      setPref('agentPromptTemplate', '');
      showSavedStatus(targetDoc, '已恢复默认 Agent 模板 ✓');
    });
  }

  const showSecrets = targetDoc.getElementById('zmt-show-secrets') as HTMLInputElement | null;
  if (showSecrets) {
    const secretIds = ['zmt-mineru-token', 'zmt-llm-api-key', 'zmt-local-token'];
    const applySecretVisibility = () => {
      const inputType = showSecrets.checked ? 'text' : 'password';
      for (const id of secretIds) {
        const input = targetDoc.getElementById(id) as HTMLInputElement | null;
        if (input) input.type = inputType;
      }
    };
    showSecrets.addEventListener('change', applySecretVisibility);
    showSecrets.addEventListener('command', applySecretVisibility);
    applySecretVisibility();
  }
}

// Preference scripts can run before the fragment is inserted. Zotero dispatches
// a non-bubbling load event on the imported root, so listen in the capture phase.
if (typeof document !== 'undefined') {
  const onPaneLoad = (event: Event) => {
    if ((event.target as Element | null)?.id !== 'zmt-prefs-root') return;
    document.removeEventListener('load', onPaneLoad, true);
    loadAndBind(document);
  };
  document.addEventListener('load', onPaneLoad, true);
  if (document.getElementById('zmt-prefs-root')) loadAndBind(document);
}
