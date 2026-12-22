const HTML_NS = 'http://www.w3.org/1999/xhtml';

/**
 * Reliable three-tier clipboard write helper for Zotero 7–10:
 * 1. `navigator.clipboard.writeText`
 * 2. Gecko XPCOM `@mozilla.org/widget/clipboardhelper;1` (`nsIClipboardHelper`)
 * 3. Hidden `<textarea>` + `execCommand('copy')`
 */
export async function writeTextToClipboard(text: string, doc?: Document): Promise<boolean> {
  if (!text) return false;
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  const win = targetDoc?.defaultView ?? (typeof window !== 'undefined' ? window : undefined);

  // Tier 1: Async Clipboard API
  try {
    if (win?.navigator?.clipboard?.writeText) {
      await win.navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to XPCOM
  }

  // Tier 2: Gecko XPCOM nsIClipboardHelper (always works in Zotero privileged context)
  try {
    const winWithComponents = win as unknown as {
      Components?: {
        classes?: Record<string, { getService(iface: unknown): { copyString(s: string): void } }>;
        interfaces?: { nsIClipboardHelper?: unknown };
      };
    };
    const globalWithComponents = globalThis as unknown as {
      Components?: {
        classes?: Record<string, { getService(iface: unknown): { copyString(s: string): void } }>;
        interfaces?: { nsIClipboardHelper?: unknown };
      };
    };
    const cc = winWithComponents?.Components?.classes ?? globalWithComponents?.Components?.classes;
    const ci = winWithComponents?.Components?.interfaces ?? globalWithComponents?.Components?.interfaces;
    if (cc && ci?.nsIClipboardHelper) {
      const helper = cc['@mozilla.org/widget/clipboardhelper;1']?.getService(ci.nsIClipboardHelper);
      if (helper?.copyString) {
        helper.copyString(text);
        return true;
      }
    }
  } catch {
    // fall through to textarea execCommand
  }

  // Tier 3: Hidden textarea execCommand
  if (targetDoc) {
    try {
      const ta = targetDoc.createElementNS(HTML_NS, 'textarea') as HTMLTextAreaElement;
      ta.value = text;
      ta.style.cssText = 'position: fixed; left: -9999px; top: 0;';
      (targetDoc.documentElement || targetDoc.body)?.appendChild(ta);
      ta.select();
      const ok = targetDoc.execCommand?.('copy') !== false;
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  return false;
}
