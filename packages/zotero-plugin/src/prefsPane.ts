import { getPref, PREF_DEFAULTS, PREF_PREFIX, setPref, type PrefKey } from './prefs';
import { clearMinerUCache } from './mineruCache';

type FormControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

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

function loadAndBind(doc?: Document): void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!targetDoc) return;

  const root = targetDoc.getElementById('zmt-prefs-root') as HTMLElement | null;
  if (!root) return;

  // Always hydrate latest values from Zotero prefs
  const controls = Array.from(root.querySelectorAll('[data-zmt-key]')) as FormControl[];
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

  // Bind listeners once per DOM instance
  if (root.dataset.zmtBound === '1') return;
  root.dataset.zmtBound = '1';

  const saveControl = (el: FormControl) => {
    const key = el.getAttribute('data-zmt-key') || '';
    if (!key || !isKnownPrefKey(key)) return;

    const value = isCheckbox(el) ? Boolean(el.checked) : String(el.value ?? '').trim();
    setPref(key, value);
    showSavedStatus(targetDoc, '已自动保存 ✓');
  };

  for (const el of controls) {
    const handler = () => saveControl(el);
    el.addEventListener('input', handler);
    el.addEventListener('change', handler);
    el.addEventListener('blur', handler);
    el.addEventListener('command', handler);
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

const api = {
  init: loadAndBind,
};

// Expose on both window and globalThis for Zotero 8-10 isolated preference pane scopes
(globalThis as Record<string, unknown>).ZMT_Preferences = api;
if (typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).ZMT_Preferences = api;
}

// Idempotent auto-initialization across Zotero 7-10 preference loading timings
loadAndBind();
if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => loadAndBind(document), { once: true });
}
if (typeof setTimeout === 'function') {
  setTimeout(() => loadAndBind(), 0);
}
